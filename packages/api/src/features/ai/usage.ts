import type { AiBudget } from "./budget";
import type { AIProvider } from "@reactive-resume/ai/types";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { AiAction, AiUsageSummary } from "@reactive-resume/schema/ai-usage";
import type { LanguageModelMiddleware } from "ai";
import { AsyncLocalStorage } from "node:async_hooks";
import { ORPCError } from "@orpc/client";
import { and, count, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import { aiRequest, user } from "@reactive-resume/db/schema";
import { generateId } from "@reactive-resume/utils/string";
import { assertProviderAvailable, serverProviderId } from "../ai-providers/identity";
import { lockUser } from "../documents/ownership";
import { assertBudgetLeft, budgetErrorIn, budgetFor, tokenCost } from "./budget";
import { AI_BUDGET_RESERVE_TOKENS } from "./limits";
import { aiTransport } from "./url-policy";

export type AiUsage = {
	userId: string;
	operationId: string;
	action: AiAction;
	providerId: string;
	label: string;
	check?: ((reader: DbOrTx) => Promise<void>) | undefined;
};

/** Created only by authenticated server callers, before selecting an inference model. */
export function createAiUsage(
	userId: string,
	action: AiAction,
	provider: { id: string; label: string },
	check?: AiUsage["check"],
): AiUsage {
	return {
		userId,
		operationId: generateId(),
		action,
		providerId: provider.id,
		label: provider.label,
		check,
	};
}

/** A request that went out: its row, and the budget it counts against. */
type SentRequest = { id: string; budget: AiBudget | null };

/** The requests one generate or stream call has sent. */
const callRequests = new AsyncLocalStorage<SentRequest[]>();

/** Never fails the reply it belongs to: the row then keeps what it has, the reserve included. */
async function saveOnRequest(id: string, values: Partial<typeof aiRequest.$inferInsert>) {
	try {
		await db.update(aiRequest).set(values).where(eq(aiRequest.id, id));
	} catch (error) {
		// Only the kind of error: a query error's text carries its parameters.
		console.error("[ai] Saving a request's usage failed", { name: error instanceof Error ? error.name : "Error" });
	}
}

type ReportedUsage = { inputTokens: { total: number | undefined }; outputTokens: { total: number | undefined } };

/**
 * The tokens a reply reported replace the reserve on the request that brought it. A count of 0 is one the server didn't
 * send (some SDKs fill it in): without an input count it's no report, and a missing output count keeps the reserve's.
 */
async function saveReportedUsage(
	request: SentRequest | undefined,
	{ inputTokens: { total: input }, outputTokens: { total: output } }: ReportedUsage,
) {
	if (!request || !input) return;
	const { id, budget } = request;
	await saveOnRequest(id, {
		inputTokens: input,
		outputTokens: output || null,
		...(budget ? { costMicros: tokenCost({ input, output: output || AI_BUDGET_RESERVE_TOKENS.output }, budget) } : {}),
	});
}

/** Runs one generate or stream call in its own scope. A refused budget reaches the caller as itself, not in an SDK's error. */
const inCall = <T>(call: (requests: SentRequest[]) => Promise<T>) => {
	const requests: SentRequest[] = [];
	return callRequests.run(requests, () =>
		call(requests).catch((error: unknown) => {
			throw budgetErrorIn(error) ?? error;
		}),
	);
};

/** Saves what each reply used on the row `aiUsageTransport` wrote for its request. */
export const aiUsageMiddleware: LanguageModelMiddleware = {
	specificationVersion: "v4",
	wrapGenerate: ({ doGenerate }) =>
		inCall(async (requests) => {
			const result = await doGenerate();
			await saveReportedUsage(requests.at(-1), result.usage);
			return result;
		}),
	wrapStream: ({ doStream }) =>
		inCall(async (requests) => {
			const { stream, ...rest } = await doStream();
			return {
				...rest,
				stream: stream.pipeThrough(
					new TransformStream({
						async transform(part, controller) {
							// Before the part goes on, so the next tool step counts what this one really used.
							if (part.type === "finish") await saveReportedUsage(requests.at(-1), part.usage);
							controller.enqueue(part);
						},
					}),
				),
			};
		}),
};

/** Each SDK retry/tool step enters here once; consuming or replaying a stream never does. */
export function aiUsageTransport(usage: AiUsage, provider: AIProvider, model: string): { fetch: typeof fetch } {
	const transport = aiTransport(usage.providerId === serverProviderId(usage.userId)).fetch ?? fetch;
	return {
		fetch: async (input, init) => {
			const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
			signal?.throwIfAborted();
			const id = generateId();
			const budget = budgetFor(usage);
			await db.transaction(async (tx) => {
				await lockUser(tx, usage.userId);
				await usage.check?.(tx);
				await assertProviderAvailable(
					{ id: usage.providerId, userId: usage.userId },
					tx,
					usage.action === "provider-test",
				);
				signal?.throwIfAborted();
				// One clock, read under the lock, for the month that is summed and the month this request is in.
				const now = new Date();
				await assertBudgetLeft(usage, tx, now);
				// Reserve before I/O so failed/cancelled attempts survive. A crash here can leave delivery unknown.
				await tx.insert(aiRequest).values({
					id,
					userId: usage.userId,
					operationId: usage.operationId,
					action: usage.action,
					providerId: usage.providerId,
					label: usage.label,
					provider,
					model,
					...(budget ? { costMicros: tokenCost(AI_BUDGET_RESERVE_TOKENS, budget), createdAt: now } : {}),
				});
			});
			callRequests.getStore()?.push({ id, budget });
			const response = await transport(input, init);
			// The provider refused it, so it used nothing.
			if (budget && !response.ok) await saveOnRequest(id, { costMicros: 0 });
			return response;
		},
	};
}

/** A client may refer to a real request source; its account, action and model stay server-owned. */
export async function assertAiOperations(
	userId: string,
	operationIds: readonly string[],
	actions: readonly AiAction[],
	reader: DbOrTx,
) {
	const ids = [...new Set(operationIds)];
	if (!ids.length) return;
	const rows = await reader
		.selectDistinct({ id: aiRequest.operationId })
		.from(aiRequest)
		.where(
			and(eq(aiRequest.userId, userId), inArray(aiRequest.operationId, ids), inArray(aiRequest.action, [...actions])),
		);
	if (rows.length !== ids.length)
		throw new ORPCError("BAD_REQUEST", { message: "The AI request source is unavailable for this result." });
}

const selection = () => ({
	providerId: aiRequest.providerId,
	label: aiRequest.label,
	provider: aiRequest.provider,
	model: aiRequest.model,
});

export async function readAiUsages(userId: string, operationIds: readonly string[], reader: DbOrTx = db) {
	const summaries = new Map<string, AiUsageSummary>();
	if (!operationIds.length) return summaries;
	const rows = await reader
		.select({ operationId: aiRequest.operationId, ...selection(), requests: count() })
		.from(aiRequest)
		.where(and(eq(aiRequest.userId, userId), inArray(aiRequest.operationId, [...new Set(operationIds)])))
		.groupBy(aiRequest.operationId, aiRequest.providerId, aiRequest.label, aiRequest.provider, aiRequest.model);
	for (const { operationId, requests, ...model } of rows) {
		const summary = summaries.get(operationId) ?? { requests: 0, models: [] };
		summary.requests += requests;
		summary.models.push(model);
		summaries.set(operationId, summary);
	}
	return summaries;
}

export function combineAiUsage(summaries: Iterable<AiUsageSummary>): AiUsageSummary | null {
	const rows = [...summaries];
	if (!rows.length) return null;
	return {
		requests: rows.reduce((sum, row) => sum + row.requests, 0),
		models: [...new Map(rows.flatMap((row) => row.models).map((model) => [JSON.stringify(model), model])).values()],
	};
}

export async function readAiUsage(
	userId: string,
	operationIds: readonly string[],
	reader: DbOrTx = db,
): Promise<AiUsageSummary | null> {
	return combineAiUsage((await readAiUsages(userId, operationIds, reader)).values());
}

export async function readWeeklyAiUsage(userId: string, now = new Date(), includeWebSearch = false) {
	const [owner] = await db.select({ timezone: user.timezone }).from(user).where(eq(user.id, userId));
	if (!owner) throw new ORPCError("NOT_FOUND");
	const timezone = owner.timezone ?? "UTC";
	// PostgreSQL calendar arithmetic preserves local Monday boundaries through DST changes.
	const bounds = await db.execute<{ start: string | Date; end: string | Date }>(sql`select
		date_trunc('week', ${now.toISOString()}::timestamptz at time zone ${timezone}) at time zone ${timezone} as start,
		(date_trunc('week', ${now.toISOString()}::timestamptz at time zone ${timezone}) + interval '1 week') at time zone ${timezone} as end`);
	const boundary = bounds.rows[0];
	if (!boundary) throw new Error("AI_USAGE_WEEK_UNAVAILABLE");
	const range = { start: new Date(boundary.start), end: new Date(boundary.end) };
	// Older clients have a closed action map; current clients opt into the distinct search action.
	const action = includeWebSearch
		? aiRequest.action
		: sql<AiAction>`case when ${aiRequest.action} = 'web-search' then 'assistant' else ${aiRequest.action} end`;
	const groups = await db
		.select({ action, ...selection(), requests: count() })
		.from(aiRequest)
		.where(and(eq(aiRequest.userId, userId), gte(aiRequest.createdAt, range.start), lt(aiRequest.createdAt, range.end)))
		.groupBy(action, aiRequest.providerId, aiRequest.label, aiRequest.provider, aiRequest.model)
		.orderBy(aiRequest.label, action, aiRequest.model);
	return { ...range, timezone, requests: groups.reduce((sum, row) => sum + row.requests, 0), groups };
}
