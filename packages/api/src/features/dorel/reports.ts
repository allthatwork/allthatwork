import type { DbOrTx } from "@reactive-resume/db/client";
import { setTimeout as sleep } from "node:timers/promises";
import { ORPCError } from "@orpc/client";
import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import {
	agentMessage,
	agentThread,
	aiProvider,
	application,
	careerRun,
	careerRunStep,
	careerRunReport as outbox,
	careerSchedule,
	user,
} from "@reactive-resume/db/schema";
import { sendCareerNotification } from "@reactive-resume/email/transport";
import { env } from "@reactive-resume/env/server";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { findOrCreateThread, liveSearchThread, liveSubject } from "../agent/live";
import { nextMessageSequence, touchThread } from "../agent/messages-persistence";
import { isStaleAgentRun } from "../agent/runs";
import { activeApplications } from "../applications/access";
import { RESUME_PACKAGE } from "../build/procedure";
import { presentRun } from "../runs/display";
import { currentOutputs } from "../runs/procedure";
import { ROLE_SEARCH } from "../search/procedure";
import { foundRolesText } from "../search/report";
import { REPORT_STEPS_MAX, REPORT_POLL_MS, REPORT_FAILURE_LIMIT, REPORT_BATCH, REPORT_LOCK_MS } from "./limits";
import { buildReportId } from "./report-id";

type Run = typeof careerRun.$inferSelect;
type Display = Awaited<ReturnType<typeof presentRun>>;
type Action = "resume" | "posting-reply" | "retry";

/** The conversation every AI search reports in, until the user renames it. */
const SEARCH_TITLE = "AI search";

function resetTime(time: Date | null, timezone: string) {
	if (!time) return "";
	try {
		return (
			" at " +
			new Intl.DateTimeFormat("en-US", {
				timeZone: timezone,
				hour: "numeric",
				minute: "2-digit",
				timeZoneName: "short",
			}).format(time)
		);
	} catch {
		return " at " + time.toISOString();
	}
}

const limitText = (pause: { provider: string | null; until: Date | null }, timezone: string) =>
	`${pause.provider ?? "The provider"} hit its limit. I'll go on${resetTime(pause.until, timezone)} when the limit resets.`;

/** What an AI search says. Null when it found nothing new: a daily "nothing new" is noise. */
function searchText({ display, steps, status }: Display, timezone: string) {
	if (status === "completed") return foundRolesText(steps.find((step) => step.key === "finish")?.output);
	if (status === "failed") return `The AI search failed. ${display.failure}`;
	return display.pause?.kind === "provider-limit"
		? `The AI search is paused. ${limitText(display.pause, timezone)}`
		: null;
}

// Like stored career notices, use English. The card also gets the exact reset instant via runs.get.
function reportText({ display, steps, status }: Display, company: string, timezone: string, action?: Action) {
	const stopped = steps.find((step) => step.position === display.stoppedAt)?.display.label;
	const from = display.stoppedAt === null ? "" : ` from step ${display.stoppedAt + 1}`;
	if (action === "posting-reply") return `You sent the posting. I went on${from}.`;
	if (action) {
		const button = action === "retry" ? "Retry" : "Resume";
		return `You pressed ${button} on the application. The ${company} build is queued${stopped ? ` to continue at ${stopped}` : ""}.`;
	}
	if (status === "completed") {
		const { resumeId, targetingNote } = display.delivered;
		const results = [resumeId ? "a resume" : null, targetingNote ? "the targeting note" : null].filter(Boolean);
		const rounds = steps.flatMap(({ display: { members, label } }) => {
			const answered = members.filter((m) => m.status === "ran");
			if (!answered.length) return [];
			return [
				`${label}: ${answered.filter((m) => m.verdict === "yes").length} of ${answered.length} reviewers passed it.`,
			];
		});
		return [
			`The package for ${company} is built${results.length ? ": " + results.join(" and ") : ""}.`,
			...rounds,
		].join(" ");
	}
	if (status === "failed") {
		const kept = display.kept.map((position) => position + 1);
		const retained = kept.length
			? ` I kept the results of ${kept.length === 1 ? "step" : "steps"} ${kept.join(", ")}.`
			: "";
		// Publication can save a diagnostic note on failure, so don't claim that the card is unchanged.
		return `The ${company} build failed${stopped ? ` at the ${stopped} step` : ""}. ${display.failure} No new package was published.${retained}`;
	}
	const pause = display.pause;
	if (pause?.kind === "provider-limit") {
		return `The ${company} build is paused${stopped ? " at " + stopped : ""}. ${limitText(pause, timezone)}`;
	}
	if (pause?.posting)
		return `I couldn't start the ${company} build. Reply with the posting or a public HTTPS link, and I'll go on${from}.`;
	return `I couldn't continue the ${company} build. ${pause?.explanation ?? "This step needs input to continue."}`;
}

/** The live conversation a run reports in: its application's, or the one every AI search shares. */
function reportThread(tx: DbOrTx, userId: string, applicationId: string | null, title: string) {
	const fields = {
		id: agentThread.id,
		activeRunId: agentThread.activeRunId,
		activeRunStartedAt: agentThread.activeRunStartedAt,
	};
	const live = applicationId
		? liveSubject(userId, "application", eq(agentThread.applicationId, applicationId))
		: liveSearchThread(userId);
	const subject = applicationId ? { applicationId, scope: "application" } : { procedure: ROLE_SEARCH, scope: "career" };
	return findOrCreateThread(
		async () => (await tx.select(fields).from(agentThread).where(live).for("update").limit(1))[0],
		async () => {
			// Follow automatic connection order without resolving credentials. A report still works with no provider.
			const [provider] = await tx
				.select({ id: aiProvider.id })
				.from(aiProvider)
				.where(and(eq(aiProvider.userId, userId), eq(aiProvider.enabled, true), eq(aiProvider.testStatus, "success")))
				.orderBy(desc(aiProvider.isDefault), asc(aiProvider.createdAt), asc(aiProvider.id))
				.limit(1);
			return (
				await tx
					.insert(agentThread)
					.values({ userId, ...subject, title, aiProviderId: provider?.id ?? null })
					.onConflictDoNothing()
					.returning(fields)
			)[0];
		},
	);
}

async function emailReminder(run: Run, threadId: string, key: string) {
	try {
		const [owner] = await db
			.select({ email: user.email })
			.from(user)
			.innerJoin(
				careerSchedule,
				and(eq(careerSchedule.userId, user.id), eq(careerSchedule.enabled, true), eq(careerSchedule.email, true)),
			)
			.innerJoin(
				application,
				and(
					eq(application.id, run.applicationId ?? ""),
					activeApplications(run.userId),
					sql`${application.status}<>'closed'`,
				),
			)
			.innerJoin(
				careerRun,
				and(
					eq(careerRun.userId, user.id),
					eq(careerRun.id, run.id),
					eq(careerRun.status, run.status),
					eq(careerRun.attempts, run.attempts),
				),
			)
			.where(
				and(
					eq(user.id, run.userId),
					eq(user.emailVerified, true),
					sql`(${user.banned} is not true or ${user.banExpires}<=now())`,
				),
			)
			.limit(1);
		if (!owner) return;
		const sent = await sendCareerNotification({
			to: owner.email,
			subject: `${ASSISTANT_NAME} needs your help with a build`,
			text: `You have a career update in ${APP_NAME}.`,
			url: new URL("/agent/" + encodeURIComponent(threadId), env.APP_URL).toString(),
			key,
		});
		if (!sent) throw new Error("SMTP unavailable");
	} catch {
		console.error("[runs] Could not send the build reminder.");
	}
}

type Event = typeof outbox.$inferSelect;
/** One conversation's reports: an application's, or with null the AI search's. */
type Scope = { userId: string; applicationId: string | null };

// Capture only the safe text while the stopped step and the published result still belong to this event.
// A failure reading optional display data must not prevent the transition.
async function describeEvent(tx: DbOrTx, run: Run, action?: Action) {
	const steps = await tx
		.select()
		.from(careerRunStep)
		.where(eq(careerRunStep.runId, run.id))
		.orderBy(asc(careerRunStep.position))
		.limit(REPORT_STEPS_MAX);
	const view = await presentRun(tx, run, steps, currentOutputs(steps));
	const { subject } = view.display;
	if (!subject && run.procedure !== ROLE_SEARCH) return null;
	const [owner] = await tx.select({ timezone: user.timezone }).from(user).where(eq(user.id, run.userId));
	const timezone = owner?.timezone ?? "UTC";
	return subject ? reportText(view, subject.company, timezone, action) : searchText(view, timezone);
}

// Call the returned function after commit. It retries a failed outbox insert before draining the queue.
export async function reportRun(
	tx: DbOrTx,
	userId: string,
	runId: string,
	transition?: Action | Pick<Run, "status" | "error" | "pauseReason">,
) {
	const [saved] = await tx
		.select()
		.from(careerRun)
		.where(and(eq(careerRun.id, runId), eq(careerRun.userId, userId)))
		.for("update");
	if (!saved) throw new ORPCError("NOT_FOUND");
	const action = typeof transition === "string" ? transition : undefined;
	const run = typeof transition === "object" ? { ...saved, ...transition } : saved;
	const { applicationId } = run;
	// An AI search has no application, and pressing Resume or Retry for one says nothing.
	const search = run.procedure === ROLE_SEARCH && !applicationId && !action;
	const build = run.procedure === RESUME_PACKAGE && applicationId;
	if ((!build && !search) || !["paused", "completed", "failed"].includes(run.status)) return;
	// Keep the kind on the receipt even if the run moves on before delivery.
	const kind = run.status === "paused" && run.pauseReason?.kind === "provider-limit" ? "provider-limit" : run.status;
	// The form and the conversation resume the same attempt. Only the report wording differs.
	const key = action === "posting-reply" ? "resume" : (action ?? kind);
	const id = buildReportId(run, key);
	const text = await tx
		.transaction((inner) => describeEvent(inner, run, action))
		.catch(() => {
			console.error("[reports] Could not describe a run. Using its status.");
			if (search)
				return run.status === "completed" ? null : `The AI search ${run.status === "failed" ? "failed" : "is paused"}.`;
			if (action === "posting-reply") return "You sent the posting. I went on from step 1.";
			if (action)
				return action === "retry" ? "You pressed Retry on the application." : "You pressed Resume on the application.";
			return run.status === "completed"
				? "The package is built."
				: run.status === "failed"
					? "The build failed."
					: "The build is paused.";
		});
	if (!text) return;
	// The email about a search goes with its notice in Today.
	const remind = !search && !action && (run.status === "failed" || run.pauseReason?.kind === "needs-input");
	const event = { id, userId, applicationId, runId, text, remind };
	const enqueue = (writer: DbOrTx) => writer.insert(outbox).values(event).onConflictDoNothing();
	// Isolate even a broken queue write from the worker. Retry the same key after commit in that case.
	const queued = await tx
		.transaction(async (inner) => {
			await enqueue(inner);
			return true;
		})
		.catch(() => {
			console.error("[reports] Could not queue a report. Retrying after commit.");
			return false;
		});
	return async () => {
		if (!queued) await enqueue(db).catch(() => console.error("[reports] Failed to store the report after commit."));
		await retryReports({ userId, applicationId });
	};
}

function pendingTool(message: Record<string, unknown>) {
	return (
		Array.isArray(message.parts) &&
		message.parts.some(
			(part) =>
				part?.state === "approval-requested" ||
				part?.state === "approval-responded" ||
				(part?.type === "tool-ask_user_question" && part.state === "input-available"),
		)
	);
}

// Under the same thread lock as a send, leave the last assistant message in place while it can
// receive an answer. An unanswered question has no timeout. It remains actionable until answered,
// superseded by another turn, archived or deleted. The run is immediately visible through attention.
async function append(tx: DbOrTx, event: Event) {
	const { userId, applicationId, runId, id, text } = event;
	if (!text) return { delivered: true };
	const [job] = applicationId
		? await tx
				.select({ company: application.company, role: application.role })
				.from(application)
				.where(and(eq(application.id, applicationId), activeApplications(userId)))
		: [];
	if (applicationId && !job) return { delivered: false };
	const thread = await reportThread(tx, userId, applicationId, job ? `${job.company} · ${job.role}` : SEARCH_TITLE);
	const threadId = thread.id;
	const [last] = await tx
		.select({ role: agentMessage.role, message: agentMessage.uiMessage })
		.from(agentMessage)
		.where(and(eq(agentMessage.userId, userId), eq(agentMessage.threadId, threadId)))
		.orderBy(desc(agentMessage.sequence))
		.limit(1);
	if ((thread.activeRunId && !isStaleAgentRun(thread)) || (last?.role === "assistant" && pendingTool(last.message)))
		return { delivered: false, threadId };
	const sequence = await nextMessageSequence(threadId, tx);
	const [added] = await tx
		.insert(agentMessage)
		.values({
			id,
			userId,
			threadId,
			role: "assistant",
			sequence,
			uiMessage: {
				id,
				role: "assistant",
				parts: [
					{ type: "text", text },
					{ type: "data-run", data: { runId } },
				],
			},
		})
		.onConflictDoNothing({ target: agentMessage.id })
		.returning({ id: agentMessage.id });
	if (!added) return { delivered: true };
	await touchThread({ threadId, userId }, tx);
	return { delivered: true, threadId };
}

const inScope = (applicationId: string | null) =>
	applicationId ? eq(outbox.applicationId, applicationId) : isNull(outbox.applicationId);

// Lock only the oldest outstanding event per application, or of the AI searches. A second process skips that one
// until this transaction commits. Inserting the message and retiring the receipt are atomic.
async function deliverOne(tx: DbOrTx, scope?: Scope) {
	const [event] = await tx
		.select()
		.from(outbox)
		.where(
			and(
				isNotNull(outbox.retryAt),
				scope ? and(eq(outbox.userId, scope.userId), inScope(scope.applicationId)) : sql`${outbox.retryAt} <= now()`,
				sql`not exists (select 1 from career_run_report prior where prior.application_id is not distinct from ${outbox.applicationId}
					and prior.user_id=${outbox.userId} and prior.ordinal < ${outbox.ordinal} and prior.retry_at is not null)`,
			),
		)
		.orderBy(asc(outbox.retryAt), asc(outbox.ordinal))
		.limit(1)
		.for("update", { skipLocked: true });
	if (!event) return null;
	const owned = and(eq(outbox.userId, event.userId), eq(outbox.id, event.id));
	let result: Awaited<ReturnType<typeof append>>;
	try {
		result = await tx.transaction(async (inner) => {
			await inner.execute(sql`select set_config('lock_timeout',${String(REPORT_LOCK_MS)},true)`);
			return append(inner, event);
		});
	} catch {
		const failures = event.failures + 1;
		const parked = failures >= REPORT_FAILURE_LIMIT;
		console.error(
			parked
				? "[reports] Delivery repeatedly failed. Report retained for manual retry."
				: "[reports] Delivery failed. Will retry.",
		);
		await tx
			.update(outbox)
			.set({ failures, retryAt: parked ? null : new Date(Date.now() + REPORT_POLL_MS * 2 ** failures) })
			.where(owned);
		return { more: !scope };
	}
	await tx
		.update(outbox)
		.set(
			result.delivered
				? { retryAt: null, text: null, remind: false }
				: { retryAt: new Date(Date.now() + REPORT_POLL_MS), remind: false },
		)
		.where(owned);
	const threadId = result.threadId;
	if (event.remind && threadId) {
		const [run] = await tx
			.select()
			.from(careerRun)
			.where(
				and(
					eq(careerRun.id, event.runId),
					eq(careerRun.userId, event.userId),
					eq(careerRun.applicationId, event.applicationId ?? ""),
				),
			);
		if (run && event.id === buildReportId(run, run.status))
			return { more: result.delivered || !scope, email: () => emailReminder(run, threadId, event.id) };
	}
	return { more: result.delivered || !scope };
}

export async function retryReports(scope?: Scope) {
	try {
		for (let i = 0; i < REPORT_BATCH; i++) {
			const result = await db.transaction((tx) => deliverOne(tx, scope));
			await result?.email?.();
			if (!result?.more) break;
		}
	} catch {
		console.error("[reports] Could not drain the report queue. Will retry.");
	}
}

export async function runReportWorker(signal: AbortSignal) {
	while (!signal.aborted) {
		await retryReports();
		await sleep(REPORT_POLL_MS, undefined, { signal }).catch(() => {});
	}
}
