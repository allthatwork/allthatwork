import type { StepContext, StepResult } from "../runs/procedure";
import type { RoleStep } from "./ask";
import type { Job } from "./jobs";
import type { ScoreReply } from "./prompts";
import type { ReadOutput, Role, ScoreOutput } from "./roles";
import { eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { dayKey } from "@reactive-resume/schema/applications/recorded-day";
import { preferencesForAi } from "@reactive-resume/schema/career";
import { promptFact, promptStory, take } from "@reactive-resume/utils/knowledge";
import { defaultLocale } from "@reactive-resume/utils/locale";
import { rankByRelevance, storyText } from "@reactive-resume/utils/relevance";
import { cutText } from "../ai/tolerant";
import { callJson } from "../build/model";
import { careerService, hasFitEvidence } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { askRoles } from "./ask";
import { NO_KNOWLEDGE } from "./errors";
import { resumeJobs } from "./jobs";
import { SCORE_GAPS_MAX, SCORE_STRENGTHS_MAX } from "./limits";
import { SCORE_SYSTEM, scoreReplySchema } from "./prompts";
import { knownTerms, leftOut, pickedRoles } from "./roles";

/** The reply held to the facts that were sent: a strength that names none of them is dropped. */
export function checkedScore(reply: ScoreReply, sent: ReadonlySet<string>) {
	return {
		score: reply.score,
		note: reply.note,
		strengths: reply.strengths
			.map(({ text, factIds }) => ({ text, factIds: [...new Set(factIds)].filter((id) => sent.has(id)) }))
			.filter(({ text, factIds }) => text && factIds.length)
			.slice(0, SCORE_STRENGTHS_MAX),
		gaps: reply.gaps.filter(Boolean).slice(0, SCORE_GAPS_MAX),
	};
}

type Knowledge = Pick<Awaited<ReturnType<typeof careerService.context>>, "profile" | "limits" | "facts" | "stories">;

/**
 * What the AI is sent about a role: the posting, its terms, the user's preferences and jobs, and the facts and stories
 * closest to it, within the limits of the application actions. Null for a role a dealbreaker leaves out, so there is no
 * request that holds a fact for one.
 */
export function scoreMessage(
	role: Role,
	{ profile, limits, facts, stories }: Knowledge,
	{ language, jobs, at }: { language: string; jobs: Job[]; at: Date },
) {
	const known = knownTerms(role);
	if (!known || leftOut(role, profile)) return null;
	const posting = cutText(role.description, limits.actionPostingChars);
	const query = `${role.role}\n${posting}`;
	const promptFacts = take(rankByRelevance(facts, (fact) => fact.text, query).map(promptFact), limits.actionFactChars);
	const sent = new Set(promptFacts.map((fact) => fact.id));
	// As in Fit, a story goes only with every fact behind it.
	const told = stories.filter((story) => story.data.factIds.every((id) => sent.has(id)));
	const message = {
		language,
		today: dayKey(at, profile.timezone),
		posting: { title: role.role, company: role.company, text: posting },
		// The values alone: their quotes are in the posting.
		terms: Object.fromEntries(Object.entries(known.terms).map(([name, term]) => [name, term?.value ?? null])),
		// Of the dealbreakers only the travel limit goes: the AI can't tell that travel is fine without it.
		preferences: { ...preferencesForAi(profile), maxTravelPercent: profile.dealbreakers.maxTravelPercent },
		jobs,
		facts: promptFacts,
		stories: take(
			rankByRelevance(told, (story) => storyText(story.data), query).map(promptStory),
			limits.actionStoryChars,
		),
	};
	return { text: JSON.stringify(message), sent };
}

/** Scores each role that passes the dealbreakers against the shared Knowledge. The others keep their terms. */
export async function score(context: StepContext): Promise<StepResult> {
	const { run } = context;
	const { userId } = run;
	const [preferences, [owner], jobs, roles] = await Promise.all([
		careerService.profile(userId),
		db.select({ locale: tables.user.locale }).from(tables.user).where(eq(tables.user.id, userId)),
		resumeJobs(userId),
		pickedRoles(
			userId,
			(context.inputs.read as ReadOutput).roles.map((role) => role.id),
		),
	]);
	const ids: string[] = [];
	let out = 0;
	for (const role of roles) {
		const known = knownTerms(role);
		if (!known || !role.description.trim()) continue;
		if (known.runId === run.id && known.status !== "terms") ids.push(role.id);
		// Scored by an earlier search on this same text.
		else if (known.status === "scored") continue;
		else if (leftOut(role, preferences)) out++;
		else ids.push(role.id);
	}

	const request: RoleStep["request"] = async (role) => {
		// Its text changed since its terms were read: the next search reads and scores it.
		const { assessment } = role;
		if (!assessment || !knownTerms(role)) return null;
		// Read for every call: the dealbreakers and Knowledge are the ones of this moment, not of the search's start.
		const knowledge = await careerService.context({ userId });
		const message = scoreMessage(role, knowledge, {
			language: owner?.locale ?? defaultLocale,
			jobs,
			at: new Date(),
		});
		if (!message) {
			out++;
			return null;
		}
		if (!hasFitEvidence(knowledge)) throw new StepFailed(NO_KNOWLEDGE);
		const { text, sent } = message;
		return {
			system: SCORE_SYSTEM,
			text,
			read: (reply) => ({
				...assessment,
				status: "scored",
				...checkedScore(callJson(scoreReplySchema, reply.text), sent),
				scoreModel: reply.answeredModel,
				scoredAt: new Date().toISOString(),
			}),
		};
	};
	const asked = await askRoles(context, {
		ids,
		task: "capable",
		done: "scored",
		request,
		failed: ({ assessment }) => {
			if (!assessment) throw new Error("A role without terms was scored.");
			return { ...assessment, status: "failed" };
		},
	});
	if ("pause" in asked) return asked;
	const { counts, ...rest } = asked;
	const output: ScoreOutput = { scored: counts.done, leftOut: out, failed: counts.failed, left: counts.left };
	return { output, ...rest };
}
