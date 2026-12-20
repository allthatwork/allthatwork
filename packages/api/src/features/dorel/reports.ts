import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import {
	agentMessage,
	agentThread,
	aiProvider,
	application,
	careerRun,
	careerRunStep,
	careerSchedule,
	user,
} from "@reactive-resume/db/schema";
import { sendCareerNotification } from "@reactive-resume/email/transport";
import { env } from "@reactive-resume/env/server";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { generateId } from "@reactive-resume/utils/string";
import { findOrCreateThread, liveSubject } from "../agent/live";
import { nextMessageSequence, touchThread } from "../agent/messages-persistence";
import { activeApplications } from "../applications/access";
import { RESUME_PACKAGE } from "../build/procedure";
import { presentRun } from "../runs/display";
import { currentOutputs } from "../runs/procedure";
import { REPORT_STEPS_MAX } from "./limits";

type Run = typeof careerRun.$inferSelect;
type Display = Awaited<ReturnType<typeof presentRun>>;
type Action = "resume" | "retry";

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

// Like stored career notices, use English. The card also gets the exact reset instant via runs.get.
function reportText({ display, steps, status }: Display, company: string, timezone: string, action?: Action) {
	const stopped = steps.find((step) => step.position === display.stoppedAt)?.display.label;
	const from = display.stoppedAt === null ? "" : ` from step ${display.stoppedAt + 1}`;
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
		return `The ${company} build is paused${stopped ? " at " + stopped : ""}. ${pause.provider ?? "The provider"} hit its limit. I'll go on${resetTime(pause.until, timezone)} when the limit resets.`;
	}
	if (pause?.posting)
		return `I couldn't start the ${company} build. Paste the posting or a public HTTPS link, and I'll go on${from}.`;
	return `I couldn't continue the ${company} build. ${pause?.explanation ?? "This step needs input to continue."}`;
}

function reportThread(tx: DbOrTx, userId: string, applicationId: string, title: string) {
	const live = liveSubject(userId, "application", eq(agentThread.applicationId, applicationId));
	return findOrCreateThread(
		async () => (await tx.select({ id: agentThread.id }).from(agentThread).where(live).for("update").limit(1))[0],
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
					.values({ userId, applicationId, scope: "application", title, aiProviderId: provider?.id ?? null })
					.onConflictDoNothing()
					.returning({ id: agentThread.id })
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

// The caller owns the transition transaction. Project its outcome before the final lease check, or the
// stopped step before a resume/retry clears it. Only the winner of the insert may send mail after commit.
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
	if (run.procedure !== RESUME_PACKAGE || !run.applicationId || !["paused", "completed", "failed"].includes(run.status))
		return;
	const key = `build:${run.id}:${run.attempts}:${action ?? run.status}`;
	const [already] = await tx
		.select({ id: agentMessage.id })
		.from(agentMessage)
		.where(and(eq(agentMessage.userId, userId), eq(agentMessage.id, key)));
	if (already) return;
	const steps = await tx
		.select()
		.from(careerRunStep)
		.where(eq(careerRunStep.runId, run.id))
		.orderBy(asc(careerRunStep.position))
		.limit(REPORT_STEPS_MAX);
	const view = await presentRun(tx, run, steps, currentOutputs(steps));
	if (!view.display.subject) return;
	const { company, role } = view.display.subject;
	const [owner] = await tx.select({ timezone: user.timezone }).from(user).where(eq(user.id, userId));
	const text = reportText(view, company, owner?.timezone ?? "UTC", action);
	const { id: threadId } = await reportThread(tx, userId, run.applicationId, `${company} · ${role}`);
	const sequence = await nextMessageSequence(threadId, tx);
	const [added] = await tx
		.insert(agentMessage)
		.values({
			id: key,
			userId,
			threadId,
			role: "assistant",
			sequence,
			uiMessage: {
				id: generateId(),
				role: "assistant",
				parts: [
					{ type: "text", text },
					{ type: "data-run", data: { runId } },
				],
			},
		})
		.onConflictDoNothing({ target: agentMessage.id })
		.returning({ id: agentMessage.id });
	if (!added) return;
	await touchThread({ threadId, userId }, tx);
	if (!action && (run.status === "failed" || view.display.pause?.kind === "needs-input"))
		return () => emailReminder(run, threadId, key);
}
