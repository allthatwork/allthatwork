import type { ReviewOutput } from "../build/reviews";
import type { StepContext, StepResult } from "../runs/procedure";
import type { SetupOutput } from "./setup";
import type { InterviewReview } from "@reactive-resume/schema/career";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { and, eq } from "drizzle-orm";
import z from "zod";
import { interviewReviewSystemPrompt } from "@reactive-resume/ai/prompts";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { numberKey, numbersIn } from "@reactive-resume/resume/claim-gate";
import { interviewReviewSchema } from "@reactive-resume/schema/career";
import { promptFact, promptStory } from "@reactive-resume/utils/knowledge";
import { storyText } from "@reactive-resume/utils/relevance";
import { unreadable, withinBudget } from "../build/draft";
import { addUsage, callJson, callWriter } from "../build/model";
import { careerService } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { changedSince, type FactChange } from "./changes";
import { BRIEF_RERUNS } from "./limits";
import { readKnowledge, REVIEW_ROUND } from "./setup";

const saved = interviewReviewSchema.shape;

/** The reply, without the caps on its lists: code checks every entry first, then keeps the most that are shown. */
export const briefReplySchema = z.object({
	headline: saved.headline.min(1),
	doubts: z.array(saved.doubts.element),
	changes: z.array(saved.changes.element.omit({ change: true })),
	gaps: z.array(saved.gaps.element),
	talkingPoints: z.array(saved.talkingPoints.element),
	missingFacts: z.array(saved.missingFacts.element),
});
export type BriefReply = z.infer<typeof briefReplySchema>;

/** The reply once code has checked it: what `finish` saves, before the most of each list is kept. */
export type BriefOutput = Pick<
	InterviewReview,
	"headline" | "doubts" | "changes" | "storyIds" | "gaps" | "talkingPoints" | "missingFacts"
> & { operationId: string };

const UNREADABLE_BRIEF =
	"The reply must be one JSON object with headline, doubts, changes, gaps, talkingPoints and missingFacts, in the shape asked for.";

/** Case, spacing and Markdown's marks set aside: the model reads the resume as Markdown and may quote it without. */
const plain = (text: string) =>
	text
		.normalize("NFKC")
		.replace(/[*_`\\]/gu, "")
		.replace(/\s+/gu, " ")
		.trim()
		.toLowerCase();
const numberKeys = (texts: readonly string[]) => new Set(texts.flatMap(numbersIn).map(numberKey));

/**
 * The model's reply held to what the call sent and what the resume says. Facts it didn't send are dropped, every
 * change it left out is added at the end, and nothing is kept on the model's word alone: a change is on the resume only
 * with a quote found there, a gap is closed only with a fact, and a talking point states only its facts' numbers.
 */
export function checkedBrief(
	reply: BriefReply,
	{
		sent,
		changes,
		resume,
	}: {
		sent: ReadonlyMap<string, string>;
		/** Every change with the fact's text today, the ones that didn't fit in the call included. */
		changes: readonly (FactChange & { text: string })[];
		resume: string;
	},
) {
	const page = plain(resume);
	const byId = new Map(changes.map((change) => [change.factId, change]));
	const known = (ids: readonly string[]) => [...new Set(ids)].filter((id) => sent.has(id));
	const carried = (change: (typeof changes)[number], quote: string | null) => {
		const text = plain(quote ?? "");
		if (!text || !page.includes(text)) return null;
		if (change.change === "added") return quote;
		// The old wording doesn't carry the correction: words the old text had too, all of it, or a number it lost.
		const [was, now] = [plain(change.was), plain(change.text)];
		if (was.includes(text) || (text.includes(was) && !text.includes(now))) return null;
		const kept = numberKeys([change.text]);
		const replaced = [...numberKeys([change.was])].filter((number) => !kept.has(number));
		const quoted = numberKeys([text]);
		return replaced.some((number) => quoted.has(number)) ? null : quote;
	};
	const ranked = new Map<string, BriefOutput["changes"][number]>();
	for (const { factId, reason, quote } of reply.changes) {
		const change = byId.get(factId);
		if (!change || !sent.has(factId) || ranked.has(factId)) continue;
		ranked.set(factId, { factId, change: change.change, reason, quote: carried(change, quote) });
	}
	for (const change of changes) {
		const { factId } = change;
		if (ranked.has(factId)) continue;
		// The model didn't look for it, so code does: the resume may say it in the fact's own words.
		const quote = saved.changes.element.shape.quote.safeParse(change.text).data ?? null;
		ranked.set(factId, { factId, change: change.change, reason: "", quote: carried(change, quote) });
	}
	return {
		headline: reply.headline,
		doubts: reply.doubts.filter(Boolean),
		changes: [...ranked.values()],
		gaps: reply.gaps.map((gap) => {
			const factIds = known(gap.factIds);
			// Without a fact it is open, and the answer that called it closed goes too.
			return factIds.length || gap.status === "open"
				? { ...gap, factIds }
				: { ...gap, status: "open" as const, answer: "", factIds };
		}),
		talkingPoints: reply.talkingPoints
			.map((point) => ({ ...point, factIds: known(point.factIds) }))
			.filter(({ text, factIds }) => {
				const stated = numberKeys(factIds.map((id) => sent.get(id) ?? ""));
				return factIds.length > 0 && [...numberKeys([text])].every((number) => stated.has(number));
			}),
		missingFacts: reply.missingFacts.filter(Boolean),
	};
}

/** What each reviewer that ran wrote about the PDF of this round. */
const reviewerAnswers = (runId: string, sha256: string) => {
	const table = tables.careerBuildReview;
	return db
		.select({ letter: table.letter, answer: table.answer, fit: table.fit, verdict: table.verdict })
		.from(table)
		.where(
			and(eq(table.runId, runId), eq(table.round, REVIEW_ROUND), eq(table.pdfSha256, sha256), eq(table.status, "ran")),
		)
		.orderBy(table.letter);
};

/** One writer call that ranks what changed and prepares the user, checked by `checkedBrief`. */
export async function brief({ run, signal, inputs }: StepContext): Promise<StepResult> {
	const setup = inputs.setup as SetupOutput;
	const { sha256 } = inputs.review as ReviewOutput;
	// Read now, not in setup: the reviews can take a day, and a fact switched off since then is never sent.
	const [context, rows, storyRows, answers] = await Promise.all([
		readKnowledge(run.userId, run.applicationId, setup.interviewId),
		careerService.facts({ userId: run.userId, applicationId: run.applicationId }),
		careerService.stories({ userId: run.userId, applicationId: run.applicationId }),
		reviewerAnswers(run.id, sha256),
	]);
	const { application, interview, limits } = context;
	const active = new Map(context.facts.map((fact) => [fact.id, fact]));
	const usableStories = new Map(context.stories.map((story) => [story.id, story]));
	const changed = changedSince(
		rows.filter((fact) => active.has(fact.id)),
		storyRows.filter((story) => usableStories.has(story.id)),
		new Date(setup.since),
	);

	const posting = setup.posting.text.slice(0, limits.buildPostingChars);
	const changeOf = new Map(changed.facts.map((change) => [change.factId, change]));
	// What changed goes first: the other facts get what is left of the budget.
	const changes = withinBudget(
		context.facts.flatMap((fact) => {
			const change = changeOf.get(fact.id);
			if (!change) return [];
			const { factId: _id, ...how } = change;
			return [{ ...promptFact(fact), ...how }];
		}),
		limits.buildFactChars,
		(fact) => fact.text,
		posting,
	);
	const facts = withinBudget(
		context.facts.filter((fact) => !changeOf.has(fact.id)).map(promptFact),
		limits.buildFactChars - JSON.stringify(changes.kept).length,
		(fact) => fact.text,
		posting,
	);
	const stories = withinBudget(
		changed.storyIds.flatMap((id) => {
			const story = usableStories.get(id);
			return story ? [promptStory(story)] : [];
		}),
		limits.buildStoryChars,
		storyText,
		posting,
	);
	const message = {
		language: setup.locale,
		posting: { title: application.role, company: application.company, text: posting },
		interview: {
			at: interview.at,
			timezone: interview.timezone,
			kind: interview.kind,
			audience: interview.audience,
			durationMinutes: interview.durationMinutes,
			participants: interview.participants,
			notes: interview.notes,
		},
		resume: { source: setup.resume.source, date: setup.resume.date, text: setup.resume.text },
		since: setup.since,
		reviews: answers.map(({ answer, ...review }) => ({
			...review,
			answer: `<<<REVIEW_START>>>\n${answer ?? ""}\n<<<REVIEW_END>>>`,
		})),
		changes: changes.kept,
		changesLeftOut: changes.leftOut,
		facts: facts.kept,
		factsLeftOut: facts.leftOut,
		newStories: stories.kept,
		targeting: {
			notes: application.targetingNotes?.slice(0, limits.actionTargetingNotesChars) ?? "",
			openQuestions: application.targetingQuestions
				.filter((question) => question.status === "open")
				.map(({ question, boundary }) => ({ question, boundary })),
		},
	};
	const sent = new Map([...changes.kept, ...facts.kept].map((fact) => [fact.id, fact.text]));

	let usage: RunUsage = {};
	let refused = "";
	for (let retry = 0; ; retry++) {
		const reply = await callWriter({
			userId: run.userId,
			system: interviewReviewSystemPrompt,
			content: [{ type: "text", text: JSON.stringify(refused ? { ...message, lastReplyRefused: refused } : message) }],
			signal,
			lineup: setup.lineup,
			kind: { action: "interview-review" },
		});
		if ("pause" in reply) return reply;
		usage = addUsage(usage, reply.usage);
		try {
			const checked = checkedBrief(callJson(briefReplySchema, reply.text), {
				sent,
				changes: changed.facts.map((change) => ({ ...change, text: active.get(change.factId)?.text ?? "" })),
				resume: setup.resume.text,
			});
			return {
				output: { ...checked, storyIds: changed.storyIds, operationId: reply.operationId } satisfies BriefOutput,
				model: reply.answeredModel,
				usage,
			};
		} catch (error) {
			const { rule, text } = unreadable(error, UNREADABLE_BRIEF);
			if (retry >= BRIEF_RERUNS) throw new StepFailed(`The review's reply couldn't be read twice. ${rule}`);
			refused = `${rule} ${text}`;
		}
	}
}
