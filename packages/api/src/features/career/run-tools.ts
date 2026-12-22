import type { latestBuild } from "../runs/service";
import { ORPCError } from "@orpc/client";
import { tool } from "ai";
import { and, desc, eq, sql } from "drizzle-orm";
import z from "zod";
import { db } from "@reactive-resume/db/client";
import { application, careerRun as run, careerRunStep as step } from "@reactive-resume/db/schema";
import { activeApplications } from "../applications/access";
import { isPostingLink } from "../applications/posting";
import { postingReply } from "../build/posting-reply";
import { RESUME_PACKAGE } from "../build/procedure";
import { buildReportId } from "../dorel/report-id";
import { ROLE_SEARCH } from "../search/procedure";
import {
	CHAT_POSTING_MIN_CHARS,
	POSTING_LINK_LABEL_MAX,
	RUN_HISTORY_MAX,
	RUN_REVIEWERS_MAX,
	RUN_STEPS_MAX,
} from "./limits";

export type LatestBuild = Awaited<ReturnType<typeof latestBuild>>;
export type UsedRun = {
	id: string;
	applicationId: string | null;
	company: string | null;
	/** Missing on replies from before the chat read anything but builds. */
	procedure?: string | undefined;
};

/** The procedures the chat has names for: a run of another one isn't listed or read here. */
const READABLE = [RESUME_PACKAGE, ROLE_SEARCH];

/** The newest runs of one procedure, so daily searches never crowd out the builds. */
function recentRuns(userId: string, procedure: string) {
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
		.where(and(eq(run.userId, userId), eq(run.procedure, procedure)))
		.orderBy(desc(run.createdAt), desc(run.id))
		.limit(RUN_HISTORY_MAX);
}

// The tool has no arguments. Only the server's copy of the new message can become a posting.
function postingFromMessage(message: string) {
	const text = message.trim();
	const labeled = /^([\p{L}\p{N}\p{M} ’'-]+):\s*(https:\/\/\S+)$/iu.exec(text);
	if (labeled?.[1] && labeled[1].length <= POSTING_LINK_LABEL_MAX) return labeled[2];
	if (isPostingLink(text)) return text;
	return text.length >= CHAT_POSTING_MIN_CHARS ? text : null;
}

export type RunContext = {
	threadId?: string;
	latestBuild?: LatestBuild | undefined;
	userText?: string | undefined;
	recordRun?: (run: UsedRun) => void;
	onResume?: () => void;
};

export function canResume({
	threadId,
	latestBuild: latest,
	userText,
	applicationId,
}: RunContext & { applicationId?: string | null | undefined }) {
	return Boolean(
		threadId &&
		applicationId &&
		latest?.applicationId === applicationId &&
		latest.status === "paused" &&
		latest.pause?.kind === "needs-input" &&
		latest.pause.step === "setup" &&
		userText,
	);
}

export function runTools(input: RunContext & { userId: string; applicationId: string | null }) {
	const { userId, applicationId, threadId, latestBuild: latest } = input;
	const read_runs = tool({
		description:
			"List recent resume builds (`resume-package`), then recent AI searches for new roles (`role-search`), each newest first, or give a runId for the steps shown on that run, with a build's reviewer details.",
		inputSchema: z.strictObject({ runId: z.string().min(1).optional() }),
		execute: async ({ runId }) => {
			if (!runId) {
				const runs = await Promise.all(READABLE.map((procedure) => recentRuns(userId, procedure)));
				return {
					runs: runs.flat().map(({ applicationId, ...summary }) => {
						const { id, company, procedure } = summary;
						input.recordRun?.({ id, applicationId, company, procedure });
						return summary;
					}),
				};
			}
			const { runsService } = await import("../runs/service");
			const { id, procedure, status, display, steps, applicationId } = await runsService.getRun(userId, runId);
			if (!READABLE.includes(procedure)) throw new ORPCError("NOT_FOUND");
			const { subject, startedAt, finishedAt, durationMs, stoppedAt, pause, failure } = display;
			input.recordRun?.({ id, applicationId, company: subject?.company ?? null, procedure });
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
	if (canResume(input) && latest && threadId && applicationId && input.userText) {
		const message = input.userText;
		const resume_run = tool({
			description: "Resume the paused build with the posting in the user's latest message. Takes no arguments.",
			inputSchema: z.strictObject({}),
			execute: async () => {
				const posting = postingFromMessage(message);
				const refused = {
					resumed: false,
					reason: "Ask the user to send the posting or one public HTTPS link, or use the posting form.",
				};
				if (!posting || !postingReply.safeParse({ value: posting, sourceUrl: null }).success) return refused;
				const { runsService } = await import("../runs/service");
				try {
					await runsService.resumeRun(userId, latest.id, posting, {
						applicationId,
						threadId,
						attempts: latest.attempts,
					});
				} catch (error) {
					if (error instanceof ORPCError && error.code === "BAD_REQUEST") return refused;
					throw error;
				}
				input.onResume?.();
				return { resumed: true, runId: latest.id, reportId: buildReportId(latest, "resume"), step: 1 };
			},
		});
		return { read_runs, resume_run };
	}
	return { read_runs };
}
