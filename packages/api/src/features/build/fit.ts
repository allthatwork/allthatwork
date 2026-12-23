import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { EditorOutput } from "./editor";
import type { WrittenBy } from "./model";
import type { Support } from "./support";
import type { Writing } from "./writing";
import type { ResumeMeasure } from "@reactive-resume/pdf/measure";
import type { Refusal, TitleLine } from "@reactive-resume/resume/claim-gate";
import type { Draft, DraftBullet, FitMove } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { ORPCError } from "@orpc/client";
import { runWriters } from "@reactive-resume/ai/build-models";
import { buildFitSystemPrompt } from "@reactive-resume/ai/prompts";
import { env } from "@reactive-resume/env/server";
import { findSection } from "@reactive-resume/pdf/section-title";
import { claimGate, requiredTitleLines } from "@reactive-resume/resume/claim-gate";
import { buildFitReplySchema } from "@reactive-resume/schema/build";
import { escapeRegex } from "@reactive-resume/utils/string";
import { careerService } from "../career/service";
import { measureRenderedResume } from "../resume/measure";
import { resumeService } from "../resume/service";
import { sameOutput, StepFailed } from "../runs/procedure";
import { lockCopy } from "./copy-link";
import { listFailure, unreadable, withinBudget } from "./draft";
import { LAYOUT_FAILS, nothingToRemove, percent, stillTooLong, stillTooShort } from "./errors";
import { baseNamed, lengthOf, lengthText, shortestBullets } from "./length";
import { FIT_MOVES_MAX, FIT_TRIES, NO_MOVES_SETTLE } from "./limits";
import { addUsage, callJson, callWriter } from "./model";
import { addedBullets, applyMoves, citedFacts, draftView, withUniqueBulletIds } from "./moves";
import { COPY_GONE } from "./procedure";
import { fittedData } from "./reviewed-data";
import { supportCheck, withCheck } from "./support";
import { savedWriting, scoreOnly } from "./writing";

/** A fit step's saved output. */
export type FitOutput = {
	/** Only triage stages its fitted document until a review round counts. */
	candidate?: ResumeData;
	/** Writers whose changes reached this draft, in addition to the original writer. */
	contributors?: WrittenBy[];
	/** The fitted draft. */
	draft: Draft;
	/** The facts its printed bullets cite: a section left off the pages has none. Runs from before it lack it. */
	printedFacts?: string[];
	measure: ResumeMeasure;
	/** What the page checks found in the base resume's own text, which no build changes: named in the note. */
	baseText?: string[];
	/** Shorter than its length, and settled: no fact left fits an entry on the page. `measure.pass` stays false. */
	lengthAccepted?: true;
	/** The sha256 of the PDF measured. */
	sha256: string;
	/** Each page's text as the measure read it. */
	pageText: string[];
	/** The moves this step made, in order. */
	moves: FitMove[];
	/** How many times the writer was asked for moves. */
	tries: number;
	/** The editor's page problems this step made a try for. */
	editorProblems: string[];
	/** The AI requests behind the fitted draft, from the draft on. */
	operationIds: string[];
	writtenBy: WrittenBy[];
	/** The copy's own metadata as written and measured: its template, design, page settings, ignores and hidden terms. */
	metadata: ResumeData["metadata"];
	/** How the bullets this step added read, when `fit_editor` or `fit_triage` added some. */
	writing?: Writing;
	/** The support check of the bullets this step's tries added. */
	support?: Support;
};

/** A title line missing from the page is no move's to fix (a stylesheet hides it, or the company is blank). */
export const TITLE_LINES_MISSING =
	"The pages leave out a title line the resume must show, which no bullet move can fix:";
export const COPY_LOCKED = "This build's resume copy is locked. Unlock it, then retry the build.";

const UNREADABLE_MOVES =
	'The reply must be one JSON object, { "moves": [...] }, each move removing or adding one whole bullet.';

const EDITOR_PAGE_CHECK_FAILED = "The editor's page check failed without naming the problem.";

/** What may sit inside a title on the page: a line break, a space or a hyphen the renderer broke a line at. */
const TITLE_GAP = "[\\s\\u00ad\\u2010\\u2011-]*";

/**
 * A title as the page must show it: its letters in order, in any case, as whole words (never inside another word,
 * "Cook" in "cooker"), with line breaks, spaces and hyphens allowed between them. Null for a blank title.
 */
function titlePattern(title: string) {
	const letters = [
		...title
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[\s\u00ad\u2010\u2011-]+/gu, ""),
	];
	if (!letters.length) return null;
	const body = letters.map((letter) => escapeRegex(letter)).join(TITLE_GAP);
	return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "u");
}

/**
 * The title lines the page text doesn't hold. A blank one is never found.
 * shortcut: a hidden title that the headline, the summary or a bullet happens to repeat still counts as found; checking
 * where the entry's header lands in the render's page map would catch it.
 */
export function missingTitleLines(lines: readonly TitleLine[], pageText: readonly string[]) {
	const page = pageText.join("\n").normalize("NFKC").toLowerCase();
	return lines.filter((line) => !titlePattern(line.text)?.test(page));
}

/** An item's name for a message: its company or project name, else its id. */
function itemName(data: ResumeData, sectionId: string, itemId: string) {
	const section = findSection(data, sectionId);
	const items: { id: string; company?: string; name?: string }[] = section && "items" in section ? section.items : [];
	const item = items.find((entry) => entry.id === itemId);
	return item?.company || item?.name || itemId;
}

/** A section's title for a message, else its id. */
const sectionName = (data: ResumeData, sectionId: string) => findSection(data, sectionId)?.title.trim() || sectionId;
const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The measure without what only the base resume's own text fails, and that text, named. The claim gate refuses an em
 * dash and markup in everything a build writes, so a printed em dash or bold bullet comes from the base (a school's
 * name, an award): no move can take it off, and it is the person's to change. A headline's em dash is their rules'.
 */
function apartFromBase({ checks }: ResumeMeasure, data: ResumeData) {
	const headline = squash(data.basics.headline);
	const lines = checks.emDash.lines
		.map(({ page, text }) => ({ page, text: squash(text) }))
		.filter(({ text }) => !headline.includes(text));
	// The PDF's text can hold a drawn line and what stands beside it: the drawn line alone names it.
	const dashes = lines.filter(
		(line) => !lines.some((other) => other !== line && other.page === line.page && line.text.includes(other.text)),
	);
	const own: ResumeMeasure["checks"] = {
		...checks,
		boldBullets: { pass: true, items: [] },
		emDash: { ...checks.emDash, pass: checks.emDash.unreadPages.length === 0, lines: [] },
	};
	return {
		measure: { pass: Object.values(own).every((check) => check.pass), checks: own } satisfies ResumeMeasure,
		baseText: [
			...dashes.map((line) => `an em dash on page ${line.page} ("${line.text}")`),
			...checks.boldBullets.items.map(
				(item) => `a bold bullet under "${sectionName(data, item.sectionId)}" ("${squash(item.text)}")`,
			),
		],
	};
}

type Checked = { measure: ResumeMeasure; missing: TitleLine[]; data: ResumeData };

/** Each failing check, named, with what fails: what the writer fixes, and what a failed step's error lists. */
export function failingChecks({ measure, missing, data }: Checked): string[] {
	const { length, pageBreaks, contact, links, emDash } = measure.checks;
	const failing: string[] = [];
	if (!length.pass) failing.push(lengthText(length));
	if (!pageBreaks.pass)
		failing.push(
			`page breaks (${[
				...pageBreaks.entries.map(
					(entry) =>
						`"${itemName(data, entry.sectionId, entry.itemId)}" starts on page ${entry.headerPage} and goes on on page ${entry.bodyPage}`,
				),
				...pageBreaks.roles.map(
					(role) =>
						`a role of "${itemName(data, role.sectionId, role.itemId)}" has its title on page ${role.headerPage} and its first bullet on page ${role.bulletPage}`,
				),
				...pageBreaks.headings.map(
					(heading) =>
						`the "${sectionName(data, heading.sectionId)}" heading is alone at the foot of page ${heading.page}`,
				),
			].join("; ")})`,
		);
	if (!contact.pass)
		failing.push(
			`contact line (${[
				...contact.fields.filter((field) => !field.found).map((field) => `${field.field} not on page 1`),
				...contact.unreadPages.map((page) => `page ${page} unread`),
			].join(", ")})`,
		);
	if (!links.pass)
		failing.push(
			`links (${[...links.missing.map((link) => `${link.url} not a link`), ...links.unreadPages.map((page) => `page ${page} unread`)].join(", ")})`,
		);
	if (!emDash.pass) failing.push(`em dashes (${emDash.unreadPages.map((page) => `page ${page} unread`).join(", ")})`);
	if (missing.length)
		failing.push(
			`title lines (not in the page text: ${missing.map((line) => (line.text.trim() ? `"${line.text}"` : `a blank title of "${line.itemId}"`)).join(", ")})`,
		);
	return failing;
}

/**
 * Replaces the copy's content (basics, summary and sections) whole with the draft written on the base, keeping the
 * copy's own metadata, and records the build's AI requests as its sources beside the ones it already had. On a first
 * build the metadata is the base's anyway; on a rebuild what the user changed about the copy's look stays. Returns the
 * data written.
 */
async function writeCopy(
	{ run, lockRun, signal }: StepContext,
	setup: SetupOutput,
	draft: Draft,
	operationIds: readonly string[],
) {
	try {
		if (!lockRun) throw new Error("Fitting a linked copy requires a claimed run.");
		const copy = await resumeService.getById({ id: setup.copyId, userId: run.userId, liveOnly: true });
		if (copy.applicationId !== run.applicationId) throw new StepFailed(COPY_GONE);
		const data = fittedData(setup, draft, copy.data.metadata);
		signal.throwIfAborted();
		await resumeService.update({
			lockRun: lockCopy(lockRun, run.applicationId, setup),
			expectedUpdatedAt: copy.updatedAt,
			expectedContent: { data: copy.data, aiOperationIds: copy.aiOperationIds, applicationId: copy.applicationId },
			id: setup.copyId,
			userId: run.userId,
			data,
			aiOperationIds: [...new Set([...copy.aiOperationIds, ...operationIds])],
			// A server write, not an editor's: no older client to refuse, and one version for the whole build.
			proposalSafety: "v1",
			sessionId: `build-${run.id}`,
		});
		return data;
	} catch (error) {
		if (error instanceof ORPCError && error.code === "RESUME_VERSION_CONFLICT")
			throw new StepFailed("The resume copy changed during fitting. Start a new build.");
		if (error instanceof ORPCError && error.code === "NOT_FOUND") throw new StepFailed(COPY_GONE);
		if (error instanceof ORPCError && error.code === "RESUME_LOCKED") throw new StepFailed(COPY_LOCKED);
		throw error;
	}
}

/** An added bullet by what it says and cites: its id depends on which other moves were asked for with it. */
const bulletKey = ({ text, factIds }: Pick<DraftBullet, "text" | "factIds">) =>
	JSON.stringify([text, ...[...factIds].sort()]);

async function measureDraft(
	context: StepContext,
	setup: SetupOutput,
	draft: Draft,
	operationIds: readonly string[],
	stageWith?: ResumeData["metadata"],
) {
	const data = stageWith ? fittedData(setup, draft, stageWith) : await writeCopy(context, setup, draft, operationIds);
	const rendered = await measureRenderedResume({
		data,
		targetPages: setup.pageTarget,
		minLastPageFill: setup.resumeRules.lastPageFill,
		uploadOrigin: env.APP_URL,
		signal: context.signal,
	});
	const missing = missingTitleLines(requiredTitleLines(setup.base, setup.resumeRules), rendered.pageText);
	const { sha256, pageText } = rendered;
	const { measure, baseText } = apartFromBase(rendered.measure, data);
	// The draft writes these two sections, so a list drawn in one holds its bullets. A section left off the pages has none.
	const drawn = new Set(rendered.lists.filter((list) => list.bullets.length > 0).map((list) => list.sectionId));
	const printed: Draft = {
		...draft,
		experience: drawn.has("experience") ? draft.experience : [],
		projects: drawn.has("projects") ? draft.projects : [],
	};
	const hasBullet = drawn.has("experience") || drawn.has("projects");
	const checked = { measure, baseText, missing, data, sha256, pageText, hasBullet, printedFacts: citedFacts(printed) };
	if (missing.length) throw new StepFailed(listFailure(TITLE_LINES_MISSING, failingChecks(checked)));
	return checked;
}

type FitInput = {
	stageWith?: ResumeData["metadata"];
	contributor?: WrittenBy;
	setup: SetupOutput;
	draftStep: DraftOutput;
	/** The draft to fit: the draft step's, the editor's or triage's. */
	latest: Draft;
	/** An earlier fit's output that passed: when the draft to fit is still its draft, it is this step's output too. */
	passed: FitOutput | null;
	/** The editor's page problems: one try is made for them, even when the measure passes. */
	problems: readonly string[];
	/** The AI requests behind the draft so far. */
	operationIds: readonly string[];
};

export async function fitFrom(context: StepContext, input: FitInput): Promise<StepResult> {
	const { run, signal } = context;
	const { setup, draftStep, problems } = input;
	const base = setup.base;
	let draft = withUniqueBulletIds(input.latest);
	if (input.passed && !problems.length && sameOutput(draft, input.passed.draft)) return { output: input.passed };

	const limits = await careerService.aiLimits(run.userId);
	const { targeting } = draftStep;
	const operationIds = [...input.operationIds];
	const moves: FitMove[] = [];
	const writtenBy: WrittenBy[] = [];
	const contributors = [...(input.passed?.contributors ?? [])];
	if (input.contributor) contributors.push(input.contributor);
	let usage: RunUsage = {};
	let refusals: Refusal[] = [];
	let support: Support | undefined;
	// Why each added bullet the check last called unsupported is, so a later try can't bring it back unread.
	const unsupported = new Map<string, string>();
	// Every fact setup read is the person's: a budget pass that chose other facts than the draft's can't make the gate
	// refuse what the draft already passed with.
	const gate = (candidate: Draft) =>
		claimGate(candidate, {
			base,
			facts: setup.facts,
			rules: setup.resumeRules,
			title: setup.role,
			lane: targeting.primaryLane,
		});
	let checked = await measureDraft(context, setup, draft, operationIds, input.stageWith);
	let pending = [...problems];
	// The bullets this attempt took off the page, by the facts they cite: one comes back only word for word, so no
	// bullet is reworded by removing it in one try and adding it in the next, and its facts aren't offered as new.
	const removed = new Map<string, string[]>();
	// A later addition must never inherit the identity of a bullet already taken off the page.
	const removedIds = new Set<string>();

	// Replies in a row, the latest among them, that could be read and asked for no move.
	let noMoves = 0;
	// An earlier fit settled that the resume stays short: that holds until this step changes the page.
	let settledShort = input.passed?.lengthAccepted === true;
	let triedShortest = false;

	for (let tries = 0; ; tries++) {
		const failing = failingChecks(checked);
		const { length, pageBreaks } = checked.measure.checks;
		const onPage = citedFacts(draft);
		const lengthFacts = { pages: length.pageCount, target: length.targetPages, from: setup.lengthFrom };
		const fail = (message: string) => new StepFailed(listFailure(message, [...baseNamed(setup), ...failing]));
		const lastTry = tries >= FIT_TRIES;
		// One reply with no moves can be a lazy one: the writer says it twice, or says it on the last try.
		const nothingToMove = noMoves >= NO_MOVES_SETTLE || (noMoves > 0 && lastTry);
		const tooLong = length.pageCount > length.targetPages;
		if (tooLong) {
			if (!triedShortest) {
				triedShortest = true;
				const shortest = await lengthOf(context, setup, shortestBullets(draft), checked.data.metadata);
				if (shortest && shortest.pageCount > shortest.targetPages)
					throw fail(nothingToRemove({ ...lengthFacts, pages: shortest.pageCount }));
			}
			if (nothingToMove) throw fail(nothingToRemove(lengthFacts));
		}
		const tooShort = !tooLong && !length.pass && failing.length === 1;
		// Every fact is on the page, or was on a bullet this step removed: the writer has nothing to add.
		const noFactLeft = setup.facts.every((fact) => checked.printedFacts.has(fact.id) || removed.has(fact.id));
		const lengthAccepted = tooShort && checked.hasBullet && (settledShort || noFactLeft || nothingToMove);
		if ((!failing.length || lengthAccepted) && !pending.length) {
			const output: FitOutput = {
				draft,
				printedFacts: [...checked.printedFacts],
				measure: checked.measure,
				...(checked.baseText.length ? { baseText: checked.baseText } : {}),
				...(lengthAccepted ? { lengthAccepted } : {}),
				sha256: checked.sha256,
				pageText: checked.pageText,
				moves,
				tries,
				editorProblems: [...problems],
				operationIds,
				writtenBy,
				metadata: checked.data.metadata,
				contributors,
				// The editor's writing pass reads what `fit_draft` added. Nothing rewrites a bullet added after that: the pages
				// are fitted, and new words would need another fit.
				...(input.passed
					? savedWriting(
							scoreOnly(addedBullets(input.latest, draft), {
								posting: setup.posting.text,
								rules: setup.resumeRules,
							}),
						)
					: {}),
				...(support ? { support } : {}),
				...(input.stageWith ? { candidate: checked.data } : {}),
			};
			return { output, model: writtenBy.at(-1)?.model ?? null, usage };
		}
		if (lastTry)
			throw fail(
				tooLong
					? stillTooLong(lengthFacts)
					: tooShort
						? stillTooShort({ ...lengthFacts, lastPageFill: length.lastPageFill })
						: LAYOUT_FAILS,
			);

		// The facts the page doesn't state yet, the most related to the posting first when they don't all fit.
		const offPage = withinBudget(
			setup.facts
				.filter((fact) => !onPage.has(fact.id) && !removed.has(fact.id))
				.map(({ id, text, category }) => ({ id, text, category })),
			limits.buildFactChars,
			(fact) => fact.text,
			// Ranked against the posting as the draft and the editor read it.
			setup.posting.text.slice(0, limits.buildPostingChars),
		).kept;
		const message = {
			pageTarget: setup.pageTarget,
			minLastPageFill: length.minLastPageFill,
			failingChecks: failing,
			pages: length.fills.map((fill, index) => ({ page: index + 1, fill: percent.format(fill) })),
			cutByBreak: [
				...pageBreaks.entries.map((entry) => ({
					...entry,
					name: itemName(checked.data, entry.sectionId, entry.itemId),
				})),
				...pageBreaks.roles.map((role) => ({ ...role, name: itemName(checked.data, role.sectionId, role.itemId) })),
			],
			...(pending.length ? { editorProblems: pending } : {}),
			posting: { title: setup.role, company: setup.company },
			requirements: targeting.requirements,
			draft: draftView(draft, base),
			factsNotOnPage: offPage,
			rules: {
				wordCaps: setup.resumeRules.wordCaps,
				rejectedClaims: setup.resumeRules.rejectedClaims,
				approvedWordings: setup.resumeRules.approvedWordings,
			},
			movesMax: FIT_MOVES_MAX,
			...(tooShort && noMoves ? { confirmNoMoves: true } : {}),
			...(refusals.length ? { refusal: refusals } : {}),
		};
		const reply = await callWriter({
			userId: run.userId,
			system: buildFitSystemPrompt,
			content: [{ type: "text", text: JSON.stringify(message) }],
			signal,
			lineup: runWriters(setup.lineup, run.modelOverrides),
		});
		if ("pause" in reply) return reply;
		usage = addUsage(usage, reply.usage);
		operationIds.push(reply.operationId);
		writtenBy.push(reply.writtenBy);
		pending = [];

		let raw: unknown[];
		try {
			raw = callJson(buildFitReplySchema, reply.text).moves.slice(0, FIT_MOVES_MAX);
		} catch (error) {
			refusals = [unreadable(error, UNREADABLE_MOVES)];
			noMoves = 0;
			continue;
		}
		noMoves = raw.length ? 0 : noMoves + 1;
		const before = draft;
		const isUnsupported = (bullet: DraftBullet) => unsupported.has(bulletKey(bullet));
		const apply = (asked: readonly unknown[], check: typeof gate) =>
			applyMoves(before, asked, `fit-${tries + 1}`, check, removed, removedIds);
		let applied = apply(raw, gate);
		// The added bullets are read against their facts before anything is written.
		const added = addedBullets(before, applied.draft).map((bullet) => ({ ...bullet, kind: "bullet" as const }));
		if (added.length) {
			const check = await supportCheck({
				sentences: added,
				facts: setup.facts,
				setup,
				writtenBy: reply.writtenBy,
				run,
				signal,
			});
			usage = addUsage(usage, check.usage);
			if (!check.error) for (const bullet of added) unsupported.delete(bulletKey(bullet));
			for (const bullet of added) {
				const why = check.unsupported.get(bullet.id);
				if (why !== undefined) unsupported.set(bulletKey(bullet), why);
			}
			const dropped = added.filter(isUnsupported);
			support = withCheck(check.error ? added.length - dropped.length : added.length, check, support);
			if (dropped.length) {
				const whyOf = (bullet: DraftBullet) => unsupported.get(bulletKey(bullet)) ?? "";
				support.dropped = [...support.dropped, ...dropped.map((bullet) => ({ text: bullet.text, why: whyOf(bullet) }))];
				// Only the moves that passed are made again, so no bullet the check didn't read can take the refused one's place.
				const left = apply(applied.moves, (candidate) => [
					...gate(candidate),
					...addedBullets(before, candidate)
						.filter(isUnsupported)
						.map((bullet) => ({
							rule: `The cited facts don't support this bullet: ${whyOf(bullet)}`,
							text: bullet.text,
						})),
				]);
				applied = { ...left, refusals: [...applied.refusals, ...left.refusals] };
			}
		}
		refusals = applied.refusals;
		// Nothing refused reaches the copy. When every move was, the try is used up and the draft and the copy stay as
		// they were; otherwise the kept moves are written and measured, and the next ask says which ones were refused.
		if (!applied.moves.length) continue;
		moves.push(...applied.moves);
		for (const bullet of applied.removed) {
			removedIds.add(bullet.id);
			for (const id of bullet.factIds) removed.set(id, [...(removed.get(id) ?? []), bullet.text]);
		}
		contributors.push(reply.writtenBy);
		settledShort = false;
		draft = applied.draft;
		checked = await measureDraft(context, setup, draft, operationIds, input.stageWith);
	}
}

/**
 * Fits the draft step's draft to the page target: writes it to the copy, measures it, and while the measure fails asks
 * the writer for whole-bullet moves, up to `FIT_TRIES` times, then fails with what to do and the checks still failing. It
 * stops sooner when nothing it may remove can reach the length, and accepts a short resume when no fact is left to add.
 */
export const fitDraft = (context: StepContext): Promise<StepResult> => {
	const draftStep = context.inputs.draft as DraftOutput;
	return fitFrom(context, {
		setup: context.inputs.setup as SetupOutput,
		draftStep,
		latest: draftStep.draft,
		passed: null,
		problems: [],
		operationIds: draftStep.operationIds ?? [],
	});
};

/**
 * Fits the editor's draft. An editor that changed nothing and saw no page problem leaves the draft that `fit_draft`
 * passed: its output is `fit_draft`'s, with nothing rendered. A failed page check makes one try for its problems.
 */
export const fitEditor = (context: StepContext): Promise<StepResult> => {
	const fitted = context.inputs.fit_draft as FitOutput;
	const editor = context.inputs.editor as EditorOutput;
	return fitFrom(context, {
		setup: context.inputs.setup as SetupOutput,
		draftStep: context.inputs.draft as DraftOutput,
		latest: editor.draft,
		...(editor.changed ? { contributor: editor.writtenBy } : {}),
		passed: fitted,
		problems: editor.visual === "fail" ? (editor.problems.length ? editor.problems : [EDITOR_PAGE_CHECK_FAILED]) : [],
		operationIds: [...fitted.operationIds, ...editor.operationIds],
	});
};
