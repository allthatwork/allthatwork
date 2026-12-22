import type { DbOrTx } from "@reactive-resume/db/client";
import type { ReportEvent } from "@reactive-resume/schema/runs";
import { setTimeout as sleep } from "node:timers/promises";
import { ORPCError } from "@orpc/client";
import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import {
	agentMessage,
	agentThread,
	application,
	careerRun,
	careerRunStep,
	careerRunReport as outbox,
	careerSchedule,
	user,
} from "@reactive-resume/db/schema";
import { sendCareerNotification } from "@reactive-resume/email/transport";
import { env } from "@reactive-resume/env/server";
import { isReviewReport, reviewReportId } from "@reactive-resume/schema/runs";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { findOrCreateThread, liveSearchThread, liveSubject } from "../agent/live";
import { nextMessageSequence, touchThread } from "../agent/messages-persistence";
import { isStaleAgentRun } from "../agent/runs";
import { aiProvidersService } from "../ai-providers/service";
import { activeApplications } from "../applications/access";
import { RESUME_PACKAGE } from "../build/procedure";
import { INTERVIEW_PREP } from "../interview-prep/procedure";
import { presentRun } from "../runs/display";
import { currentOutputs } from "../runs/procedure";
import { limitText, reportText } from "../runs/words";
import { ROLE_SEARCH } from "../search/procedure";
import { foundRolesText } from "../search/report";
import { REPORT_STEPS_MAX, REPORT_POLL_MS, REPORT_FAILURE_LIMIT, REPORT_BATCH, REPORT_LOCK_MS } from "./limits";
import { buildReportId } from "./report-id";

type Run = typeof careerRun.$inferSelect;
type Display = Awaited<ReturnType<typeof presentRun>>;
type Action = "resume" | "posting-reply" | "retry";

/** The conversation every AI search reports in, until the user renames it. */
const SEARCH_TITLE = "AI search";

/** What an AI search says. Null when it found nothing new: a daily "nothing new" is noise. */
function searchText({ display, steps, status }: Display, timezone: string) {
	if (status === "completed") return foundRolesText(steps.find((step) => step.key === "finish")?.output);
	if (status === "failed") return `The AI search failed. ${display.failure}`;
	return display.pause?.kind === "provider-limit"
		? `The AI search is paused. ${limitText(display.pause, timezone)}`
		: null;
}

/** What an interview review says: that it is ready, failed or waits, and where to read it. */
function reviewText({ display, status }: Display, company: string, timezone: string) {
	const review = `The resume review for ${company}`;
	if (status === "completed") return `${review} is ready. It's on the Interview prep tab.`;
	if (status === "failed") return `${review} failed. ${display.failure} See the Interview prep tab.`;
	return `${review} is paused. ${display.pause?.kind === "provider-limit" ? limitText(display.pause, timezone) : ""}`.trim();
}

/** What happened to a build: the one source of its report's English and of the sentence the web shows. */
function buildEvent({ display, steps, status }: Display, company: string, action?: Action): ReportEvent {
	const at = steps.find((step) => step.position === display.stoppedAt);
	const stopped = at ? { key: at.key, position: at.position } : null;
	const report = { version: 1, company, stopped } as const;
	if (action === "posting-reply") return { version: 1, kind: action, stopped };
	if (action) return { ...report, kind: action };
	if (status === "completed") {
		const { resumeId, targetingNote } = display.delivered;
		const rounds = steps.flatMap(({ key, position, display: { members } }) => {
			const answered = members.filter((member) => member.status === "ran");
			const passed = answered.filter((member) => member.verdict === "yes").length;
			return answered.length ? [{ step: { key, position }, passed, answered: answered.length }] : [];
		});
		return { version: 1, kind: status, company, resume: !!resumeId, targetingNote, rounds };
	}
	if (status === "failed") {
		const { failureCode, failureValues, kept } = display;
		return { ...report, kind: status, failureCode: failureCode ?? "unknown", failureValues, kept };
	}
	const { pause } = display;
	return pause?.kind === "provider-limit"
		? { ...report, kind: pause.kind, provider: pause.provider, until: pause.until?.toISOString() ?? null }
		: { ...report, kind: "needs-input", posting: pause?.posting ?? false };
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
			const aiProviderId = await aiProvidersService.getDefaultId(userId, tx);
			return (
				await tx
					.insert(agentThread)
					.values({ userId, ...subject, title, aiProviderId })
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

type Receipt = typeof outbox.$inferSelect;
/** One conversation's reports: an application's, or with null the AI search's. */
type Scope = { userId: string; applicationId: string | null };

// Capture only the safe text and values while the stopped step and the published result still belong to this event.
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
	if (!subject) return { text: searchText(view, timezone), event: null };
	if (run.procedure === INTERVIEW_PREP) return { text: reviewText(view, subject.company, timezone), event: null };
	const event = buildEvent(view, subject.company, action);
	return { text: reportText(event, timezone), event };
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
	// An AI search has no application. Pressing Resume or Retry for one, or for an interview review, says nothing.
	const search = run.procedure === ROLE_SEARCH && !applicationId && !action;
	const build = run.procedure === RESUME_PACKAGE && applicationId;
	const review = run.procedure === INTERVIEW_PREP && applicationId && !action;
	if ((!build && !search && !review) || !["paused", "completed", "failed"].includes(run.status)) return;
	// Keep the kind on the receipt even if the run moves on before delivery.
	const kind = run.status === "paused" && run.pauseReason?.kind === "provider-limit" ? "provider-limit" : run.status;
	// The form and the conversation resume the same attempt. Only the report wording differs.
	const key = action === "posting-reply" ? "resume" : (action ?? kind);
	const id = review ? reviewReportId(run, key) : buildReportId(run, key);
	const fallback = () => {
		if (search)
			return run.status === "completed" ? null : `The AI search ${run.status === "failed" ? "failed" : "is paused"}.`;
		if (review)
			return `The resume review ${run.status === "completed" ? "is ready" : run.status === "failed" ? "failed" : "is paused"}.`;
		if (action === "posting-reply") return "You sent the posting. I went on from step 1.";
		if (action)
			return action === "retry" ? "You pressed Retry on the application." : "You pressed Resume on the application.";
		return run.status === "completed"
			? "The package is built."
			: run.status === "failed"
				? "The build failed."
				: "The build is paused.";
	};
	const said = await tx
		.transaction((inner) => describeEvent(inner, run, action))
		.catch(() => {
			console.error("[reports] Could not describe a run. Using its status.");
			return { text: fallback(), event: null };
		});
	if (!said?.text) return;
	// The email about a search goes with its notice in Today, and a review asks for nothing.
	const remind = !!build && !action && (run.status === "failed" || run.pauseReason?.kind === "needs-input");
	const receipt = { id, userId, applicationId, runId, ...said, remind };
	const enqueue = (writer: DbOrTx) => writer.insert(outbox).values(receipt).onConflictDoNothing();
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
async function append(tx: DbOrTx, receipt: Receipt) {
	const { userId, applicationId, runId, id, text, event } = receipt;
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
					// A review's message is text only: its run belongs to the Interview prep tab.
					...(isReviewReport(id) ? [] : [{ type: "data-run", data: { runId, ...(event && { event }) } }]),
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
				? { retryAt: null, text: null, event: null, remind: false }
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
