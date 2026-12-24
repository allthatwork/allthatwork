import type { StepContext, StepResult } from "../runs/procedure";
import type { WrittenBy } from "./model";
import type { setup } from "./setup";
import type { HeadlineReplaced, SummaryReplaced, Support, SupportCheck, SupportFact, SupportSentence } from "./support";
import type { ClaimGateInput, Refusal } from "@reactive-resume/resume/claim-gate";
import type { Draft } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { RunUsage } from "@reactive-resume/schema/runs";
import z from "zod";
import { runWriters } from "@reactive-resume/ai/build-models";
import { buildDraftSystemPrompt, buildSupportFixSystemPrompt } from "@reactive-resume/ai/prompts";
import { summaryText } from "@reactive-resume/resume/build-draft";
import { claimGate, fixedHeadline } from "@reactive-resume/resume/claim-gate";
import { htmlToMarkdown, sectionMarkdown } from "@reactive-resume/resume/markdown";
import { sortSectionItemsByPeriod } from "@reactive-resume/resume/section-sort";
import { buildDraftReplySchema, buildSupportFixReplySchema, DRAFT_TEXT_MAX } from "@reactive-resume/schema/build";
import { promptStory, take } from "@reactive-resume/utils/knowledge";
import { rankByRelevance, storyText } from "@reactive-resume/utils/relevance";
import { cutText } from "../ai/tolerant";
import { careerService } from "../career/service";
import { resumeService } from "../resume/service";
import { RUN_ERROR_CHARS } from "../runs/limits";
import { sameOutput, StepFailed } from "../runs/procedure";
import { baseTooLong, DRAFT_UNREADABLE, NO_FACTS, SHARED_ID, SUPPORT_REFUSED } from "./errors";
import { baseNamed, lengthOf, lengthText, smallestDraft, wordBudget } from "./length";
import { DRAFT_GATE_RERUNS, GATE_REASONS_SHOWN, UNREADABLE_REPLY_ERROR_CHARS } from "./limits";
import { addUsage, callJson, callWriter } from "./model";
import { bulletLists, freshId, sameWords, withUniqueBulletIds } from "./moves";
import { careerContext, factsBehind, supportCheck, withCheck } from "./support";
import { withFixes, writingPass } from "./writing";

/** Setup's output, as saved. */
export type SetupOutput = Extract<Awaited<ReturnType<typeof setup>>, { output: { copyId: string } }>["output"];
export type DraftOutput = Extract<Awaited<ReturnType<typeof draftFrom>>, { output: unknown }>["output"];

export const GATE_REFUSED_TWICE = "The claim gate refused the draft twice:";

/**
 * The items that fit the budget, measured as JSON characters. When they don't all fit, the ones most related to the
 * posting go first.
 */
export function withinBudget<T>(items: readonly T[], budget: number, text: (item: T) => string, posting: string) {
	const all = take(items, budget);
	if (all.length === items.length) return { kept: all, leftOut: 0 };
	const kept = take(rankByRelevance(items, text, posting), budget);
	return { kept, leftOut: items.length - kept.length };
}

const bullets = (html: string) => htmlToMarkdown(html);

/** The sections the draft writes: every other printed section goes to the writer as it prints. */
const DRAFTED = new Set(["summary", "experience", "projects", "skills"]);

/**
 * The base resume as the writer reads it: what the draft writes, with the ids and identity fields (structured dates
 * included) it keeps, and the other sections as the resume prints them, in their order on the page.
 */
const resumeView = (data: ResumeData) => ({
	headline: data.basics.headline,
	sectionOrder: data.metadata.layout.pages.flatMap((page) => [...page.main, ...(page.fullWidth ? [] : page.sidebar)]),
	summary: { title: data.summary.title, text: htmlToMarkdown(data.summary.content) },
	experience: {
		title: data.sections.experience.title,
		items: data.sections.experience.items.map((item) => ({
			id: item.id,
			hidden: item.hidden,
			name: item.company,
			position: item.position,
			location: item.location,
			period: item.period,
			dates: item.dates ?? null,
			url: item.website.url,
			bullets: bullets(item.description),
			roles: item.roles.map((role) => ({
				id: role.id,
				position: role.position,
				period: role.period,
				dates: role.dates ?? null,
				bullets: bullets(role.description),
			})),
		})),
	},
	projects: {
		title: data.sections.projects.title,
		items: data.sections.projects.items.map((item) => ({
			id: item.id,
			hidden: item.hidden,
			name: item.name,
			period: item.period,
			dates: item.dates ?? null,
			url: item.website.url,
			bullets: bullets(item.description),
		})),
	},
	skills: {
		title: data.sections.skills.title,
		items: data.sections.skills.items.map((item) => ({
			name: item.name,
			keywords: item.keywords,
			hidden: item.hidden,
		})),
	},
	otherSections: data.metadata.layout.pages
		.flatMap((page) => [...page.main, ...(page.fullWidth ? [] : page.sidebar)])
		.filter((id) => !DRAFTED.has(id))
		.map((id) => ({
			id,
			title:
				data.sections[id as keyof ResumeData["sections"]]?.title ??
				data.customSections.find((section) => section.id === id)?.title ??
				"",
			text: sectionMarkdown(data, id),
		}))
		.filter((section) => section.text),
});

/**
 * The first id two entries of the base share, with both entries' names, or null. The draft names experience items,
 * their roles and project items by id, so an id that names two of them would let one lend the other its dates.
 */
export function sharedId(base: ResumeData) {
	const entries = [
		...base.sections.experience.items.flatMap((item) => [
			{ id: item.id, name: item.company },
			...item.roles.map((role) => ({ id: role.id, name: `${role.position} at ${item.company}` })),
		]),
		...base.sections.projects.items.map((item) => ({ id: item.id, name: item.name })),
	];
	const seen = new Map<string, string>();
	for (const { id, name } of entries) {
		const first = seen.get(id);
		if (first !== undefined) return { id, names: [first, name] };
		seen.set(id, name);
	}
	return null;
}

const reason = (refusal: Refusal) => (refusal.text ? `${refusal.rule} ("${refusal.text}")` : refusal.rule);
const SEPARATOR = "; ";

/**
 * The run's failure: the first `GATE_REASONS_SHOWN` reasons, each cut to fit, then how many more, so the whole message
 * fits what the runner keeps of an error (`RUN_ERROR_CHARS`) and its end is never cut off. `lead` says which step.
 */
export function gateFailure(refusals: readonly Refusal[], lead = GATE_REFUSED_TWICE) {
	return listFailure(lead, refusals.map(reason));
}

/** A failure that lists its reasons: as many as fit what the runner keeps of an error, then how many more. */
export function listFailure(lead: string, reasons: readonly string[]) {
	const shown = reasons.slice(0, GATE_REASONS_SHOWN);
	const more = reasons.length - shown.length;
	const tail = more ? `${SEPARATOR}and ${more} more.` : "";
	const room = Math.floor((RUN_ERROR_CHARS - lead.length - tail.length) / Math.max(shown.length, 1) - SEPARATOR.length);
	const fit = (text: string) => (text.length <= room ? text : `${cutText(text, room - 1)}\u2026`);
	return `${lead} ${shown.map(fit).join(SEPARATOR)}${tail}`;
}

const UNREADABLE_DRAFT = "The reply must be one JSON object with targeting and draft, in the shape asked for.";

/** What the writer read wrong when its reply can't be read: counted as a refusal, so it uses up a try. */
export const unreadable = (error: unknown, rule = UNREADABLE_DRAFT): Refusal => ({
	rule,
	text: whyUnreadable(error).slice(0, UNREADABLE_REPLY_ERROR_CHARS),
});

/** One line per field the reply got wrong, so more of them fit in what the writer reads back. */
const whyUnreadable = (error: unknown) =>
	error instanceof z.ZodError
		? error.issues.map((issue) => `${issue.path.join(".") || "reply"}: ${issue.message}`).join("\n")
		: error instanceof Error
			? error.message
			: String(error);

/**
 * The draft with another headline than its own, which was refused for `why`: the one the rules fix, else the first the
 * claim gate passes of the base resume's, its job titles (the latest first) and none. One that reads as a text the
 * support check `refused` is passed over. Null when the gate refuses the draft whatever its headline is.
 */
function withOtherHeadline(draft: Draft, gate: ClaimGateInput, why: string, refused: readonly string[] = []) {
	const unsupported = new Set(refused.map(sameHeadline));
	const fixed = fixedHeadline(gate);
	const { basics, sections, metadata } = gate.base;
	const held = sections.experience.items.flatMap((item) => (item.roles.length ? item.roles : [item]));
	const titles = sortSectionItemsByPeriod(held, metadata.page.locale).items.map((job) => job.position.trim());
	const headlines: Pick<HeadlineReplaced, "now" | "from">[] = fixed
		? [{ now: fixed.headline, from: "rules" }]
		: [
				...[
					{ now: basics.headline.trim(), from: "base" as const },
					...titles.map((now) => ({ now, from: "title" as const })),
				].filter(({ now }) => now),
				{ now: "", from: "none" },
			];
	for (const { now, from } of headlines) {
		if (unsupported.has(sameHeadline(now))) continue;
		const result = { ...draft, headline: now };
		if (!claimGate(result, gate).length) return { draft: result, headline: { was: draft.headline, why, now, from } };
	}
	return null;
}
const sameHeadline = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
/** The rules a headline broke, as the reason it was replaced. */
const rulesBroken = (refusals: readonly Refusal[]) => refusals.map((refusal) => refusal.rule).join(" ");

type Rewrite = { id: string; text: string; factIds: string[] };

/**
 * The draft with every rewrite the claim gate lets through, and those rewrites. When it refuses them together, each is
 * taken on its own, and the refused ones are tried again while a pass keeps any: one can need another's words or facts.
 */
function withRewrites(
	draft: Draft,
	rewrites: readonly Rewrite[],
	put: (on: Draft, rewrite: Rewrite) => Draft,
	gate: ClaimGateInput,
) {
	const passes = (candidate: Draft) => !claimGate(candidate, gate).length;
	const whole = rewrites.reduce(put, draft);
	if (passes(whole)) return { draft: whole, kept: [...rewrites] };
	const kept: Rewrite[] = [];
	let result = draft;
	for (let left = [...rewrites]; ;) {
		const refused = left.filter((rewrite) => {
			const next = put(result, rewrite);
			if (!passes(next)) return true;
			result = next;
			kept.push(rewrite);
			return false;
		});
		if (refused.length === left.length) return { draft: result, kept };
		left = refused;
	}
}

type Flagged = SupportSentence & { why: string };

/**
 * The unsupported sentences as the connection that wrote the draft writes them again, in one call. Nothing usable gives
 * no rewrites; at its limit the build goes on without a bullet, and waits for a headline or a summary.
 */
async function rewritesOf(
	{ run, signal }: StepContext,
	input: { setup: SetupOutput; flagged: Flagged[]; facts: SupportFact[]; gate: ClaimGateInput; writtenBy: WrittenBy },
) {
	const { flagged, gate, writtenBy } = input;
	const none = { rewrites: [] as Rewrite[], operationIds: [] as string[], usage: {} as RunUsage };
	const message = {
		sentences: flagged.map((sentence) => ({ ...sentence, max: DRAFT_TEXT_MAX[sentence.kind] })),
		facts: factsBehind(flagged, input.facts),
		...careerContext(input.setup),
		rules: { rejectedClaims: gate.rules.rejectedClaims, approvedWordings: gate.rules.approvedWordings },
	};
	let reply: Awaited<ReturnType<typeof callWriter>>;
	try {
		reply = await callWriter({
			userId: run.userId,
			system: buildSupportFixSystemPrompt,
			content: [{ type: "text", text: JSON.stringify(message) }],
			signal,
			// No fallback: a second model would be a second writer of the draft.
			lineup: { writer: writtenBy.connection, fallbacks: [] },
		});
	} catch (error) {
		if (signal.aborted) throw error;
		return none;
	}
	signal.throwIfAborted();
	if ("pause" in reply) return flagged.some((sentence) => sentence.kind !== "bullet") ? reply : none;
	const asked = { ...none, operationIds: [reply.operationId], usage: reply.usage };
	// A connection that routes to several models can answer with another one: a second writer again.
	if (reply.answeredModel !== writtenBy.model) return asked;
	try {
		const sent = new Map(callJson(buildSupportFixReplySchema, reply.text).sentences.map((row) => [row.id, row]));
		const rewrites = flagged.flatMap(({ id, kind }) => {
			const row = sent.get(id);
			// The gate passes an empty headline, which only the build may leave.
			return row?.text && row.text.length <= DRAFT_TEXT_MAX[kind] ? [row] : [];
		});
		return { ...asked, rewrites };
	} catch {
		return asked;
	}
}

/**
 * The draft with another summary than the one the check refused last (`refused`). When that was a rewrite
 * (`rewritten`), the connection that wrote the draft writes it once more and it is read once more. Still refused, or
 * with no reading or no rewrite to go by, it is the base resume's own, which is the person's text: it isn't read, and
 * may state a number of its own. The run fails only when the base has none, or the claim gate refuses that one too. It
 * never pauses the step.
 */
async function withOtherSummary(
	context: StepContext,
	{
		draft,
		refused,
		rewritten,
		read,
		...input
	}: {
		setup: SetupOutput;
		draft: Draft;
		refused: Flagged;
		rewritten: boolean;
		facts: SupportFact[];
		gate: ClaimGateInput;
		writtenBy: WrittenBy;
		read: (sentences: SupportSentence[]) => Promise<SupportCheck>;
	},
) {
	const { gate, setup } = input;
	const put = (summary: string) => {
		const next = { ...draft, summary };
		// A headline that lost its fact with a bullet is replaced after this, so it doesn't count against the summary.
		return claimGate(fixedHeadline(gate) ? next : { ...next, headline: "" }, gate).length ? null : next;
	};
	const fix = rewritten ? await rewritesOf(context, { ...input, flagged: [refused] }) : null;
	const { rewrites, operationIds, usage } =
		fix && !("pause" in fix) ? fix : { rewrites: [], operationIds: [], usage: {} };
	const text = rewrites[0]?.text ?? "";
	const again = text ? put(text) : null;
	const check = again && (await read([{ id: refused.id, kind: "summary", text, factIds: [] }]));
	const asked = { check, operationIds, usage: addUsage(usage, check?.usage ?? {}) };
	const why = check?.unsupported.get(refused.id);
	if (check && !check.error && why === undefined) return { ...asked, draft: again, replaced: undefined };
	const replaced = why === undefined ? { was: refused.text, why: refused.why } : { was: text, why };
	const own = put(summaryText(setup.base));
	if (own) return { ...asked, draft: own, replaced };
	throw new StepFailed(
		listFailure(SUPPORT_REFUSED, [`The facts don't support the summary: ${replaced.why} ("${replaced.was}")`]),
	);
}

/**
 * The draft with only what its facts support, as far as a check could tell: the headline (unless the rules fix it or the
 * build already replaced it), the summary and every bullet are read against the facts the writer was sent. The
 * unsupported ones go back once to the connection that wrote the draft, and the rewrites the claim gate passes are read
 * again. A bullet still unsupported comes off, with a project it leaves empty; a headline still unsupported is replaced
 * (`withOtherHeadline`); a summary still unsupported is written once more or replaced (`withOtherSummary`), and fails the
 * run only when the base resume's can't be used either. That one also replaces a summary that lost the fact behind its
 * number with a bullet.
 */
async function supportedDraft(
	context: StepContext,
	{
		setup: setupOutput,
		draft,
		replaced,
		facts,
		gate,
		writtenBy,
	}: {
		setup: SetupOutput;
		draft: Draft;
		/** The headline the build put in the draft, when the gate refused the writer's. */
		replaced: HeadlineReplaced | undefined;
		facts: SupportFact[];
		gate: ClaimGateInput;
		writtenBy: WrittenBy;
	},
) {
	const { run, signal } = context;
	const used = new Set(bulletLists(draft).flatMap((list) => list.bullets.map((bullet) => bullet.id)));
	const headlineId = freshId("headline", used);
	const summaryId = freshId("summary", used);
	const sentencesOf = (on: Draft): SupportSentence[] => [
		...(replaced || fixedHeadline(gate)
			? []
			: [{ id: headlineId, kind: "headline" as const, text: on.headline, factIds: [] }]),
		{ id: summaryId, kind: "summary", text: on.summary, factIds: [] },
		...bulletLists(on)
			.flatMap((list) => list.bullets)
			.map(({ id, text, factIds }) => ({ id, kind: "bullet" as const, text, factIds })),
	];
	const put = (on: Draft, { id, text, factIds }: Rewrite) => {
		const next = structuredClone(on);
		if (id === headlineId) next.headline = text;
		else if (id === summaryId) next.summary = text;
		else
			for (const list of bulletLists(next))
				for (const bullet of list.bullets) if (bullet.id === id) Object.assign(bullet, { text, factIds });
		return next;
	};
	const read = (sentences: SupportSentence[]) =>
		supportCheck({ sentences, facts, setup: setupOutput, writtenBy, run, signal });

	const all = sentencesOf(draft);
	const first = await read(all);
	const support = { ...withCheck(all.length, first), ...(replaced ? { headline: replaced } : {}) };
	const flagged = all.flatMap((sentence): Flagged[] => {
		const why = first.unsupported.get(sentence.id);
		return why === undefined ? [] : [{ ...sentence, why }];
	});
	if (!flagged.length) return { draft, support, offPage: [], operationIds: [], usage: first.usage };

	const fix = await rewritesOf(context, { setup: setupOutput, flagged, facts, gate, writtenBy });
	if ("pause" in fix) return fix;
	const failing = new Map(flagged.map((sentence) => [sentence.id, sentence]));
	const placed = withRewrites(draft, fix.rewrites, put, gate);
	const keptIds = new Set(placed.kept.map((rewrite) => rewrite.id));
	const again = sentencesOf(placed.draft).filter((sentence) => keptIds.has(sentence.id));
	const second = await read(again);
	let rewritten: Support["rewritten"] = [];
	for (const sentence of again) {
		const before = failing.get(sentence.id);
		if (!before) continue;
		const why = second.unsupported.get(sentence.id);
		const same = before.text === sentence.text && sameOutput([...before.factIds].sort(), [...sentence.factIds].sort());
		if (why !== undefined) failing.set(sentence.id, { ...before, text: sentence.text, why });
		// Sent back as it was: with no second reading the first one stands, and with one it is supported as it reads.
		else if (!second.error || !same) {
			failing.delete(sentence.id);
			if (!same) rewritten.push({ was: before.text, text: sentence.text, why: before.why });
		}
	}

	let result = structuredClone(placed.draft);
	const emptied = new Set<string>();
	for (const list of bulletLists(result)) {
		const kept = list.bullets.filter((bullet) => !failing.has(bullet.id));
		if (list.kind === "project" && list.bullets.length && !kept.length) emptied.add(list.itemId);
		list.bullets.splice(0, list.bullets.length, ...kept);
	}
	const nameOf = (id: string) => setupOutput.base.sections.projects.items.find((item) => item.id === id)?.name;
	const offPage = result.projects.flatMap((item) => (emptied.has(item.id) ? [item.name ?? nameOf(item.id) ?? ""] : []));
	result.projects = result.projects.filter((item) => !emptied.has(item.id));

	let saved = withCheck(0, second, support);
	const operationIds = [...fix.operationIds];
	let usage = addUsage(addUsage(first.usage, fix.usage), second.usage);
	let summary: SummaryReplaced | undefined;
	const refused = failing.get(summaryId);
	if (refused) {
		const other = await withOtherSummary(context, {
			setup: setupOutput,
			draft: result,
			refused,
			rewritten: second.unsupported.has(summaryId),
			facts,
			gate,
			writtenBy,
			read,
		});
		summary = other.replaced;
		result = other.draft;
		if (other.check) saved = withCheck(0, other.check, saved);
		operationIds.push(...other.operationIds);
		usage = addUsage(usage, other.usage);
		const why = first.unsupported.get(summaryId) ?? refused.why;
		if (!summary && result.summary !== draft.summary) rewritten.push({ was: draft.summary, text: result.summary, why });
	}
	let headline: HeadlineReplaced | undefined;
	if (failing.size) {
		// Without a bullet, a headline can also have lost the fact behind its number.
		const refusals = claimGate(result, gate);
		const unsupported = failing.get(headlineId);
		if (unsupported || refusals.length) {
			const read = unsupported ? [draft.headline, unsupported.text] : [];
			const usable = (on: Draft, broken: readonly Refusal[]) =>
				unsupported || broken.length
					? withOtherHeadline(on, gate, unsupported?.why ?? rulesBroken(broken), read)
					: { draft: on, headline: undefined };
			let other = usable(result, refusals);
			if (!other) {
				// Whatever the headline is, the gate refuses it: a bullet can also have held the fact behind a number in the
				// summary, and the base resume's own needs none.
				const own = { ...result, summary: summaryText(setupOutput.base) };
				other = usable(own, claimGate(own, gate));
				if (!other) throw new StepFailed(gateFailure(refusals));
				const was = result.summary;
				summary = { was, why: rulesBroken(refusals.filter((refusal) => refusal.text === was)) };
				rewritten = rewritten.filter((entry) => entry.text !== was);
			}
			result = other.draft;
			// Replaced once already: the note names the draft's own headline and what was wrong with it.
			if (other.headline)
				headline = replaced ? { ...other.headline, was: replaced.was, why: replaced.why } : other.headline;
		}
	}
	// A rewrite the second check couldn't read is saved unread.
	const unchecked = second.error ? rewritten.length : 0;
	return {
		draft: result,
		support: {
			...saved,
			checked: support.checked - unchecked,
			unchecked,
			rewritten,
			leftOff: [...failing.values()].flatMap(({ kind, text, why }) => (kind === "bullet" ? [{ text, why }] : [])),
			...(headline ? { headline } : {}),
			...(summary ? { summary } : {}),
		},
		/** The projects taken off with their last bullet, by name. */
		offPage,
		operationIds,
		usage,
	};
}

/**
 * Fails the step when even the smallest draft of this base prints more pages than the length, else says how many words
 * the draft may hold (`wordBudget`). Null when it can't tell.
 */
async function checkBaseLength({ run, signal }: StepContext, setup: SetupOutput) {
	// Without its copy the draft goes on, and the fit step says what happened to it.
	const copy = await resumeService.getById({ id: setup.copyId, userId: run.userId, liveOnly: true }).catch(() => null);
	if (!copy) return null;
	const { metadata } = copy.data;
	const [length, whole] = await Promise.all([
		lengthOf({ signal }, setup, smallestDraft(setup), metadata),
		lengthOf({ signal }, setup, null, metadata),
	]);
	if (!length) return null;
	if (length.pageCount <= setup.pageTarget) return whole && wordBudget({ ...setup.base, metadata }, whole, length);
	const message = baseTooLong({
		pages: length.pageCount,
		target: setup.pageTarget,
		from: setup.lengthFrom,
		layoutPages: metadata.layout.pages.length,
	});
	throw new StepFailed(listFailure(message, [...baseNamed(setup), lengthText(length)]));
}

async function draftFrom(context: StepContext, setupOutput: SetupOutput) {
	const { run, signal } = context;
	if (!setupOutput.facts.length) throw new StepFailed(NO_FACTS);
	const limits = await careerService.aiLimits(run.userId);
	// The base as setup read it: never read again, so an edit to it during the build can't split the draft and the copy.
	const { base } = setupOutput;
	const shared = sharedId(base);
	if (shared)
		throw new StepFailed(
			`${SHARED_ID} the id "${shared.id}": ${shared.names.map((name) => `"${name}"`).join(" and ")}, so the build can't tell them apart. Re-create one of them in the resume, or choose another base resume, then choose Start over.`,
		);
	const budget = await checkBaseLength(context, setupOutput);
	const posting = setupOutput.posting.text.slice(0, limits.buildPostingChars);
	const facts = withinBudget(
		setupOutput.facts.map(({ id, text, category, group }) => ({ id, text, category, ...(group ? { group } : {}) })),
		limits.buildFactChars,
		(fact) => fact.text,
		posting,
	);
	const stories = withinBudget(setupOutput.stories.map(promptStory), limits.buildStoryChars, storyText, posting);
	const { resumeRules: rules, preferences } = setupOutput;
	const message = {
		posting: { title: setupOutput.role, company: setupOutput.company, text: posting },
		facts: facts.kept,
		factsLeftOut: facts.leftOut,
		stories: stories.kept,
		preferences,
		resume: resumeView(base),
		rules: {
			notes: rules.notes,
			headlines: rules.headlines,
			wordCaps: rules.wordCaps,
			earliestRole: rules.earliestRole,
			rejectedClaims: rules.rejectedClaims,
			approvedWordings: rules.approvedWordings,
		},
		card: setupOutput.card,
		pageTarget: setupOutput.pageTarget,
		...(budget === null ? {} : { wordBudget: budget }),
	};
	const lane = (name: string | null) =>
		preferences.lanes.find((entry) => entry.toLowerCase() === name?.trim().toLowerCase()) ?? null;

	let usage: RunUsage = {};
	const operationIds: string[] = [];
	let refusals: Refusal[] = [];
	for (let reruns = 0; ; reruns++) {
		const reply = await callWriter({
			userId: run.userId,
			system: buildDraftSystemPrompt,
			content: [{ type: "text", text: JSON.stringify(reruns ? { ...message, refusal: refusals } : message) }],
			signal,
			lineup: runWriters(setupOutput.lineup, run.modelOverrides),
		});
		if ("pause" in reply) return reply;
		usage = addUsage(usage, reply.usage);
		operationIds.push(reply.operationId);
		let parsed: ReturnType<typeof callJson<typeof buildDraftReplySchema>> | null = null;
		try {
			parsed = callJson(buildDraftReplySchema, reply.text);
		} catch (error) {
			refusals = [unreadable(error)];
		}
		if (parsed) {
			const targeting = {
				...parsed.targeting,
				primaryLane: lane(parsed.targeting.primaryLane),
				secondaryLane: lane(parsed.targeting.secondaryLane),
			};
			const gate = { base, facts: facts.kept, rules, title: setupOutput.role, lane: targeting.primaryLane };
			// The ids the fit steps would give anyway, so each bullet the writing pass reads has its own.
			let passed = withUniqueBulletIds(parsed.draft);
			let replaced: HeadlineReplaced | undefined;
			refusals = claimGate(passed, gate);
			if (!passed.headline.trim()) refusals.unshift({ rule: "The headline can't be empty.", text: "" });
			// The last ask, and only the headline is refused: the build goes on with another one.
			const other =
				refusals.length && reruns >= DRAFT_GATE_RERUNS && withOtherHeadline(passed, gate, rulesBroken(refusals));
			if (other) {
				({ draft: passed, headline: replaced } = other);
				refusals = [];
			}
			if (!refusals.length) {
				const written = bulletLists(passed).flatMap((list) => list.bullets);
				const summaryId = freshId("summary", new Set(written.map((bullet) => bullet.id)));
				const texts = [
					{ id: summaryId, text: passed.summary, max: DRAFT_TEXT_MAX.summary },
					...written.map(({ id, text }) => ({ id, text, max: DRAFT_TEXT_MAX.bullet })),
				];
				const pass = await writingPass({
					texts,
					posting: setupOutput.posting.text,
					rules,
					writtenBy: reply.writtenBy,
					userId: run.userId,
					signal,
				});
				const fixed = withFixes(pass, texts, passed, (textOf) => {
					const result = structuredClone(passed);
					result.summary = textOf(summaryId, result.summary);
					for (const list of bulletLists(result))
						for (const bullet of list.bullets) bullet.text = textOf(bullet.id, bullet.text);
					return { result, refusals: claimGate(result, gate) };
				});
				const supported = await supportedDraft(context, {
					setup: setupOutput,
					draft: fixed.result,
					replaced,
					facts: facts.kept,
					gate,
					writtenBy: reply.writtenBy,
				});
				if ("pause" in supported) return supported;
				// The writer's list says these are on the page.
				const projects = targeting.projects.map((project) =>
					supported.offPage.some((name) => sameWords(name.toLowerCase(), project.name.toLowerCase()))
						? { ...project, onPage: false, why: "Its facts don't support its bullets." }
						: project,
				);
				return {
					output: {
						targeting: { ...targeting, projects },
						draft: supported.draft,
						...(fixed.writing ? { writing: fixed.writing } : {}),
						support: supported.support,
						writtenBy: reply.writtenBy,
						gateReruns: reruns,
						leftOut: { facts: facts.leftOut, stories: stories.leftOut },
						classification: targeting.classification,
						lanes: { primary: targeting.primaryLane, secondary: targeting.secondaryLane },
						// The AI requests behind the draft: the copy records them as its sources once a fit step writes it.
						operationIds: [...operationIds, ...fixed.operationIds, ...supported.operationIds],
					},
					model: reply.writtenBy.model,
					usage: addUsage(addUsage(usage, fixed.usage), supported.usage),
				};
			}
		}
		if (reruns >= DRAFT_GATE_RERUNS)
			throw new StepFailed(parsed ? gateFailure(refusals) : `${DRAFT_UNREADABLE} ${UNREADABLE_DRAFT}`);
	}
}

/**
 * The draft step: the writer's targeting note and resume draft from the facts, checked by the claim gate. No writer is
 * asked when there are no facts, or when the base can't reach its length whatever the draft leaves out. A refused or
 * unreadable reply gets one more ask with the reasons (`DRAFT_GATE_RERUNS`); a second refusal fails the run, unless it is
 * of the headline alone, which the build then replaces. A draft the gate passes goes through the AI-writing pass, then the support check.
 */
export const draft = (context: StepContext): Promise<StepResult> =>
	draftFrom(context, context.inputs.setup as SetupOutput);
