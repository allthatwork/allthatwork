import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import type { Draft } from "@reactive-resume/schema/build";
import { runWriters } from "@reactive-resume/ai/build-models";
import { buildEditorSystemPrompt } from "@reactive-resume/ai/prompts";
import { claimGate } from "@reactive-resume/resume/claim-gate";
import { buildEditorReplySchema, DRAFT_TEXT_MAX, editorRatingSchema } from "@reactive-resume/schema/build";
import { careerService } from "../career/service";
import { sameOutput, StepFailed } from "../runs/procedure";
import { gateFailure, withinBudget } from "./draft";
import { EDITOR_BROKE_RULE, EDITOR_UNREADABLE, RetryBuildError } from "./errors";
import { EDITOR_FINDINGS_MAX } from "./limits";
import { addUsage, callJson, callWriter } from "./model";
import { addedBullets, applyEditorChanges, bulletLists, citedFacts, draftView, projectsNotShown } from "./moves";
import { fittedPageImages, withPageImages } from "./page-images";
import { REFUSED_WITHOUT, supportCheck, unsupportedIn, withCheck } from "./support";
import { withFixes, writingPass } from "./writing";

export { EDITOR_BROKE_RULE, EDITOR_UNREADABLE };

export type EditorOutput = Extract<Awaited<ReturnType<typeof editorFrom>>, { output: unknown }>["output"];

const UNREADABLE_EDITOR =
	"The reply must be one JSON object with visual, problems, seen, findings, rewrites, swap, projects, requirements and changed, in the shape asked for.";

/** The page text with each page's start marked, as the editor reads it. */
export const markedPages = (pages: readonly string[]) =>
	pages.map((text, index) => `=== Page ${index + 1} of ${pages.length} ===\n${text.trim()}`).join("\n\n");

const RATING_ORDER = editorRatingSchema.options;

/**
 * The facts a pass over the page reads: the facts the page states always go, so every bullet's facts are there to
 * rewrite it from; then the others that fit the budget, the most related to the posting first, for a project swap or
 * a missing number.
 */
export function pageFacts(setup: SetupOutput, draft: Draft, budget: number, posting: string) {
	const onPage = citedFacts(draft);
	return [
		...setup.facts.filter((fact) => onPage.has(fact.id)),
		...withinBudget(
			setup.facts.filter((fact) => !onPage.has(fact.id)),
			budget,
			(fact) => fact.text,
			posting,
		).kept,
	].map(({ id, text, category, group }) => ({ id, text, category, ...(group ? { group } : {}) }));
}

async function editorFrom(
	{ run, signal }: StepContext,
	inputs: {
		setup: SetupOutput;
		draftStep: DraftOutput;
		fit: FitOutput;
		mechanical: MechanicalOutput;
	},
) {
	const { setup, draftStep, fit, mechanical } = inputs;
	const { base, resumeRules: rules } = setup;
	const limits = await careerService.aiLimits(run.userId);
	const posting = setup.posting.text.slice(0, limits.buildPostingChars);
	const facts = pageFacts(setup, fit.draft, limits.buildFactChars, posting);
	const { length, pageBreaks, boldBullets, contact, links, emDash } = fit.measure.checks;
	const message = {
		posting: { title: setup.role, company: setup.company, text: posting },
		pages: markedPages(fit.pageText),
		measure: {
			pass: fit.measure.pass,
			pageCount: length.pageCount,
			pageTarget: length.targetPages,
			fills: length.fills,
			minLastPageFill: length.minLastPageFill,
			lengthAccepted: fit.lengthAccepted === true,
			pageBreaks,
			boldBullets: boldBullets.pass,
			contact: contact.pass,
			links: links.pass,
			emDash: emDash.pass,
		},
		mechanical: {
			unnamed: mechanical.unnamed ?? [],
			gaps: mechanical.gaps,
			lexicalMisses: mechanical.lexicalMisses,
		},
		draft: draftView(fit.draft, base),
		projectsNotShown: projectsNotShown(fit.draft, base),
		facts,
		requirements: draftStep.targeting.requirements.map((requirement, n) => ({ n, ...requirement })),
		projects: draftStep.targeting.projects,
		rules: {
			notes: rules.notes,
			wordCaps: rules.wordCaps,
			rejectedClaims: rules.rejectedClaims,
			approvedWordings: rules.approvedWordings,
		},
		findingsMax: EDITOR_FINDINGS_MAX,
	};
	const reply = await callWriter({
		userId: run.userId,
		system: buildEditorSystemPrompt,
		...withPageImages(await fittedPageImages({ run, signal }, setup, fit), (images) =>
			JSON.stringify({ ...message, images }),
		),
		signal,
		lineup: runWriters(setup.lineup, run.modelOverrides),
	});
	if ("pause" in reply) return reply;

	let parsed: ReturnType<typeof callJson<typeof buildEditorReplySchema>>;
	try {
		parsed = callJson(buildEditorReplySchema, reply.text);
	} catch {
		throw new RetryBuildError(`${EDITOR_UNREADABLE} ${UNREADABLE_EDITOR}`);
	}
	const applied = applyEditorChanges(fit.draft, parsed);
	const gated = (changes: typeof applied) =>
		changes.refusals.length
			? changes.refusals
			: claimGate(changes.draft, {
					base,
					// Every fact setup read, as the fit steps give it: what the editor was sent only limits what it can cite.
					facts: setup.facts,
					rules,
					title: setup.role,
					lane: draftStep.targeting.primaryLane,
				});
	const refusals = gated(applied);
	if (refusals.length) throw new StepFailed(gateFailure(refusals, EDITOR_BROKE_RULE));

	// The writing pass reads what the editor wrote and the bullets `fit_draft` added, which no pass has read yet.
	const before = new Map(bulletLists(fit.draft).flatMap((list) => list.bullets.map(({ id, text }) => [id, text])));
	const swappedIn = applied.draft.projects.find((item) => item.id === applied.swap?.in.id)?.bullets ?? [];
	const seen = new Set([...applied.rewrites.map((rewrite) => rewrite.bulletId), ...swappedIn.map(({ id }) => id)]);
	const added = addedBullets(draftStep.draft, applied.draft).filter((bullet) => !seen.has(bullet.id));
	const max = DRAFT_TEXT_MAX.bullet;
	const texts = [
		...applied.rewrites.map(({ bulletId, text }) => ({ id: bulletId, text, max, was: before.get(bulletId) })),
		...[...swappedIn, ...added].map(({ id, text }) => ({ id, text, max })),
	];
	const pass = await writingPass({
		texts,
		posting: setup.posting.text,
		rules,
		writtenBy: reply.writtenBy,
		userId: run.userId,
		signal,
	});
	const fixed = withFixes(pass, texts, applied, (textOf) => {
		const { swap } = applied;
		const result = applyEditorChanges(fit.draft, {
			rewrites: [
				...applied.rewrites.map((rewrite) => ({ ...rewrite, text: textOf(rewrite.bulletId, rewrite.text) })),
				// A fix to a bullet the editor left alone is one more rewrite, citing what the bullet cited.
				...added.flatMap(({ id, text, factIds }) =>
					textOf(id, text) === text ? [] : [{ bulletId: id, text: textOf(id, text), factIds }],
				),
			],
			swap: swap && {
				...swap,
				in: {
					...swap.in,
					bullets: swap.in.bullets.map((bullet, index) => ({
						...bullet,
						text: textOf(swappedIn[index]?.id ?? "", bullet.text),
					})),
				},
			},
		});
		return { result, refusals: gated(result) };
	});

	// Every rewrite and every bullet of the project swapped in, as they now read, against the facts they cite. What the
	// facts don't support is dropped: the bullet as it was, checked by an earlier step, stays.
	const swapped = fixed.result.draft.projects.find((item) => item.id === fixed.result.swap?.in.id)?.bullets ?? [];
	const sentences = [
		...fixed.result.rewrites.map(({ bulletId, text, factIds }) => ({
			id: bulletId,
			text,
			factIds,
			was: before.get(bulletId),
		})),
		...swapped,
	].map((bullet) => ({ ...bullet, kind: "bullet" as const }));
	const check = await supportCheck({
		sentences,
		facts: setup.facts,
		setup,
		writtenBy: reply.writtenBy,
		run,
		signal,
	});
	const dropped = unsupportedIn(sentences, check);
	const unswapped = swapped.some((bullet) => check.unsupported.has(bullet.id));
	let supported = fixed.result;
	if (dropped.length) {
		supported = applyEditorChanges(fit.draft, {
			rewrites: fixed.result.rewrites.filter((rewrite) => !check.unsupported.has(rewrite.bulletId)),
			swap: unswapped ? null : fixed.result.swap,
		});
		const [refused] = gated(supported);
		if (refused) {
			// The changes only passed together, so none of them stays.
			const why = `${REFUSED_WITHOUT}: ${refused.rule}`;
			dropped.push(...sentences.filter(({ id }) => !check.unsupported.has(id)).map(({ text }) => ({ text, why })));
			supported = applyEditorChanges(fit.draft, { rewrites: [], swap: null });
		}
	}
	const { draft, rewrites, swap } = supported;

	const rows = draftStep.targeting.requirements.length;
	return {
		output: {
			draft,
			// From the draft itself, not the reply's word: only what was applied counts.
			changed: !sameOutput(draft, fit.draft),
			visual: parsed.visual,
			problems: parsed.problems,
			// Pages sent as text alone were seen as text, whatever the reply says.
			seen: reply.seenImages ? parsed.seen : ("text" as const),
			...(reply.seenImages === undefined ? {} : { seenImages: reply.seenImages }),
			findings: [...parsed.findings]
				.sort((a, b) => RATING_ORDER.indexOf(a.rating) - RATING_ORDER.indexOf(b.rating))
				.slice(0, EDITOR_FINDINGS_MAX),
			rewrites,
			swap,
			// The editor described the page with all its changes on it: what it said doesn't hold once one was dropped.
			projects: fixed.result.swap && !swap ? [] : parsed.projects,
			requirements: dropped.length ? [] : parsed.requirements.filter((row) => row.n < rows),
			gaps: parsed.gaps,
			...(fixed.writing ? { writing: fixed.writing } : {}),
			...(sentences.length ? { support: { ...withCheck(sentences.length, check), dropped } } : {}),
			operationIds: [reply.operationId, ...fixed.operationIds],
			writtenBy: reply.writtenBy,
		},
		model: reply.writtenBy.model,
		usage: addUsage(addUsage(reply.usage, fixed.usage), check.usage),
	};
}

/**
 * The editor pass, once, before the first review round: a page check of the fitted pages, findings, whole-bullet
 * rewrites and at most one project swap, checked by the claim gate, then the AI-writing pass over them and over the
 * bullets `fit_draft` added, then the support check, which drops what the facts don't support. A refusal of the
 * editor's changes fails the run; a failed page check doesn't (`fit_editor` makes a try for it), and neither does an
 * editor that read the pages as text.
 */
export const editor = (context: StepContext): Promise<StepResult> =>
	editorFrom(context, {
		setup: context.inputs.setup as SetupOutput,
		draftStep: context.inputs.draft as DraftOutput,
		fit: context.inputs.fit_draft as FitOutput,
		mechanical: context.inputs.mechanical_draft as MechanicalOutput,
	});
