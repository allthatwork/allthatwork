import type { ReviewOutput } from "../build/reviews";
import type { StepContext, StepResult } from "../runs/procedure";
import type { BriefOutput } from "./brief";
import type { SetupOutput } from "./setup";
import type { InterviewReview } from "@reactive-resume/schema/career";
import { and, eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { interviewReviewSchema } from "@reactive-resume/schema/career";
import { stableId } from "@reactive-resume/utils/string";
import { activeApplications } from "../applications/access";
import { reachableFacts } from "../career/service";
import { StepFailed } from "../runs/procedure";
import {
	CHANGES_SHOWN_MAX,
	DOUBTS_MAX,
	GAPS_MAX,
	HEADLINE_CHARS,
	HEADLINE_WORDS,
	MISSING_FACTS_MAX,
	TALKING_POINTS_MAX,
} from "./limits";
import { INTERVIEW_PREP } from "./procedure";
import { startInputSchema } from "./setup";

type Card = Pick<typeof tables.application.$inferSelect, "sourceUrl" | "location" | "salary" | "activity">;

/** The empty fields worth filling in before the interview, read from the card and never from the model. */
export function emptyFieldsOf(card: Card, interviewId: string): InterviewReview["emptyFields"] {
	const interview = card.activity.find((entry) => entry.id === interviewId);
	return [
		...(card.sourceUrl?.trim() ? [] : (["posting-link"] as const)),
		...(card.location?.trim() ? [] : (["location"] as const)),
		...(card.salary?.trim() ? [] : (["salary"] as const)),
		...(interview?.type === "interview" && !interview.participants.length ? (["interviewers"] as const) : []),
	];
}

/** The headline in at most `HEADLINE_WORDS` words: the prompt asks for them, and a longer one is cut. */
export function shortHeadline(text: string) {
	const words = text.trim().split(/\s+/u);
	const cut = words.slice(0, HEADLINE_WORDS).join(" ");
	return (words.length > HEADLINE_WORDS ? `${cut.replace(/[\s.,;:!?–—-]+$/u, "")}…` : cut).slice(0, HEADLINE_CHARS);
}

const citedFacts = (review: Pick<InterviewReview, "changes" | "gaps" | "talkingPoints">) => [
	...new Set([
		...review.changes.map((change) => change.factId),
		...[...review.gaps, ...review.talkingPoints].flatMap((entry) => entry.factIds),
	]),
];

/** Saves the review and its notice once, however often the step runs: both are found again by ids made from the run. */
export async function finish({ run, inputs, lockRun }: StepContext): Promise<StepResult> {
	if (!lockRun) throw new Error("Saving a review requires a claimed run.");
	const setup = inputs.setup as SetupOutput;
	const review = inputs.review as ReviewOutput;
	const brief = inputs.brief as BriefOutput;
	const { userId, applicationId } = run;
	const pickedId = startInputSchema.parse(run.input).resumeId;
	const id = stableId(`${INTERVIEW_PREP}:${run.id}`);
	if (!applicationId) throw new StepFailed("This review has no application.");
	await db.transaction(async (tx) => {
		const checkRun = await lockRun(tx, userId);
		const [card] = await tx
			.select()
			.from(tables.application)
			.where(and(eq(tables.application.id, applicationId), activeApplications(userId)))
			.for("no key update");
		if (!card) throw new StepFailed("The application is gone.");
		// A fact switched off, made private or forgotten since the brief was written leaves the review.
		const cited = citedFacts(brief);
		const reaching = new Set((await reachableFacts({ userId, applicationId }, cited, tx)).map((fact) => fact.id));
		const changes = brief.changes.filter((change) => reaching.has(change.factId));
		const data = interviewReviewSchema.parse({
			kind: "interview-review",
			// The headline names no facts, so once one is gone it can't be trusted not to repeat it. An empty one repeated
			// a number that only an earlier round had.
			headline: shortHeadline((reaching.size === cited.length && brief.headline) || `${card.company} · ${card.role}`),
			resume: {
				source: setup.resume.source,
				name: setup.resume.name,
				date: setup.resume.date,
				...(pickedId ? { id: pickedId } : {}),
			},
			since: setup.since,
			reviewers: review.reviewers.map(({ answeredModel, model, fit, verdict, independent }) => ({
				model: answeredModel ?? model,
				fit,
				verdict,
				independent,
			})),
			doubts: brief.doubts.slice(0, DOUBTS_MAX),
			changes: changes.slice(0, CHANGES_SHOWN_MAX),
			changesNotShown: Math.max(0, changes.length - CHANGES_SHOWN_MAX),
			storyIds: brief.storyIds,
			// Its answer and a talking point rest on every fact they name, so losing one opens the gap and drops the point.
			gaps: brief.gaps.slice(0, GAPS_MAX).map((gap) => {
				const factIds = gap.factIds.filter((factId) => reaching.has(factId));
				return factIds.length === gap.factIds.length ? gap : { ...gap, status: "open" as const, answer: "", factIds };
			}),
			talkingPoints: brief.talkingPoints
				.filter((point) => point.factIds.every((factId) => reaching.has(factId)))
				.slice(0, TALKING_POINTS_MAX),
			missingFacts: brief.missingFacts.slice(0, MISSING_FACTS_MAX),
			emptyFields: emptyFieldsOf(card, setup.interviewId),
		} satisfies InterviewReview);
		await tx
			.insert(tables.careerArtifact)
			.values({
				id,
				userId,
				applicationId,
				interviewId: setup.interviewId,
				title: data.headline,
				data,
				evidence: { factIds: citedFacts(data), storyIds: brief.storyIds },
				inputVersion: setup.inputVersion,
				aiOperationId: brief.operationId,
			})
			.onConflictDoNothing();
		await tx
			.insert(tables.careerNotification)
			.values({
				id,
				userId,
				applicationId,
				key: id,
				notice: { type: "interview-review", company: card.company, role: card.role },
				url: `/dashboard/applications/${encodeURIComponent(applicationId)}/prepare?round=${encodeURIComponent(setup.interviewId)}#review`,
			})
			.onConflictDoNothing();
		await checkRun();
	});
	return { output: { savedItemId: id } };
}
