import type { StepContext } from "../runs/procedure";
import { ORPCError } from "@orpc/client";
import { and, eq } from "drizzle-orm";
import z from "zod";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { buildMarkdown } from "@reactive-resume/resume/markdown";
import { parseResumeData } from "@reactive-resume/schema/resume/data";
import { renderCopy } from "../build/reviewed-copy";
import { runReviewRound } from "../build/reviews";
import { readLineup } from "../build/setup";
import { careerService } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { NO_POSTING, NO_SENT_RESUME } from "./procedure";

export type SetupOutput = Awaited<ReturnType<typeof setup>>["output"];

/** What the start saved with the run. */
export const startInputSchema = z.object({
	interviewId: z.string().min(1),
	/** The resume the user picked; null for the one that was sent. */
	resumeId: z.string().min(1).nullable(),
	locale: z.string().min(1),
	/** Whether a schedule started it: out of budget it ends, and never waits for next month. */
	scheduled: z.boolean().default(false),
});

/** Whether the run was started by a schedule. */
export const isScheduled = (run: StepContext["run"]) => startInputSchema.parse(run.input).scheduled;

export const REVIEW_ROUND = 1;

/** Knowledge as the AI may read it for this application now; the run fails when the job or the interview is gone. */
export async function readKnowledge(userId: string, applicationId: string | null, interviewId: string) {
	if (!applicationId) throw new StepFailed("This review has no application.");
	try {
		// The version is the one Library compares a saved item with, which names no interview.
		const context = await careerService.context({ userId, applicationId });
		if (!context.application) throw new StepFailed("The application is gone.");
		const interview = context.application.activity.find((entry) => entry.id === interviewId);
		if (interview?.type !== "interview")
			throw new StepFailed("The interview is no longer on this application. Start the review again.");
		return { ...context, application: context.application, interview };
	} catch (error) {
		if (error instanceof ORPCError && error.code === "NOT_FOUND") throw new StepFailed("The application is gone.");
		throw error;
	}
}

/**
 * The resume to review and the date changes are counted from. The sent version is read by its id: the coach's context
 * leaves it out when a corrected or switched-off fact came from it.
 */
async function readResume(userId: string, sentVersionId: string | null, pickedId: string | null) {
	const { resume, resumeVersion, user } = tables;
	const [[sent], [picked], [account]] = await Promise.all([
		sentVersionId
			? db
					.select({
						data: resumeVersion.data,
						date: resumeVersion.createdAt,
						name: resume.name,
						pages: resume.resumePages,
					})
					.from(resumeVersion)
					.innerJoin(resume, eq(resume.id, resumeVersion.resumeId))
					.where(and(eq(resumeVersion.id, sentVersionId), eq(resumeVersion.userId, userId)))
			: [],
		pickedId
			? db
					.select({ data: resume.data, date: resume.updatedAt, name: resume.name, pages: resume.resumePages })
					.from(resume)
					.where(and(eq(resume.id, pickedId), eq(resume.userId, userId)))
			: [],
		db.select({ pages: user.resumePages }).from(user).where(eq(user.id, userId)),
	]);
	const read = pickedId ? picked : sent;
	if (!read) throw new StepFailed(pickedId ? "The resume you picked is gone. Pick another one." : NO_SENT_RESUME);
	const data = parseResumeData(read.data);
	return {
		since: (sent ?? read).date.toISOString(),
		pageTarget: read.pages ?? account?.pages ?? 1,
		resume: {
			source: pickedId ? ("picked" as const) : ("sent" as const),
			name: read.name,
			date: read.date.toISOString(),
			data,
			text: buildMarkdown(data),
		},
	};
}

/** Reads, once, what is reviewed and by whom, so a retry never reviews something else. */
export async function setup({ run, signal }: StepContext) {
	const start = startInputSchema.parse(run.input);
	const { application, interview, profile, version } = await readKnowledge(
		run.userId,
		run.applicationId,
		start.interviewId,
	);
	const posting = application.jobDescription?.trim();
	if (!posting) throw new StepFailed(NO_POSTING);
	const [lineup, rules, read] = await Promise.all([
		readLineup(run.userId, profile.buildModels),
		careerService.resumeRules(run.userId),
		readResume(run.userId, application.sentResumeVersionId, start.resumeId),
	]);
	const resumeRules = { lastPageFill: rules.lastPageFill };
	const { sha256 } = await renderCopy({ signal }, { pageTarget: read.pageTarget, resumeRules }, read.resume.data);
	return {
		output: {
			...read,
			interviewId: interview.id,
			locale: start.locale,
			company: application.company,
			role: application.role,
			posting: { text: posting },
			resumeRules,
			lineup,
			sha256,
			inputVersion: version,
			// A run set up before the brief read earlier rounds has no such field, and finishes with the message it had.
			readsEarlierRounds: true as boolean | undefined,
		},
	};
}

/** One blind round on the resume as it was read, by the reviewers a build would ask. */
export function review({ run, lockRun, signal, inputs }: StepContext) {
	const setup = inputs.setup as SetupOutput;
	const { writer } = setup.lineup;
	return runReviewRound({
		run,
		lockRun,
		signal,
		round: REVIEW_ROUND,
		reviewOnly: true,
		endsOutOfBudget: isScheduled(run),
		kind: { action: "interview-review" },
		setup,
		// Nothing was written: the writer stands in, so a reviewer on its model isn't counted as independent.
		writtenBy: { connection: writer, model: writer.model, fellBackFrom: [] },
		fit: { candidate: setup.resume.data, sha256: setup.sha256 },
	});
}
