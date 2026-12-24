import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import type { WrittenBy } from "./model";
import type { ReviewerResult, ReviewOutput } from "./reviews";
import type { Support } from "./support";
import type { Writing } from "./writing";
import type { Refusal } from "@reactive-resume/resume/claim-gate";
import type { DraftBullet, TriageDone, TriageEdit, TriageFinding } from "@reactive-resume/schema/build";
import { and, eq } from "drizzle-orm";
import { runWriters } from "@reactive-resume/ai/build-models";
import { buildTriageSystemPrompt } from "@reactive-resume/ai/prompts";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { claimGate } from "@reactive-resume/resume/claim-gate";
import { buildTriageReplySchema, DRAFT_TEXT_MAX, triageEditSchema } from "@reactive-resume/schema/build";
import { escapeRegex } from "@reactive-resume/utils/string";
import { parseJsonReply } from "../ai/generate-json";
import { careerService } from "../career/service";
import { sameOutput, StepFailed } from "../runs/procedure";
import { gateFailure } from "./draft";
import { markedPages, pageFacts } from "./editor";
import { TRIAGE_UNREADABLE, RetryBuildError, TRIAGE_BROKE_RULE } from "./errors";
import { fitFrom } from "./fit";
import { SHARED_FINDING_MODELS, TITLE_LABEL_CHARS, UNREADABLE_REPLY_ERROR_CHARS } from "./limits";
import { mechanicalChecks } from "./mechanical";
import { addUsage, callWriter } from "./model";
import { applyEditorChanges, draftView, sameWords } from "./moves";
import { fittedPageImages, withPageImages } from "./page-images";
import { reviewModels } from "./review-models";
import { PDF_CHANGED, publishReviewedCopy, verifyReviewedCopy } from "./reviewed-copy";
import { fittedData, isSkipped } from "./reviewed-data";
import { runReviewRound } from "./reviews";
import { REFUSED_WITHOUT, supportCheck, unsupportedIn, withCheck } from "./support";
import { reviewBullets, UNSEEN } from "./visible-bullets";
import { withFixes, writingPass } from "./writing";

/** A step after round 1 that had nothing to do, and why: the reason the reviews stopped. */
export type Skipped = { skipped: string };
/** An edit triage asked for that the build didn't apply, and why. */
export type DroppedEdit = TriageEdit & { reason: string };
/** A finding as the build left it: "no-edit" when the reply called it fixed, or the build dropped its edit, with no rule to name. */
export type TriagedFinding = Omit<TriageFinding, "done"> & { done: TriageDone | "no-edit" };

export type TriageOutput = {
	round: number;
	/** The draft after the edits applied: the last fit's draft when none was. */
	draft: FitOutput["draft"];
	changed: boolean;
	/** Every finding, with what was done: "fixed" only when an edit for it was applied. */
	findings: TriagedFinding[];
	/** The edits applied, each with its change line. */
	edits: TriageEdit[];
	dropped: DroppedEdit[];
	/** The AI-writing pass over the edits applied. */
	writing?: Writing;
	/** The support check of the edits, as they read after that pass. */
	support?: Support;
	/** Whether triage saw the pages as images; left out when none were sent. */
	seenImages?: boolean;
	operationIds: string[];
	writtenBy: WrittenBy;
};

export { TRIAGE_UNREADABLE };

export const STRETCH = "stretch: one review round";
export const unchanged = (round: number) => `round ${round}'s triage changed nothing`;

const UNREADABLE_TRIAGE =
	"The reply must be one JSON object with findings and edits, in the shape asked for: each finding with its id, letters, kind, done and why.";
const NOT_AN_EDIT =
	'An edit replaces one whole bullet: { "finding", "bulletId", "text", "factIds", "change" }, and nothing else on the page changes.';
export const NO_FINDING = "it names no finding of the reply";
export const ONE_MODEL = "raised on one model only, and not a rule break";
export const ONE_REVIEWER = "one reviewer's model in the round, and not a rule break";
const AMBIGUOUS = "more than one finding has this id";
const REJECTED = "the writer did not mark the finding as fixed";
const UNCHANGED = "the bullet was already worded this way";
/** A model reads an entry that goes on on the next page as a defect, and labels its first bullet there: "Acme (continued): ...". */
export const TITLE_IN_BULLET = "it puts the entry's own title before the bullet";
export const SAME_BULLET = "another edit already rewrites this bullet";
export const NO_EDIT = "No edit: the reply named none for it.";

/** What may stand between an entry's titles in a label. */
const TITLE_GAP = "(?:[\\s,()|/·–—-]|\\bat\\b)*";
const CONTINUED = "cont(?:inued|['’]?d|\\.)?";

/**
 * Whether a text opens with one of the entry's titles as a label: its titles in any order and then a colon, or a title
 * and, within a few words, a "continued" mark. A sentence that begins with the employer's name is no label.
 */
function opensWithTitle(text: string, titles: readonly string[]) {
	if (!titles.length) return false;
	const title = `(?:${titles.map(escapeRegex).join("|")})(?!\\p{L})`;
	const mark = `\\(\\s*${CONTINUED}\\s*\\)|[,–—-]\\s*${CONTINUED}\\s*[:–—-]`;
	const label = `${TITLE_GAP}(?:${CONTINUED})?\\s*:|[^:.;]{0,${TITLE_LABEL_CHARS}}?(?:${mark})`;
	return new RegExp(`^${title}(?:${TITLE_GAP}${title})*(?:${label})`, "iu").test(text.trim());
}

/**
 * How many different models raised a finding, among the reviewers that ran: a reviewer's connection model and the
 * model it answered as count as one model, compared with `modelKey`, so one model on several rows counts once.
 */
export function modelsRaising(
	letters: readonly string[],
	reviewers: readonly ReviewerResult[],
	writers: readonly WrittenBy[] = [],
) {
	return reviewModels(reviewers, writers).count(letters);
}

/**
 * Triage's edits sorted by the build's rule: kept when its finding is a rule break or reviewers on different models
 * raised it, dropped with the reason otherwise. An edit of any other shape is a refusal.
 */
export function sortEdits(
	findings: readonly TriageFinding[],
	raw: readonly unknown[],
	reviewers: readonly ReviewerResult[],
	bullets?: ReadonlyMap<string, DraftBullet & { visible?: boolean; titles?: readonly string[] }>,
	writers: readonly WrittenBy[] = [],
) {
	// A repeated id cannot identify which finding the writer meant.
	const byId = new Map<string, TriageFinding | null>();
	for (const finding of findings) byId.set(finding.id, byId.has(finding.id) ? null : finding);
	const ran = reviewers.filter((reviewer) => reviewer.status === "ran").map((reviewer) => reviewer.letter);
	const models = reviewModels(reviewers, writers);
	const singleModel = models.count(ran) < SHARED_FINDING_MODELS;
	const dropReason = (edit: TriageEdit) => {
		const finding = byId.get(edit.finding);
		if (!edit.finding || finding === undefined) return NO_FINDING;
		if (finding === null) return AMBIGUOUS;
		if (finding.done !== "fixed") return REJECTED;
		if (finding.kind !== "rule-break") {
			if (singleModel) return ONE_REVIEWER;
			if (finding.kind !== "shared" || models.count(finding.letters) < SHARED_FINDING_MODELS) return ONE_MODEL;
		}
		const original = bullets?.get(edit.bulletId);
		// Citations alone do not change the page. A missing fact must still reach the rewrite check.
		if (original?.visible === false) return UNSEEN;
		if (original && sameWords(original.text, edit.text) && original.factIds.every((id) => edit.factIds.includes(id)))
			return UNCHANGED;
		if (
			original &&
			opensWithTitle(edit.text, original.titles ?? []) &&
			!opensWithTitle(original.text, original.titles ?? [])
		)
			return TITLE_IN_BULLET;
		return null;
	};
	const kept: TriageEdit[] = [];
	const dropped: DroppedEdit[] = [];
	const refusals: Refusal[] = [];
	for (const entry of raw) {
		const parsed = triageEditSchema.safeParse(entry);
		if (!parsed.success) {
			refusals.push({ rule: NOT_AN_EDIT, text: JSON.stringify(entry).slice(0, UNREADABLE_REPLY_ERROR_CHARS) });
			continue;
		}
		const reason = dropReason(parsed.data);
		// One edit per bullet: a second one would make the whole step fail on a reply that broke no rule.
		const twice = !reason && kept.some((edit) => edit.bulletId === parsed.data.bulletId);
		if (reason || twice) dropped.push({ ...parsed.data, reason: reason ?? SAME_BULLET });
		else kept.push(parsed.data);
	}
	return { kept, dropped, refusals };
}

async function triageFrom(
	{ run, signal }: StepContext,
	{
		setup,
		draftStep,
		fit,
		review,
	}: { setup: SetupOutput; draftStep: DraftOutput; fit: FitOutput; review: ReviewOutput },
): Promise<StepResult> {
	if (draftStep.classification === "stretch") return { output: { skipped: STRETCH } satisfies Skipped };
	if (review.sha256 !== fit.sha256) throw new StepFailed("Triage needs reviews of the fitted PDF.");
	const limits = await careerService.aiLimits(run.userId);
	const posting = setup.posting.text.slice(0, limits.buildPostingChars);
	const table = tables.careerBuildReview;
	// The answers of this round on the PDF the round read: the rows hold them, the round's output only the scores.
	const rows = await db
		.select({ letter: table.letter, answer: table.answer, model: table.model, answeredModel: table.answeredModel })
		.from(table)
		.where(
			and(
				eq(table.runId, run.id),
				eq(table.round, review.round),
				eq(table.pdfSha256, review.sha256),
				eq(table.status, "ran"),
			),
		);
	const answers = new Map(rows.map((row) => [row.letter, row]));
	// Use the identities saved with the answers even when replaying an older step output.
	const reviewers = review.reviewers.map((reviewer) => {
		const row = answers.get(reviewer.letter);
		return row ? { ...reviewer, model: row.model, answeredModel: row.answeredModel } : reviewer;
	});
	const ran = reviewers.filter((reviewer) => reviewer.status === "ran");
	for (const reviewer of ran) {
		if (!answers.get(reviewer.letter)?.answer?.trim())
			throw new StepFailed(`Triage is missing reviewer ${reviewer.letter}'s answer for round ${review.round}.`);
	}
	const modelOf = (reviewer: ReviewerResult) => reviewer.answeredModel ?? reviewer.model;
	const message = {
		round: review.round,
		reviews: ran.map((reviewer) => ({
			letter: reviewer.letter,
			model: modelOf(reviewer),
			answer: `<<<REVIEW_START>>>\n${answers.get(reviewer.letter)?.answer ?? ""}\n<<<REVIEW_END>>>`,
		})),
		scores: reviewers.map((reviewer) =>
			reviewer.status === "ran"
				? { letter: reviewer.letter, model: modelOf(reviewer), fit: reviewer.fit, interview: reviewer.verdict }
				: { letter: reviewer.letter, model: reviewer.model, noReview: reviewer.status, why: reviewer.reason },
		),
		// The text of the pages, each page's start marked, as the editor reads them; their images follow the message.
		pages: markedPages(fit.pageText),
		posting: { title: setup.role, company: setup.company, text: posting },
		draft: draftView(fit.draft, setup.base),
		facts: pageFacts(setup, fit.draft, limits.buildFactChars, posting),
		rules: {
			notes: setup.resumeRules.notes,
			wordCaps: setup.resumeRules.wordCaps,
			rejectedClaims: setup.resumeRules.rejectedClaims,
			approvedWordings: setup.resumeRules.approvedWordings,
		},
	};
	const reply = await callWriter({
		userId: run.userId,
		system: buildTriageSystemPrompt,
		...withPageImages(await fittedPageImages({ run, signal }, setup, fit), (images) =>
			JSON.stringify({ ...message, images }),
		),
		signal,
		lineup: runWriters(setup.lineup, run.modelOverrides),
	});
	if ("pause" in reply) return reply;

	let parsed: ReturnType<typeof buildTriageReplySchema.parse>;
	try {
		// Truncating a list or an identifier can change which edit earns approval.
		parsed = parseJsonReply(reply.text, buildTriageReplySchema);
	} catch {
		throw new RetryBuildError(`${TRIAGE_UNREADABLE} ${UNREADABLE_TRIAGE}`);
	}
	const bullets = reviewBullets(
		fit.draft,
		fittedData(setup, fit.draft, fit.metadata),
		fit.pageText,
		review.visibleBulletIds,
	);
	const { kept, dropped, refusals } = sortEdits(parsed.findings, parsed.edits, reviewers, bullets, [
		draftStep.writtenBy,
		...(fit.contributors ?? []),
	]);
	const apply = (edits: TriageEdit[]) => {
		const applied = applyEditorChanges(fit.draft, {
			rewrites: edits.map(({ bulletId, text, factIds }) => ({ bulletId, text, factIds })),
			swap: null,
		});
		const refused = [...refusals, ...applied.refusals];
		if (!refused.length && edits.length)
			refused.push(
				...claimGate(applied.draft, {
					base: setup.base,
					facts: setup.facts,
					rules: setup.resumeRules,
					title: setup.role,
					lane: draftStep.targeting.primaryLane,
				}),
			);
		return { result: { draft: applied.draft, edits }, refusals: refused };
	};
	const applied = apply(kept);
	if (applied.refusals.length) throw new StepFailed(gateFailure(applied.refusals, TRIAGE_BROKE_RULE));

	const texts = kept.map(({ bulletId, text }) => ({
		id: bulletId,
		text,
		max: DRAFT_TEXT_MAX.bullet,
		was: bullets.get(bulletId)?.text,
	}));
	const pass = await writingPass({
		texts,
		posting: setup.posting.text,
		rules: setup.resumeRules,
		writtenBy: reply.writtenBy,
		userId: run.userId,
		signal,
	});
	// The saved edits hold the fixed words too: the last check compares each one with its bullet on the page.
	const fixed = withFixes(pass, texts, applied.result, (textOf) =>
		apply(kept.map((edit) => ({ ...edit, text: textOf(edit.bulletId, edit.text) }))),
	);
	const sentences = fixed.result.edits.map(({ bulletId, text, factIds }) => ({
		id: bulletId,
		kind: "bullet" as const,
		text,
		factIds,
	}));
	const check = await supportCheck({
		sentences,
		facts: setup.facts,
		setup,
		writtenBy: reply.writtenBy,
		run,
		signal,
	});
	// An edit its facts don't support is dropped: the bullet as it was, checked by an earlier step, stays.
	const notMade = unsupportedIn(sentences, check);
	let supported = fixed.result;
	if (notMade.length) {
		const whyOf = (edit: TriageEdit) => check.unsupported.get(edit.bulletId);
		for (const edit of fixed.result.edits)
			if (whyOf(edit) !== undefined) dropped.push({ ...edit, reason: `its facts don't support it: ${whyOf(edit)}` });
		const rest = fixed.result.edits.filter((edit) => whyOf(edit) === undefined);
		const without = apply(rest);
		const [refused] = without.refusals;
		// The edits only passed together, so none of them stays.
		if (refused) {
			const why = `${REFUSED_WITHOUT}: ${refused.rule.replace(/\.$/, "")}`;
			dropped.push(...rest.map((edit) => ({ ...edit, reason: why })));
			notMade.push(...rest.map(({ text }) => ({ text, why })));
		}
		supported = refused ? apply([]).result : without.result;
	}
	const { draft, edits } = supported;

	// What was done is what the build did: "fixed" only with an edit applied, and a dropped edit's reason otherwise.
	const findings = parsed.findings.map((finding): TriagedFinding => {
		if (finding.done !== "fixed" || edits.some((edit) => edit.finding === finding.id)) return finding;
		const drop = dropped.find((edit) => edit.finding === finding.id);
		if (drop)
			return {
				...finding,
				done: drop.reason === ONE_MODEL || drop.reason === ONE_REVIEWER ? "one-reviewer" : "no-edit",
				why: `No edit: ${drop.reason}.`,
			};
		return { ...finding, done: "no-edit", why: NO_EDIT };
	});
	const output: TriageOutput = {
		round: review.round,
		draft,
		changed: !sameOutput(draft, fit.draft),
		findings,
		edits,
		dropped,
		...(fixed.writing ? { writing: fixed.writing } : {}),
		...(sentences.length ? { support: { ...withCheck(sentences.length, check), dropped: notMade } } : {}),
		...(reply.seenImages === undefined ? {} : { seenImages: reply.seenImages }),
		operationIds: [reply.operationId, ...fixed.operationIds],
		writtenBy: reply.writtenBy,
	};
	return { output, model: reply.writtenBy.model, usage: addUsage(addUsage(reply.usage, fixed.usage), check.usage) };
}

/**
 * The one triage, after round 1: the writer reads the round's answers once, sorts every finding and edits whole
 * bullets for the ones that earn an edit; the build keeps an edit only for a rule break or a finding reviewers on
 * different models raised, and fails the run when an edit breaks a rule. The edits kept go through the AI-writing pass,
 * then the support check, which drops the ones their facts don't support. A stretch has no triage.
 */
export const triage = (context: StepContext): Promise<StepResult> =>
	triageFrom(context, {
		setup: context.inputs.setup as SetupOutput,
		draftStep: context.inputs.draft as DraftOutput,
		fit: context.inputs.fit_editor as FitOutput,
		review: context.inputs.review_1 as ReviewOutput,
	});

/** Fits triage's draft: `fit_editor`'s output when triage changed nothing, nothing at all for a stretch. */
export const fitTriage = (context: StepContext): Promise<StepResult> => {
	const triaged = context.inputs.triage_1 as TriageOutput | Skipped;
	const fitted = context.inputs.fit_editor as FitOutput;
	if (isSkipped(triaged)) return Promise.resolve({ output: triaged });
	if (!triaged.changed) return Promise.resolve({ output: fitted });
	if (!fitted.metadata) throw new StepFailed(PDF_CHANGED);
	return fitFrom(context, {
		setup: context.inputs.setup as SetupOutput,
		draftStep: context.inputs.draft as DraftOutput,
		latest: triaged.draft,
		stageWith: fitted.metadata,
		contributor: triaged.writtenBy,
		passed: fitted,
		problems: [],
		operationIds: [...fitted.operationIds, ...triaged.operationIds],
	});
};

/** The mechanical checks on triage's fitted copy: `mechanical_editor`'s when triage changed nothing. */
export const mechanicalTriage = (context: StepContext): Promise<StepResult> => {
	const triaged = context.inputs.triage_1 as TriageOutput | Skipped;
	if (isSkipped(triaged)) return Promise.resolve({ output: triaged });
	if (!triaged.changed) return Promise.resolve({ output: context.inputs.mechanical_editor as MechanicalOutput });
	const output = mechanicalChecks(context.inputs.setup as SetupOutput, context.inputs.fit_triage as FitOutput);
	for (const check of [output.ats, output.jobMatch])
		if ("error" in check) throw new StepFailed("Triage mechanical check failed: " + check.error);
	return Promise.resolve({ output });
};

/**
 * Round 2, review only, on the PDF `fit_triage` measured, when triage changed the draft; nothing triages it, so the
 * reviews stop here. Skipped, with why, when triage changed nothing or the build is a stretch.
 */
export const reviewSecond = async (context: StepContext): Promise<StepResult> => {
	const triaged = context.inputs.triage_1 as TriageOutput | Skipped;
	const first = context.inputs.review_1 as ReviewOutput;
	const original = context.inputs.fit_editor as FitOutput;
	const setup = context.inputs.setup as SetupOutput;
	if (first.sha256 !== original.sha256) throw new StepFailed(PDF_CHANGED);
	if (isSkipped(triaged) || !triaged.changed) {
		await verifyReviewedCopy(context, setup, fittedData(setup, original.draft, original.metadata), first.sha256);
		return { output: isSkipped(triaged) ? triaged : ({ skipped: unchanged(first.round) } satisfies Skipped) };
	}
	const fit = context.inputs.fit_triage as FitOutput;
	if (!fit.candidate || !sameOutput(fit.candidate, fittedData(setup, fit.draft, original.metadata)))
		throw new StepFailed(PDF_CHANGED);
	const result = await runReviewRound({
		lockRun: context.lockRun,
		run: context.run,
		signal: context.signal,
		round: first.round + 1,
		reviewOnly: true,
		staged: { first: original, firstIds: first.visibleBulletIds, edits: triaged.edits },
		setup,
		writtenBy: (context.inputs.draft as DraftOutput).writtenBy,
		fit,
	});
	if ("pause" in result) return result;
	await publishReviewedCopy(context, setup, original, fit, first.copyRevision);
	return result;
};
