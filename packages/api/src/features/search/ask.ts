import type { ModelReply } from "../build/model";
import type { StepContext, StepResult } from "../runs/procedure";
import type { Role } from "./roles";
import type { AiTask } from "@reactive-resume/ai/task-models";
import type { RoleAssessment } from "@reactive-resume/schema/role-search";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { ORPCError } from "@orpc/client";
import { eq, sql } from "drizzle-orm";
import { aiModelForTask } from "@reactive-resume/ai/task-models";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { aiProvidersService } from "../ai-providers/service";
import { httpStatus } from "../build/errors";
import { addUsage, callModel, ProviderLimited, transient } from "../build/model";
import { careerService } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { CONNECTION_CHANGED, SEARCH_FAILED, UnreadableReplies } from "./errors";
import { SEARCH_WAIT_MAX_MS } from "./limits";
import { ROLE_SEARCH } from "./procedure";
import { pickedRoles, roleSearchInput, saveAssessment, textHash } from "./roles";

/** What a provider answers when the key or the model isn't accepted. */
const CONNECTION_REFUSED = new Set(["Status 401", "Status 404"]);

/** What a step makes of a role; the loop adds the run, the text's hash, the tries and the time. */
export type RoleResult = Omit<RoleAssessment, "runId" | "textHash" | "tries" | "at">;

type RoleRequest = {
	system: string;
	text: string;
	/** Throws when the reply can't be read. */
	read: (reply: Pick<ModelReply, "text" | "answeredModel">) => RoleResult;
};

type Turn = RoleRequest | { result: RoleResult } | null;

export type RoleStep = {
	/** The roles this step works on, in order. */
	ids: string[];
	/** Roles that need no asking and go on to the next step, so the search goes on even when every role asked failed. */
	kept?: number;
	task: AiTask;
	/** The status of a role this step is through with. */
	done: RoleAssessment["status"];
	/**
	 * The call for a role, made again for every try, so it holds only what may be sent at that moment. A result when
	 * there is nothing to ask, null when the role is left alone.
	 */
	request: (role: Role) => Turn | Promise<Turn>;
	/** What a role is saved as when the AI gave no usable answer for it. */
	failed: (role: Role) => RoleResult;
};

type Asked = { role: Role; result: RoleResult } | { role: Role; result: null; error: unknown };

/** The connection the search was started with, or the run fails: nothing goes anywhere the user didn't approve. */
async function approvedConnection(userId: string, id: string, recipientVersion: string, task: AiTask) {
	const provider = await aiProvidersService.getRunnableById({ id, userId }).catch((error: unknown) => {
		// Removed, switched off or failing its test since.
		if (error instanceof ORPCError) throw new StepFailed(CONNECTION_CHANGED);
		throw error;
	});
	if (provider.id !== id || provider.recipientVersion !== recipientVersion) throw new StepFailed(CONNECTION_CHANGED);
	return { id: provider.id, label: provider.label, model: aiModelForTask(provider, task) };
}

/** Whether the search has been waiting on its provider for so long that it ends with what it has. */
async function waitedLongEnough(runId: string) {
	const [row] = await db
		.select({ createdAt: tables.careerRun.createdAt })
		.from(tables.careerRun)
		.where(eq(tables.careerRun.id, runId));
	return !!row && Date.now() - row.createdAt.getTime() > SEARCH_WAIT_MAX_MS;
}

/**
 * Asks the AI about each role, one at a time, and saves each answer as it arrives, so a step that starts again asks
 * only for the roles that are left. A role the AI gives no usable answer for is saved as failed and the rest go on;
 * when none worked and none was kept, the step fails and its next try asks for all of them again.
 */
export async function askRoles(
	context: StepContext,
	step: RoleStep,
): Promise<
	| Extract<StepResult, { pause: unknown }>
	| { counts: { done: number; failed: number; left: number }; model: string | null; usage: RunUsage }
> {
	const { run, signal } = context;
	const input = roleSearchInput.parse(run.input);
	const limits = await careerService.aiLimits(run.userId);
	const approved = () => approvedConnection(run.userId, input.providerId, input.recipientVersion, step.task);
	const picked = (await pickedRoles(run.userId, step.ids)).filter((role) => !role.closedAt);
	const saved = tables.careerOpportunity.assessment;
	const resultOf = (assessment: RoleAssessment | null) => {
		if (assessment?.runId !== run.id) return null;
		return assessment.status === step.done ? "done" : assessment.status === "failed" ? "failed" : null;
	};
	// All of them failed in this step's last try: their mark is taken off at once, and with it this search's count, so a
	// pause or restart in the middle of this try still asks for the ones it hadn't reached. One whose terms are known
	// goes back to them, in case a dealbreaker leaves it out now.
	const startOver = picked.length > 0 && picked.every((role) => resultOf(role.assessment) === "failed");
	if (startOver)
		await saveAssessment(
			context,
			picked.map((role) => role.id),
			sql`(${saved} - 'runId') || jsonb_build_object('tries', (${saved}->>'tries')::int - 1, 'status', case when jsonb_typeof(${saved}->'terms') = 'object' then 'terms' else 'failed' end)`,
		);

	const counts = { done: 0, failed: 0, left: 0 };
	let usage: RunUsage = {};
	let model: string | null = null;
	let failure: unknown = null;

	const ask = async (id: string): Promise<Asked | null> => {
		for (let retry = 0; ; retry++) {
			signal.throwIfAborted();
			// Read again: a search is long enough for a role that waits its turn to be dismissed, tracked or closed.
			const [role] = await pickedRoles(run.userId, [id]);
			if (!role || role.closedAt) return null;
			const request = await step.request(role);
			if (!request) return null;
			if ("result" in request) return { role, result: request.result };
			await approved();
			let reply: ModelReply;
			try {
				reply = await callModel({
					userId: run.userId,
					connectionId: input.providerId,
					system: request.system,
					content: [{ type: "text", text: request.text }],
					signal,
					kind: {
						action: ROLE_SEARCH,
						task: step.task,
						timeoutSeconds: limits.actionTimeoutSeconds,
						maxOutputTokens: limits.jsonOutputTokens,
					},
				});
			} catch (error) {
				if (signal.aborted || error instanceof ProviderLimited) throw error;
				// The key or the model is refused for every role alike, so it isn't counted against them. A 403 is: some
				// providers answer it for one posting's words.
				const refused = httpStatus(error);
				if (refused && CONNECTION_REFUSED.has(refused)) throw new StepFailed(refused);
				if (retry < limits.modelRetries && transient(error)) continue;
				return { role, result: null, error };
			}
			usage = addUsage(usage, reply.usage);
			model = reply.answeredModel;
			try {
				return { role, result: request.read(reply) };
			} catch {
				if (retry >= limits.modelRetries) return { role, result: null, error: new UnreadableReplies() };
			}
		}
	};

	for (const [at, { id, assessment }] of picked.entries()) {
		const own = startOver ? null : resultOf(assessment);
		if (own) {
			counts[own]++;
			continue;
		}
		let asked: Asked | null;
		try {
			asked = await ask(id);
		} catch (error) {
			if (!(error instanceof ProviderLimited)) throw error;
			if (await waitedLongEnough(run.id)) {
				counts.left = picked.length - at;
				break;
			}
			const limited = [{ connection: await approved(), reason: "provider-limit", until: error.until.toISOString() }];
			return { pause: { kind: "provider-limit", until: error.until, detail: { limited } } };
		}
		if (!asked) continue;
		const { role, result } = asked;
		const hash = textHash(role.description);
		// One search counts once, however often its step starts again. A changed text starts the count over.
		const earlier = role.assessment?.textHash === hash ? role.assessment.tries : 0;
		if (!asked.result) failure = asked.error;
		await saveAssessment(context, [id], {
			...(result ?? step.failed(role)),
			runId: run.id,
			textHash: hash,
			tries: result ? 0 : earlier + 1,
			at: new Date().toISOString(),
		});
		counts[result ? "done" : "failed"]++;
	}
	if (counts.failed && !counts.done && !counts.left && !step.kept) throw failure ?? new Error(SEARCH_FAILED);
	return { counts, model, usage };
}
