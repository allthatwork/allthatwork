import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import { lintResumeForAts } from "@reactive-resume/resume/ats";
import { matchJobDescription, surfaceFormsOf } from "@reactive-resume/resume/ats-pdf";
import { applyDraft, UNSPACED } from "@reactive-resume/resume/build-draft";
import { buildMarkdown } from "@reactive-resume/resume/markdown";
import { escapeRegex } from "@reactive-resume/utils/string";
import { WORD_BASE_MIN } from "./limits";

type Checks = ReturnType<typeof mechanicalChecks>;
/** A run saved before the checks read the keyword map has no `unnamed`: none are known. */
export type MechanicalOutput = Omit<Checks, "unnamed"> & Partial<Pick<Checks, "unnamed">>;
type Keywords = DraftOutput["targeting"]["keywords"];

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

/** Words that only join a term's others: a page can say the rest without them. */
const JOINING = new Set(
	"a an as at both by e.g either etc for from i.e in including into like of on such the to using via well with".split(
		" ",
	),
);
const plain = (text: string) => text.normalize("NFKC").replace(/[\u2010-\u2015\u2212]/g, "-");

/** Whether the alias list knows the word as a skill, whose name takes no verb ending: "reacted" isn't React. */
const isSkill = (word: string) => surfaceFormsOf(word.toLowerCase()).length > 1;

/** The word and its singular. An ending is in lower case: "VMs" is "VM", but "HTTPS" isn't "HTTP" nor "iOS" "IO". */
function singulars(word: string) {
	const lower = word.toLowerCase();
	const forms: string[] = [];
	if (word.endsWith("ies")) forms.push(lower.replace(/ies$/, "y"));
	if (/(?:[sxz]|ch|sh)es$/.test(word)) forms.push(lower.replace(/es$/, ""));
	if (word.endsWith("s")) forms.push(lower.slice(0, -1));
	return [lower, ...forms.filter((form) => form.length >= WORD_BASE_MIN || /^\p{Lu}{2}s$/u.test(word))];
}

/** The word without the endings of a plural or a verb: "alerting", "alerted", "alerts" and "alert" share "alert". */
function baseForms(word: string) {
	const lower = word.toLowerCase();
	const forms: string[] = [];
	if (word.endsWith("ied")) forms.push(lower.replace(/ied$/, "y"));
	const stem = lower.replace(/(?:ing|ed)$/, "");
	if (stem !== lower && /[aeiouy]/.test(stem)) forms.push(stem, `${stem}e`, stem.replace(/(.)\1$/, "$1"));
	return [...singulars(word), ...forms.filter((form) => form.length >= WORD_BASE_MIN)];
}

/**
 * A posting's term as the things it names: "monitoring, logging, and alerting" is three, "Terraform and/or Ansible" is
 * two, "CI/CD" is one.
 */
const partsOf = (term: string) =>
	term
		.replace(/[^\s,;()]+/g, (word) =>
			word.split("/").reduce((left, right) => {
				const last = left.split(",").at(-1);
				return `${left}${isSkill(`${last}/${right}`) ? "/" : ","}${right}`;
			}),
		)
		.split(/[,;()\u3001\u30fb]|(?<![^\s,;()])(?:and|or|&)(?![^\s,;()])/i)
		.map((part) => part.trim())
		.filter((part) => /[\p{L}\p{N}]/u.test(part));

/**
 * Reads the page once, and gives for a posting's term the parts whose words aren't all on it: none when the page says
 * the term. A word is there in another spelling of the same skill, or with another ending ("alerts" for "alerting"), but
 * not as part of another word ("Java" in "JavaScript").
 */
export function missingFrom(pageText: readonly string[]) {
	const page = plain(pageText.join("\n"));
	const spaced = page.replaceAll("-", " ");
	const words = (page.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []).flatMap((word) => [
		word,
		word.replaceAll("-", ""),
		...word.split("-"),
	]);
	const onPageAs = { skill: new Set(words.flatMap(singulars)), word: new Set(words.flatMap(baseForms)) };
	// Punctuation stays in, so that two words count as next to each other only when nothing stands between them.
	const inOrder = (spaced.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? []).map((word) => new Set(baseForms(word)));
	const says = (text: string) =>
		surfaceFormsOf(text.toLowerCase()).some((form) =>
			UNSPACED.test(form) ? page.toLowerCase().includes(form) : onPage(form.replaceAll("-", " "), spaced),
		);
	/** Whether the page has a hyphenated word as separate ones, with any ending: "post mortem" for "post-mortems". */
	const saysPieces = (word: string) => {
		const pieces = word.split("-").map(baseForms);
		return inOrder.some((_, at) => pieces.every((forms, i) => forms.some((form) => inOrder[at + i]?.has(form))));
	};
	const saysWord = (word: string) =>
		says(word) ||
		(isSkill(word)
			? singulars(word).some((form) => onPageAs.skill.has(form))
			: [word, word.replaceAll("-", "")].flatMap(baseForms).some((form) => onPageAs.word.has(form)) ||
				(word.includes("-") && saysPieces(word)));
	const saysPart = (part: string) => {
		if (says(part)) return true;
		// "on call" and "at scale" mean something only whole; the words after them count with any ending.
		const [whole = ""] = part.match(/^(?:at|in|on)\s+(?:(?:an?|the)\s+)?\S+/i) ?? [];
		if (whole && !says(whole)) return false;
		return part
			.slice(whole.length)
			.split(/\s+/)
			.map((word) => word.replace(/^[^\p{L}\p{N}.]+|[^\p{L}\p{N}+#]+$/gu, ""))
			.filter((word) => word && !JOINING.has(word.toLowerCase()))
			.every(saysWord);
	};
	return (term: string) => {
		const text = plain(term).trim();
		return says(text) ? [] : partsOf(text).filter((part) => !saysPart(part));
	};
}

/**
 * The deterministic checks on the fitted copy: the editor's ATS checks (`lintResumeForAts`, ignoring what the resume
 * ignores) and the posting's terms (`matchJobDescription`, without the terms hidden on the resume). Each missing term
 * is a lexical miss when the page text has it as a whole term (the matcher missed it) and a gap otherwise.
 * `unnamed` holds the keyword map's terms the writer called present whose words aren't all on the page. Saves nothing on
 * the resume, and never throws: a check that can't run is recorded as such.
 */
export function mechanicalChecks(setup: SetupOutput, fit: FitOutput, keywords: Keywords) {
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
	} catch {
		ats = { error: "ATS unavailable." };
	}

	const page = fit.pageText.join("\n");
	const hidden = new Set(data.metadata.check?.hiddenTerms ?? []);
	const missing = missingFrom(fit.pageText);
	const unnamed = keywords
		.filter((entry) => entry.present)
		.map(({ term, wording }) => ({
			term,
			missing: missing(term).filter((part) => !surfaceFormsOf(part.toLowerCase()).some((form) => hidden.has(form))),
			wording,
		}))
		.filter((entry) => entry.missing.length);
	const gaps: string[] = [];
	const lexicalMisses: string[] = [];
	let jobMatch: { total: number; matched: number; coverage: number } | { error: string };
	try {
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
	} catch {
		jobMatch = { error: "Job match unavailable." };
	}
	return { ats, jobMatch, gaps, lexicalMisses, unnamed };
}

/** The mechanical checks after a fit step: notes for the person and the editor, never a reason to stop the run. */
export const mechanical =
	(fitKey: "fit_draft" | "fit_editor") =>
	(context: StepContext): Promise<StepResult> =>
		Promise.resolve({
			output: mechanicalChecks(
				context.inputs.setup as SetupOutput,
				context.inputs[fitKey] as FitOutput,
				(context.inputs.draft as DraftOutput).targeting.keywords,
			),
		});
