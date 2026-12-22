import type { ModelReply } from "../build/model";
import type { StepContext, StepResult } from "../runs/procedure";
import type { ReadOutput, TermsOutput } from "./roles";
import type { BoardPay } from "@reactive-resume/schema/boards";
import type { RoleAssessment, RoleTerms } from "@reactive-resume/schema/role-search";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { ORPCError } from "@orpc/client";
import { eq, sql } from "drizzle-orm";
import { aiModelForTask } from "@reactive-resume/ai/task-models";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { formatBoardPay } from "@reactive-resume/schema/boards";
import { roleTermsSchema } from "@reactive-resume/schema/role-search";
import { aiProvidersService } from "../ai-providers/service";
import { cutText } from "../ai/tolerant";
import { httpStatus } from "../build/errors";
import { addUsage, callJson, callModel, ProviderLimited, transient } from "../build/model";
import { careerService } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { CONNECTION_CHANGED, SEARCH_FAILED, UnreadableTerms } from "./errors";
import { SEARCH_WAIT_MAX_MS } from "./limits";
import { ROLE_SEARCH } from "./procedure";
import { TERMS_SYSTEM } from "./prompts";
import { pickedRoles, roleSearchInput, saveRoles, textHash } from "./roles";

const NO_TERMS: RoleTerms = {
	pay: null,
	employment: null,
	officeDays: null,
	onCall: null,
	travelPercent: null,
	clearance: null,
	seniority: null,
};

/** What a provider answers when the key or the model isn't accepted. */
const CONNECTION_REFUSED = new Set(["Status 401", "Status 404"]);

const comparable = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** The terms whose quote is in the text the model was sent; any other term counts as not stated. */
export function quotedTerms(terms: RoleTerms, sent: string): RoleTerms {
	const text = comparable(sent);
	return Object.fromEntries(
		Object.entries(terms).map(([name, term]) => [name, term && text.includes(comparable(term.quote)) ? term : null]),
	) as RoleTerms;
}

/** Pay the job board posts wins over what the model read. */
export function withBoardPay(terms: RoleTerms, pay: BoardPay[]): RoleTerms {
	const posted = pay.filter((range) => (range.max ?? range.min) !== null);
	return posted.length ? { ...terms, pay: { value: posted, quote: formatBoardPay(posted) } } : terms;
}

/** The connection the search was started with, or the run fails: its postings go nowhere the user didn't approve. */
async function approvedConnection(userId: string, id: string, recipientVersion: string) {
	const provider = await aiProvidersService.getRunnableById({ id, userId }).catch((error: unknown) => {
		// Removed, switched off or failing its test since.
		if (error instanceof ORPCError) throw new StepFailed(CONNECTION_CHANGED);
		throw error;
	});
	if (provider.id !== id || provider.recipientVersion !== recipientVersion) throw new StepFailed(CONNECTION_CHANGED);
	return { id: provider.id, label: provider.label, model: aiModelForTask(provider, "fast") };
}

/**
 * Reads each open role's terms, one role at a time, and saves each as it arrives, so a step that starts again asks
 * only for the roles that are left. A role the AI gives no usable answer for is saved as failed and the rest go on;
 * when none worked, the step fails and its next try asks for all of them again.
 */
export async function terms(context: StepContext): Promise<StepResult> {
	const { run, signal } = context;
	const input = roleSearchInput.parse(run.input);
	const { roles } = context.inputs.read as ReadOutput;
	const checked = new Map(roles.map((role) => [role.id, role.openChecked]));
	const limits = await careerService.aiLimits(run.userId);
	const picked = await pickedRoles(run.userId, [...checked.keys()]);
	const result = (assessment: RoleAssessment | null) => (assessment?.runId === run.id ? assessment.status : null);
	// Discovery rereads a role's page by the age of this date, and no page is read here.
	const updatedAt = sql`${tables.careerOpportunity.updatedAt}`;
	// All of them failed in this step's last try: their mark is taken off at once, and with it this search's count, so a
	// pause or restart in the middle of this try still asks for the ones it hadn't reached.
	if (picked.length && picked.every((role) => result(role.assessment) === "failed"))
		await saveRoles(
			context,
			picked.map((role) => role.id),
			{
				assessment: sql`(${tables.careerOpportunity.assessment} - 'runId') || jsonb_build_object('tries', (${tables.careerOpportunity.assessment}->>'tries')::int - 1)`,
				updatedAt,
			},
		);

	const output: TermsOutput = { read: 0, failed: 0, left: 0 };
	let usage: RunUsage = {};
	let model: string | null = null;
	let failure: unknown = null;

	const ask = async (text: string) => {
		for (let retry = 0; ; retry++) {
			await approvedConnection(run.userId, input.providerId, input.recipientVersion);
			let reply: ModelReply;
			try {
				reply = await callModel({
					userId: run.userId,
					connectionId: input.providerId,
					system: TERMS_SYSTEM,
					content: [{ type: "text", text }],
					signal,
					kind: {
						action: ROLE_SEARCH,
						task: "fast",
						timeoutSeconds: limits.actionTimeoutSeconds,
						maxOutputTokens: limits.jsonOutputTokens,
					},
				});
			} catch (error) {
				if (signal.aborted || retry >= limits.modelRetries || !transient(error)) throw error;
				continue;
			}
			usage = addUsage(usage, reply.usage);
			model = reply.answeredModel;
			try {
				return { terms: quotedTerms(callJson(roleTermsSchema, reply.text), text), termsModel: reply.answeredModel };
			} catch {
				if (retry >= limits.modelRetries) throw new UnreadableTerms();
			}
		}
	};

	for (const [at, { id }] of picked.entries()) {
		signal.throwIfAborted();
		// Read again: a search is long enough for a role that waits its turn to be dismissed, tracked or closed.
		const [role] = await pickedRoles(run.userId, [id]);
		if (!role || role.closedAt) continue;
		const before = role.assessment;
		const own = result(before);
		if (own) {
			output[own === "terms" ? "read" : "failed"]++;
			continue;
		}
		const text = cutText(role.description, limits.actionPostingChars);
		const hash = textHash(role.description);
		let assessment: Pick<RoleAssessment, "status" | "terms" | "termsModel" | "tries">;
		try {
			// With no saved text there is nothing to ask.
			const answer = text.trim() ? await ask(text) : { terms: NO_TERMS, termsModel: null };
			assessment = { status: "terms", ...answer, terms: withBoardPay(answer.terms, role.pay), tries: 0 };
			output.read++;
		} catch (error) {
			if (signal.aborted || error instanceof StepFailed) throw error;
			if (error instanceof ProviderLimited) {
				if (await waitedLongEnough(run.id)) {
					output.left = picked.length - at;
					break;
				}
				const connection = await approvedConnection(run.userId, input.providerId, input.recipientVersion);
				const limited = [{ connection, reason: "provider-limit", until: error.until.toISOString() }];
				return { pause: { kind: "provider-limit", until: error.until, detail: { limited } } };
			}
			// The key or the model is refused for every posting alike, so it isn't counted against the roles. A 403 is: some
			// providers answer it for one posting's words.
			const refused = httpStatus(error);
			if (refused && CONNECTION_REFUSED.has(refused)) throw new StepFailed(refused);
			failure = error;
			// One search counts once, however often its step starts again. A changed text starts the count over.
			const earlier = before?.status === "failed" && before.textHash === hash ? before : null;
			assessment = { status: "failed", terms: null, termsModel: null, tries: (earlier?.tries ?? 0) + 1 };
			output.failed++;
		}
		await saveRoles(context, [id], {
			assessment: {
				...assessment,
				openChecked: checked.get(id) ?? false,
				runId: run.id,
				textHash: hash,
				at: new Date().toISOString(),
			},
			updatedAt,
		});
	}
	if (output.failed && !output.read && !output.left) throw failure ?? new Error(SEARCH_FAILED);
	return { output, model, usage };
}

/** Whether the search has been waiting on its provider for so long that it ends with what it has. */
async function waitedLongEnough(runId: string) {
	const [row] = await db
		.select({ createdAt: tables.careerRun.createdAt })
		.from(tables.careerRun)
		.where(eq(tables.careerRun.id, runId));
	return !!row && Date.now() - row.createdAt.getTime() > SEARCH_WAIT_MAX_MS;
}
