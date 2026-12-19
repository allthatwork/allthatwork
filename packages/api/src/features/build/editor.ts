import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import type { Draft } from "@reactive-resume/schema/build";
import { buildEditorSystemPrompt } from "@reactive-resume/ai/prompts";
import { claimGate } from "@reactive-resume/resume/claim-gate";
import { buildEditorReplySchema, editorRatingSchema } from "@reactive-resume/schema/build";
import { careerService } from "../career/service";
import { sameOutput, StepFailed } from "../runs/procedure";
import { gateFailure, unreadable, withinBudget } from "./draft";
import { EDITOR_FINDINGS_MAX } from "./limits";
import { callJson, callWriter } from "./model";
import { applyEditorChanges, citedFacts, draftView, projectsNotShown } from "./moves";

export type EditorOutput = Extract<Awaited<ReturnType<typeof editorFrom>>, { output: unknown }>["output"];

export const EDITOR_BROKE_RULE = "The editor broke a rule:";
export const EDITOR_UNREADABLE = "The editor's reply couldn't be read.";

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
	// No page images yet: the editor reads the pages as text, with each page's start marked, and the measurements.
	const images = false;
	const message = {
		posting: { title: setup.role, company: setup.company, text: posting },
		pages: markedPages(fit.pageText),
		images,
		measure: {
			pass: fit.measure.pass,
			pageCount: length.pageCount,
			pageTarget: length.targetPages,
			fills: length.fills,
			minLastPageFill: length.minLastPageFill,
			pageBreaks,
			boldBullets: boldBullets.pass,
			contact: contact.pass,
			links: links.pass,
			emDash: emDash.pass,
		},
		mechanical: { gaps: mechanical.gaps, lexicalMisses: mechanical.lexicalMisses },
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
		content: [{ type: "text", text: JSON.stringify(message) }],
		signal,
		lineup: setup.lineup,
	});
	if ("pause" in reply) return reply;

	let parsed: ReturnType<typeof callJson<typeof buildEditorReplySchema>>;
	try {
		parsed = callJson(buildEditorReplySchema, reply.text);
	} catch (error) {
		// No rule broken, only a reply that can't be read: the runner asks again, up to its tries for a step.
		const { rule, text } = unreadable(error, UNREADABLE_EDITOR);
		throw new Error(`${EDITOR_UNREADABLE} ${rule} ${text}`);
	}
	const applied = applyEditorChanges(fit.draft, parsed);
	const refusals = applied.refusals.length
		? applied.refusals
		: claimGate(applied.draft, {
				base,
				// Every fact setup read, as the fit steps give it: what the editor was sent only limits what it can cite.
				facts: setup.facts,
				rules,
				title: setup.role,
				lane: draftStep.targeting.primaryLane,
			});
	if (refusals.length) throw new StepFailed(gateFailure(refusals, EDITOR_BROKE_RULE));

	const rows = draftStep.targeting.requirements.length;
	return {
		output: {
			draft: applied.draft,
			// From the draft itself, not the reply's word: only what was applied counts.
			changed: !sameOutput(applied.draft, fit.draft),
			visual: parsed.visual,
			problems: parsed.problems,
			// The pages were sent as text alone, so that is how they were seen, whatever the reply says.
			seen: images ? parsed.seen : ("text" as const),
			findings: [...parsed.findings]
				.sort((a, b) => RATING_ORDER.indexOf(a.rating) - RATING_ORDER.indexOf(b.rating))
				.slice(0, EDITOR_FINDINGS_MAX),
			rewrites: applied.rewrites,
			swap: applied.swap,
			projects: parsed.projects,
			requirements: parsed.requirements.filter((row) => row.n < rows),
			gaps: parsed.gaps,
			operationIds: [reply.operationId],
			writtenBy: reply.writtenBy,
		},
		model: reply.writtenBy.model,
		usage: reply.usage,
	};
}

/**
 * The editor pass, once, before the first review round: a page check of the fitted pages, findings, whole-bullet
 * rewrites and at most one project swap, checked by the claim gate. A refusal fails the run; a failed page check
 * doesn't (`fit_editor` makes a try for it), and neither does an editor that read the pages as text.
 */
export const editor = (context: StepContext): Promise<StepResult> =>
	editorFrom(context, {
		setup: context.inputs.setup as SetupOutput,
		draftStep: context.inputs.draft as DraftOutput,
		fit: context.inputs.fit_draft as FitOutput,
		mechanical: context.inputs.mechanical_draft as MechanicalOutput,
	});
