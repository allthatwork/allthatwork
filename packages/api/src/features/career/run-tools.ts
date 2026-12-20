import type { latestBuild } from "../runs/service";
import { tool } from "ai";
import { and, desc, eq, sql } from "drizzle-orm";
import z from "zod";
import { db } from "@reactive-resume/db/client";
import { application, careerRun as run, careerRunStep as step } from "@reactive-resume/db/schema";
import { activeApplications } from "../applications/access";
import { isPostingLink } from "../applications/posting";
import { RUN_HISTORY_MAX, RUN_REVIEWERS_MAX, RUN_STEPS_MAX } from "./limits";

export type LatestBuild = Awaited<ReturnType<typeof latestBuild>>;
export type UsedRun = { id: string; applicationId: string | null; company: string | null };

function recentRuns(userId: string) {
	return db
		.select({
			id: run.id,
			procedure: run.procedure,
			status: run.status,
			applicationId: application.id,
			company: application.company,
			role: application.role,
			startedAt: sql<Date | null>`(select min(${step.startedAt}) from ${step} where ${step.runId} = ${run.id})`.mapWith(
				step.startedAt,
			),
			finishedAt:
				sql<Date | null>`case when ${run.status} in ('completed','failed','canceled') then ${run.updatedAt} end`.mapWith(
					run.updatedAt,
				),
		})
		.from(run)
		.leftJoin(application, and(eq(application.id, run.applicationId), activeApplications(userId)))
		.where(eq(run.userId, userId))
		.orderBy(desc(run.createdAt), desc(run.id))
		.limit(RUN_HISTORY_MAX);
}

// A model may copy the paste or link, never select words from a question, tool result or older turn.
function postingFromMessage(message: string, text: string) {
	const reply = message.trim();
	const supplied = reply.replace(/^(?:here(?:['’]s| is) (?:the )?)?(?:posting|link|job description)\s*:\s*/iu, "");
	if (!supplied || (supplied !== text.trim() && reply !== text.trim())) return null;
	if (isPostingLink(supplied)) return supplied;
	// Refuse questions (including a question about a link) and short conversation commands.
	// Allow a pasted ad to contain a question in a later paragraph.
	const firstLine = supplied.split(/\r?\n/u, 1)[0] ?? "";
	if (
		/[?？؟]/u.test(firstLine) ||
		/[?？؟]$/u.test(supplied) ||
		/^(?:who|what|when|where|why|which|how|can|could|should|would|will|do|did|does|is|are|was|has|have|please|don['’]t|no|stop|resume|continue|go on|yes)\b/iu.test(
			firstLine,
		)
	)
		return null;
	return supplied;
}

export function runTools(input: {
	userId: string;
	applicationId: string | null;
	threadId?: string;
	latestBuild?: LatestBuild | undefined;
	userText?: string | undefined;
	recordRun?: (run: UsedRun) => void;
}) {
	const { userId, applicationId, threadId, latestBuild: latest } = input;
	const read_runs = tool({
		description: "List recent runs newest first, or give a runId for the steps and reviewer details shown on that run.",
		inputSchema: z.strictObject({ runId: z.string().min(1).optional() }),
		execute: async ({ runId }) => {
			if (!runId) {
				const runs = await recentRuns(userId);
				return {
					runs: runs.map(({ applicationId, ...summary }) => {
						input.recordRun?.({ id: summary.id, applicationId, company: summary.company });
						return summary;
					}),
				};
			}
			const { runsService } = await import("../runs/service");
			const { id, procedure, status, display, steps, applicationId } = await runsService.getRun(userId, runId);
			const { subject, startedAt, finishedAt, durationMs, stoppedAt, pause, failure } = display;
			input.recordRun?.({ id, applicationId, company: subject?.company ?? null });
			return {
				id,
				procedure,
				status,
				subject,
				startedAt,
				finishedAt,
				durationMs,
				stoppedAt,
				pause,
				failure,
				steps: steps.slice(0, RUN_STEPS_MAX).map(({ position, status, display }) => ({
					position,
					status,
					label: display.label,
					summary: display.summary,
					model: display.model,
					durationMs: display.durationMs,
					members: display.members
						.slice(0, RUN_REVIEWERS_MAX)
						.map(({ letter, status, score, verdict, model, note }) => ({
							letter,
							status,
							score,
							verdict,
							model,
							note,
						})),
				})),
			};
		},
	});
	if (
		threadId &&
		applicationId &&
		latest?.applicationId === applicationId &&
		latest.status === "paused" &&
		latest.pause?.kind === "needs-input" &&
		latest.pause.step === "setup" &&
		input.userText
	) {
		const message = input.userText;
		const resume_run = tool({
			description:
				"Continue this build with the exact posting text or one public HTTPS link supplied in the current reply.",
			inputSchema: z.strictObject({ text: z.string() }),
			execute: async ({ text }) => {
				const posting = postingFromMessage(message, text);
				if (!posting)
					return { resumed: false, reason: "Ask the user to send just the posting or its public HTTPS link." };
				const { runsService } = await import("../runs/service");
				await runsService.resumeRun(userId, latest.id, posting, { applicationId, threadId });
				return { resumed: true, runId: latest.id, step: 1 };
			},
		});
		return { read_runs, resume_run };
	}
	return { read_runs };
}
