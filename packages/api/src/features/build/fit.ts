import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { EditorOutput } from "./editor";
import type { WrittenBy } from "./model";
import type { ResumeMeasure } from "@reactive-resume/pdf/measure";
import type { Refusal, TitleLine } from "@reactive-resume/resume/claim-gate";
import type { Draft, FitMove } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { ORPCError } from "@orpc/client";
import { buildFitSystemPrompt } from "@reactive-resume/ai/prompts";
import { env } from "@reactive-resume/env/server";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { claimGate, requiredTitleLines } from "@reactive-resume/resume/claim-gate";
import { buildFitReplySchema } from "@reactive-resume/schema/build";
import { careerService } from "../career/service";
import { measureRenderedResume } from "../resume/measure";
import { resumeService } from "../resume/service";
import { sameOutput, StepFailed } from "../runs/procedure";
import { addUsage, listFailure, unreadable, withinBudget } from "./draft";
import { FIT_MOVES_MAX, FIT_TRIES } from "./limits";
import { callJson, callWriter } from "./model";
import { applyMoves, citedFacts, draftView, withUniqueBulletIds } from "./moves";
import { COPY_GONE } from "./procedure";

/** A fit step's saved output. */
export type FitOutput = {
	/** The fitted draft, as the copy holds it. */
	draft: Draft;
	measure: ResumeMeasure;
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
};

export const LAYOUT_STILL_FAILS = "The layout still fails after three fixes:";
/** A title line missing from the page is no move's to fix (a stylesheet hides it, or the company is blank). */
export const TITLE_LINES_MISSING =
	"The pages leave out a title line the resume must show, which no bullet move can fix:";
export const COPY_LOCKED = "This build's resume copy is locked. Unlock it, then retry the build.";

const UNREADABLE_MOVES =
	'The reply must be one JSON object, { "moves": [...] }, each move removing or adding one whole bullet.';

const EDITOR_PAGE_CHECK_FAILED = "The editor's page check failed without naming the problem.";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });

/** Text as the title line check compares it: no spaces, line breaks or hyphens, in any case. */
const compact = (text: string) =>
	text
		.normalize("NFKC")
		.replace(/[\s\u00ad\u2010\u2011-]+/gu, "")
		.toLowerCase();

/** The title lines the page text doesn't hold. A blank one is never found. */
export function missingTitleLines(lines: readonly TitleLine[], pageText: readonly string[]) {
	const page = compact(pageText.join("\n"));
	return lines.filter((line) => !compact(line.text) || !page.includes(compact(line.text)));
}

/** An item's name for a message: its company or project name, else its id. */
function itemName(data: ResumeData, sectionId: string, itemId: string) {
	const items = (
		data.sections as Record<string, { items: { id: string; company?: string; name?: string }[] } | undefined>
	)[sectionId]?.items;
	const item = items?.find((entry) => entry.id === itemId);
	return item?.company || item?.name || itemId;
}

type Checked = { measure: ResumeMeasure; missing: TitleLine[]; data: ResumeData };

/** Each failing check, named, with what fails: what the writer fixes, and what a failed step's error lists. */
export function failingChecks({ measure, missing, data }: Checked): string[] {
	const { length, pageBreaks, boldBullets, contact, links, emDash } = measure.checks;
	const failing: string[] = [];
	if (!length.pass)
		failing.push(
			`length (${length.pageCount} pages for a target of ${length.targetPages}; the last page ${percent.format(length.lastPageFill)} full, at least ${percent.format(length.minLastPageFill)} needed)`,
		);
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
					(heading) => `the "${heading.sectionId}" heading is alone at the foot of page ${heading.page}`,
				),
			].join("; ")})`,
		);
	if (!boldBullets.pass) failing.push(`bold bullets (${boldBullets.items.map((item) => `"${item.text}"`).join(", ")})`);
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
	if (!emDash.pass)
		failing.push(
			`em dashes (${[...emDash.lines.map((line) => `page ${line.page}: "${line.text}"`), ...emDash.unreadPages.map((page) => `page ${page} unread`)].join(", ")})`,
		);
	if (missing.length)
		failing.push(
			`title lines (not in the page text: ${missing.map((line) => (line.text.trim() ? `"${line.text}"` : `a blank title of "${line.itemId}"`)).join(", ")})`,
		);
	return failing;
}

/**
 * Replaces the copy's resume data whole with the draft written on the base, recording the build's AI requests as its
 * sources beside the ones the copy already had.
 */
async function writeCopy(
	run: StepContext["run"],
	setup: SetupOutput,
	data: ResumeData,
	operationIds: readonly string[],
) {
	try {
		const copy = await resumeService.getById({ id: setup.copyId, userId: run.userId });
		await resumeService.update({
			id: setup.copyId,
			userId: run.userId,
			data,
			aiOperationIds: [...new Set([...copy.aiOperationIds, ...operationIds])],
			// A server write, not an editor's: no older client to refuse, and one version for the whole build.
			proposalSafety: "v1",
			sessionId: `build-${run.id}`,
		});
	} catch (error) {
		if (error instanceof ORPCError && error.code === "NOT_FOUND") throw new StepFailed(COPY_GONE);
		if (error instanceof ORPCError && error.code === "RESUME_LOCKED") throw new StepFailed(COPY_LOCKED);
		throw error;
	}
}

/**
 * Writes the draft to the copy, renders it as the export does, and measures it against the page target. Fails the
 * step at once, naming every failing check, when the page text leaves out a title line the claim gate requires shown.
 */
async function writeAndMeasure(
	context: StepContext,
	setup: SetupOutput,
	draft: Draft,
	operationIds: readonly string[],
) {
	const data = applyDraft(setup.base, draft);
	await writeCopy(context.run, setup, data, operationIds);
	const rendered = await measureRenderedResume({
		data,
		targetPages: setup.pageTarget,
		minLastPageFill: setup.resumeRules.lastPageFill,
		uploadOrigin: env.APP_URL,
		signal: context.signal,
	});
	const missing = missingTitleLines(requiredTitleLines(setup.base, setup.resumeRules), rendered.pageText);
	const checked = { measure: rendered.measure, missing, data, sha256: rendered.sha256, pageText: rendered.pageText };
	if (missing.length) throw new StepFailed(listFailure(TITLE_LINES_MISSING, failingChecks(checked)));
	return checked;
}

type FitInput = {
	setup: SetupOutput;
	draftStep: DraftOutput;
	/** The draft to fit: the draft step's, or the editor's. */
	latest: Draft;
	/** An earlier fit's output that passed: when the draft to fit is still its draft, it is this step's output too. */
	passed: FitOutput | null;
	/** The editor's page problems: one try is made for them, even when the measure passes. */
	problems: readonly string[];
	/** The AI requests behind the draft so far. */
	operationIds: readonly string[];
};

async function fitFrom(context: StepContext, input: FitInput): Promise<StepResult> {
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
	let usage: RunUsage = {};
	let refusals: Refusal[] = [];
	let checked = await writeAndMeasure(context, setup, draft, operationIds);
	let pending = [...problems];

	for (let tries = 0; ; tries++) {
		const failing = failingChecks(checked);
		if (!failing.length && !pending.length) {
			const output: FitOutput = {
				draft,
				measure: checked.measure,
				sha256: checked.sha256,
				pageText: checked.pageText,
				moves,
				tries,
				editorProblems: [...problems],
				operationIds,
				writtenBy,
			};
			return { output, model: writtenBy.at(-1)?.model ?? null, usage };
		}
		if (tries >= FIT_TRIES) throw new StepFailed(listFailure(LAYOUT_STILL_FAILS, failing));

		// The facts the page doesn't state yet, the most related to the posting first when they don't all fit.
		const onPage = citedFacts(draft);
		const offPage = withinBudget(
			setup.facts.filter((fact) => !onPage.has(fact.id)).map(({ id, text, category }) => ({ id, text, category })),
			limits.buildFactChars,
			(fact) => fact.text,
			// Ranked against the posting as the draft and the editor read it.
			setup.posting.text.slice(0, limits.buildPostingChars),
		).kept;
		const { length, pageBreaks } = checked.measure.checks;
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
			...(refusals.length ? { refusal: refusals } : {}),
		};
		const reply = await callWriter({
			userId: run.userId,
			system: buildFitSystemPrompt,
			content: [{ type: "text", text: JSON.stringify(message) }],
			signal,
			lineup: setup.lineup,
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
			continue;
		}
		const applied = applyMoves(draft, raw, `fit-${tries + 1}`);
		// Every fact setup read is the person's: a budget pass that chose other facts than the draft's can't make the gate
		// refuse what the draft already passed with.
		refusals = applied.refusals.length
			? applied.refusals
			: claimGate(applied.draft, {
					base,
					facts: setup.facts,
					rules: setup.resumeRules,
					title: setup.role,
					lane: targeting.primaryLane,
				});
		// Nothing refused reaches the copy: the try is used up, and the draft and the copy stay as they were.
		if (refusals.length) continue;
		moves.push(...applied.moves);
		if (!applied.moves.length) continue;
		draft = applied.draft;
		checked = await writeAndMeasure(context, setup, draft, operationIds);
	}
}

/**
 * Fits the draft step's draft to the page target: writes it to the copy, measures it, and while the measure fails asks
 * the writer for whole-bullet moves, up to `FIT_TRIES` times, then fails with the checks still failing.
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
		passed: fitted,
		problems: editor.visual === "fail" ? (editor.problems.length ? editor.problems : [EDITOR_PAGE_CHECK_FAILED]) : [],
		operationIds: [...fitted.operationIds, ...editor.operationIds],
	});
};
