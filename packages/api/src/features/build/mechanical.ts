import type { StepContext, StepResult } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import { lintResumeForAts } from "@reactive-resume/resume/ats";
import { matchJobDescription, surfaceFormsOf } from "@reactive-resume/resume/ats-pdf";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { buildMarkdown } from "@reactive-resume/resume/markdown";
import { escapeRegex } from "@reactive-resume/utils/string";

export type MechanicalOutput = ReturnType<typeof mechanicalChecks>;

/**
 * A posting term is on the page only as a whole term, in any case and across line breaks: "AI" isn't in "maintain"
 * or "PydanticAI", "Go" isn't in "Google", "Java" isn't in "JavaScript". Ported from Dorel's `on_page`.
 */
export function onPage(term: string, text: string) {
	const words = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return false;
	const pattern = words.map((word) => escapeRegex(word)).join("\\s+");
	return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "u").test(text.toLowerCase());
}

const failure = (error: unknown) => (error instanceof Error && error.message ? error.message : "The check failed.");

/**
 * The deterministic checks on the fitted copy: the editor's ATS checks (`lintResumeForAts`, ignoring what the resume
 * ignores) and the posting's terms (`matchJobDescription`, without the terms hidden on the resume). Each missing term
 * is a lexical miss when the page text has it as a whole term (the matcher missed it) and a gap otherwise. Saves
 * nothing on the resume, and never throws: a check that can't run is recorded as such.
 */
export function mechanicalChecks(setup: SetupOutput, fit: FitOutput) {
	// The copy as the fit step wrote it: the draft on the base, with the copy's own metadata (its ignores and hidden
	// terms among it).
	const data = fit.candidate ?? { ...applyDraft(setup.base, fit.draft), metadata: fit.metadata ?? setup.base.metadata };
	let ats: { score: number; counts: Record<string, number>; findings: unknown[]; ignored: number } | { error: string };
	try {
		const report = lintResumeForAts(data);
		ats = {
			score: report.score,
			counts: report.counts,
			findings: report.findings.map(({ code, severity, key, params }) => ({
				code,
				severity,
				key,
				...(params ? { params } : {}),
			})),
			ignored: report.ignored.length,
		};
	} catch (error) {
		ats = { error: failure(error) };
	}

	const page = fit.pageText.join("\n");
	const gaps: string[] = [];
	const lexicalMisses: string[] = [];
	let jobMatch: { total: number; matched: number; coverage: number } | { error: string };
	try {
		const hidden = new Set(data.metadata.check?.hiddenTerms ?? []);
		const report = matchJobDescription({
			jobDescription: setup.posting.text,
			resumeText: buildMarkdown(data),
			company: setup.company,
			role: setup.role,
		});
		const terms = report.terms.filter((term) => !hidden.has(term.term));
		for (const term of terms.filter((entry) => entry.resumeCount === 0))
			(surfaceFormsOf(term.term).some((form) => onPage(form, page)) ? lexicalMisses : gaps).push(term.term);
		jobMatch = {
			total: terms.length,
			matched: terms.length - gaps.length - lexicalMisses.length,
			coverage: report.weightedCoverage,
		};
	} catch (error) {
		jobMatch = { error: failure(error) };
	}
	return { ats, jobMatch, gaps, lexicalMisses };
}

/** The mechanical checks after a fit step: notes for the person and the editor, never a reason to stop the run. */
export const mechanical =
	(fitKey: "fit_draft" | "fit_editor") =>
	(context: StepContext): Promise<StepResult> =>
		Promise.resolve({
			output: mechanicalChecks(context.inputs.setup as SetupOutput, context.inputs[fitKey] as FitOutput),
		});
