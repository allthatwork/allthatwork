import type { StepContext, StepResult } from "../runs/procedure";
import type { FindOutput, FoundTitle, Role, SetupOutput, ShortlistOutput } from "./roles";
import type { AiLimits, CareerProfileData } from "@reactive-resume/schema/career";
import type { RoleAssessment } from "@reactive-resume/schema/role-search";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { ROLE_TRIES } from "@reactive-resume/schema/role-search";
import { rankByRelevance } from "@reactive-resume/utils/relevance";
import { readPostings, saveFoundRoles } from "../boards/service";
import { ProviderLimited, callJson } from "../build/model";
import { shownRoles } from "../career/jobs";
import { careerService } from "../career/service";
import { askModel, pauseAtLimit } from "./ask";
import { SHORTLIST_SYSTEM, shortlistReplySchema } from "./prompts";
import { leftOut, roleSearchInput, textHash, whileHeld } from "./roles";

const sentTitle = ({ id, title, company, place }: FoundTitle) => ({ id, title, company, place });

/**
 * The new titles in parts that each fit one request, with the ids the AI answers with. Past the limit of one search,
 * the ones closest to the target roles go and `over` counts the rest.
 */
export function titleBatches(
	found: Omit<FoundTitle, "id">[],
	targetRoles: string[],
	{ searchTitles, actionPostingChars }: Pick<AiLimits, "searchTitles" | "actionPostingChars">,
) {
	const looked =
		found.length > searchTitles
			? rankByRelevance(found, (title) => title.title, targetRoles.join("\n")).slice(0, searchTitles)
			: found;
	const batches: FoundTitle[][] = [];
	let room = 0;
	for (const [index, title] of looked.entries()) {
		const entry = { ...title, id: `t${index + 1}` };
		const size = JSON.stringify(sentTitle(entry)).length;
		const batch = batches.at(-1);
		if (batch && size <= room) batch.push(entry);
		else {
			batches.push([entry]);
			room = actionPostingChars;
		}
		room -= size;
	}
	return { batches, over: found.length - looked.length };
}

/** The titles picked out of `batch`, best first. An id that wasn't sent is ignored, and one named twice counts once. */
export function pickedTitles(batch: FoundTitle[], ids: string[]) {
	const sent = new Map(batch.map((title) => [title.id, title]));
	return [...new Set(ids)].flatMap((id) => sent.get(id) ?? []);
}

/**
 * A role is read and scored once, again when its text changes, and again after a failure, up to `ROLE_TRIES` searches.
 * One that a dealbreaker left out waits until it passes them. One without a text has nothing to score.
 */
function needsReading(role: Role, preferences: CareerProfileData) {
	const { assessment, description } = role;
	if (!assessment || assessment.textHash !== textHash(description)) return true;
	if (assessment.status === "scored" || assessment.tries >= ROLE_TRIES) return false;
	return !assessment.terms || (description.trim() !== "" && !leftOut(role, preferences));
}

/** The roles to read now: those waiting since earlier searches, then this one's picks, then what New roles shows. */
async function rolesToRead(userId: string, postings: number) {
	const { roles, pending, profile } = await shownRoles(userId);
	const isWaiting = (role: Role) => role.assessment?.status === "waiting";
	// `at` puts earlier searches first and keeps the order the AI gave.
	const waiting = pending
		.filter(isWaiting)
		.sort((a, b) => Date.parse(a.assessment?.at ?? "") - Date.parse(b.assessment?.at ?? ""));
	const others = [...roles, ...pending.filter((role) => !isWaiting(role))]
		.filter((role) => role.trackedApplicationId === null && needsReading(role, profile))
		.sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
	return {
		waiting: Math.max(0, waiting.length - postings),
		roles: [...waiting, ...others].slice(0, postings).map((role) => role.id),
	};
}

/** Saves the picked titles as roles that wait to be read. One the account has by now is left as it is. */
async function savePicked(context: StepContext, picked: FoundTitle[], at: (index: number) => string) {
	const { userId, id: runId } = context.run;
	const c = tables.company;
	const [companyIds, postingIds] = [new Set<string>(), new Set<string>()];
	for (const { from } of picked)
		if ("postingId" in from) {
			companyIds.add(from.companyId);
			postingIds.add(from.postingId);
		}
	const [postings, companies] = await Promise.all([
		readPostings(userId, [...postingIds]),
		db
			.select()
			.from(c)
			.where(and(eq(c.userId, userId), inArray(c.id, [...companyIds]))),
	]);
	const companyById = new Map(companies.map((company) => [company.id, company]));
	const waiting = (index: number, text: string): RoleAssessment => ({
		status: "waiting",
		terms: null,
		openChecked: false,
		foundBySearch: true,
		termsModel: null,
		runId,
		textHash: textHash(text),
		tries: 0,
		at: at(index),
	});
	const onBoards = picked.flatMap(({ from }, index) => {
		if (!("postingId" in from)) return [];
		const [posting, company] = [postings.get(from.postingId), companyById.get(from.companyId)];
		return posting && company ? [{ company, posting, assessment: waiting(index, posting.description) }] : [];
	});
	await whileHeld(context, async (tx) => {
		await saveFoundRoles(tx, userId, onBoards);
		for (const [index, { url, title, company: name, from }] of picked.entries()) {
			if ("postingId" in from) continue;
			await tx
				.insert(tables.careerOpportunity)
				.values({
					userId,
					url,
					role: title,
					company: name,
					snippet: from.snippet,
					// Its page hasn't been opened, so it was last checked never.
					discoverySource: { query: from.query, checkedAt: new Date(0).toISOString() },
					assessment: waiting(index, ""),
				})
				.onConflictDoNothing();
		}
	});
}

/** The links this search has already saved picks for, before its step started again. */
async function savedLinks({ run }: StepContext) {
	const o = tables.careerOpportunity;
	const rows = await db
		.select({ url: o.url })
		.from(o)
		.where(and(eq(o.userId, run.userId), sql`${o.assessment}->>'runId' = ${run.id}`));
	return new Set(rows.map((row) => row.url));
}

/**
 * Asks the AI which of the new titles are worth reading, from the titles, companies and places alone, and saves those as
 * waiting. Each part is saved as its answer arrives, so a step that starts again doesn't ask for it twice. Then it picks
 * the roles this search reads.
 */
export async function shortlist(context: StepContext): Promise<StepResult> {
	const { run, inputs } = context;
	const { targetRoles, locations } = inputs.setup as SetupOutput;
	const { batches, lookedAt } = inputs.find as FindOutput;
	const [limits, { priorities, maxOfficeDays, dealbreakers }, saved] = await Promise.all([
		careerService.aiLimits(run.userId),
		careerService.profile(run.userId),
		savedLinks(context),
	]);
	const spent: Parameters<typeof askModel>[3] = { usage: {}, model: null };
	let answered = 0;
	let missed = 0;
	let failure: unknown;
	for (const [part, batch] of batches.entries()) {
		if (batch.some((title) => saved.has(title.url))) {
			answered++;
			continue;
		}
		const text = JSON.stringify({
			targetRoles,
			places: locations,
			priorities,
			maxOfficeDays,
			maxTravelPercent: dealbreakers.maxTravelPercent,
			titles: batch.map(sentTitle),
		});
		let asked: Awaited<ReturnType<typeof askModel<string[]>>>;
		try {
			asked = await askModel(context, "fast", limits, spent, () => ({
				system: SHORTLIST_SYSTEM,
				text,
				read: (reply) => callJson(shortlistReplySchema, reply.text).ids,
			}));
		} catch (error) {
			if (!(error instanceof ProviderLimited)) throw error;
			const paused = await pauseAtLimit(context, "fast", error);
			if (paused) return paused;
			// The search ends with what it has, whatever an earlier part failed on.
			failure = null;
			missed += batches.slice(part).reduce((sum, left) => sum + left.length, 0);
			break;
		}
		if (!asked || "error" in asked) {
			failure = asked?.error;
			missed += batch.length;
			continue;
		}
		answered++;
		// The best of every part come first, then the second best, and the same again when the step starts over.
		const first = Date.parse(lookedAt);
		await savePicked(context, pickedTitles(batch, asked.result), (index) =>
			new Date(first + index * batches.length + part).toISOString(),
		);
	}
	if (failure && !answered) throw failure;
	const picked = (await savedLinks(context)).size;
	const { postings } = roleSearchInput.parse(run.input);
	const output: ShortlistOutput = { picked, missed, ...(await rolesToRead(run.userId, postings)) };
	return { output, ...spent };
}
