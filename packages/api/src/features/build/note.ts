import type { AnswersOutput } from "./answers";
import type { DraftOutput, SetupOutput } from "./draft";
import type { EditorOutput } from "./editor";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import type { WrittenBy } from "./model";
import type { ReviewOutput } from "./reviews";
import type { HeadlineReplaced, SummaryReplaced, Support } from "./support";
import type { Skipped, TriagedFinding, TriageOutput } from "./triage";
import type { Writing } from "./writing";
import { markdownText } from "@reactive-resume/resume/markdown";
import { dayKey } from "@reactive-resume/schema/applications/recorded-day";
import { escapeRegex } from "@reactive-resume/utils/string";
import { cutText } from "../ai/tolerant";
import { sameOutput } from "../runs/procedure";
import { percent, unchanged } from "./errors";
import { NOTE_FACT_CHARS, NOTE_FACT_WORDS, NOTE_FACTS_UNEXPLAINED, NOTE_QUESTION_CHARS } from "./limits";
import { missingFrom } from "./mechanical";
import { citedFacts } from "./moves";

/**
 * The saved outputs the note is written from, by step key. Later steps add theirs; a step that hasn't run yet adds
 * nothing, and its sections are left out.
 */
export type NoteOutputs = {
	setup: SetupOutput;
	draft: DraftOutput;
	fit_draft?: FitOutput | null;
	mechanical_draft?: MechanicalOutput | null;
	editor?: EditorOutput | null;
	fit_editor?: FitOutput | null;
	mechanical_editor?: MechanicalOutput | null;
	review_1?: ReviewOutput | null;
	triage_1?: TriageOutput | Skipped | null;
	fit_triage?: FitOutput | Skipped | null;
	mechanical_triage?: MechanicalOutput | Skipped | null;
	review_2?: ReviewOutput | Skipped | null;
	answers?: AnswersOutput | Skipped | null;
};

/** A step's output when it did something: null when it hasn't run or was skipped. */
const ran = <T extends object>(output: T | Skipped | null | undefined): T | null =>
	output && !("skipped" in output) ? output : null;

/** Fit steps can reuse the preceding fit, including its credits, without making a request. */
function credits(outputs: NoteOutputs) {
	const lines: string[] = [];
	const add = (step: string, by?: WrittenBy | WrittenBy[]) => {
		if (!by) return;
		const writers = Array.isArray(by) ? by : [by];
		const names = writers.map(({ model, fellBackFrom }) =>
			[model, ...fellBackFrom.map(({ connection }) => `after ${connection.model} hit its limit`)].join(", "),
		);
		if (names.length) lines.push(`- ${step}: ${[...new Set(names)].join(", ")}`);
	};
	add("Draft", outputs.draft.writtenBy);
	add("Fit draft", outputs.fit_draft?.writtenBy);
	add("Editor", outputs.editor?.writtenBy);
	if (!sameOutput(outputs.fit_editor, outputs.fit_draft)) add("Fit after editing", outputs.fit_editor?.writtenBy);
	add("Triage", ran(outputs.triage_1)?.writtenBy);
	const fit = ran(outputs.fit_triage);
	if (fit && !sameOutput(fit, outputs.fit_editor)) add("Fit after triage", fit.writtenBy);
	add("Application answers", ran(outputs.answers)?.writtenBy);
	add(
		"Support check",
		supportSteps(outputs).flatMap(([, support]) => support.checkedBy),
	);
	return lines;
}

/** A table cell: one line, with its pipes escaped. */
const cell = (text: string) => text.replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|") || " ";
const row = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]) =>
	[row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

/** A fact in the note: its first words in quotes, never its id. */
function factName(id: string, { facts }: Pick<SetupOutput, "facts">) {
	const fact = facts.find((entry) => entry.id === id);
	if (!fact) return "a fact no longer listed";
	const text = markdownText(fact.text).trim().replace(/\s+/g, " ");
	const name = cutText(text.split(" ", NOTE_FACT_WORDS).join(" "), NOTE_FACT_CHARS);
	return `"${name}${name === text ? "" : "\u2026"}"`;
}
const evidence = (factIds: readonly string[], setup: SetupOutput) =>
	factIds.map((id) => factName(id, setup)).join("; ") || "none";

/** The day a moment fell on for the person, on the clock setup saved: the note is written twice and must read the same. */
const dayOf = (at: string, setup: Pick<SetupOutput, "timezone">) => dayKey(at, setup.timezone ?? "UTC");

/** Text a model or a step wrote, for a person to read: each known fact id as the fact's first words, each raw time as its day. */
export function readable(text: string, setup: Pick<SetupOutput, "facts" | "timezone">) {
	const known = setup.facts.map((fact) => escapeRegex(fact.id)).join("|");
	const named = known
		? text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${known})(?![\\p{L}\\p{N}])`, "gu"), (id) =>
				// It can land in a table cell.
				factName(id, setup).replaceAll("|", "\\|"),
			)
		: text;
	return named.replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (at) =>
		Number.isNaN(Date.parse(at)) ? at : dayOf(at, setup),
	);
}

const STATUS = { met: "met", "not-met": "not met", unknown: "unknown" } as const;
const list = (items: readonly string[]) => items.join(", ") || "none";
/** A count with its noun, singular for one. */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The mechanical checks of the latest fit: the ATS checks, the posting's terms, real gaps and lexical misses. */
function mechanicalSection(checks: MechanicalOutput) {
	const { ats, jobMatch } = checks;
	return [
		"## Mechanical checks",
		[
			"error" in ats
				? `- ATS checks: could not run (${ats.error}).`
				: `- ATS checks: score ${ats.score} (${count(ats.counts.error ?? 0, "error", "errors")}, ${count(ats.counts.warning ?? 0, "warning", "warnings")}, ${count(ats.counts.info ?? 0, "note", "notes")})${ats.ignored ? `; ${ats.ignored} the resume ignores left out` : ""}.`,
			"error" in jobMatch
				? `- Job match: could not run (${jobMatch.error}).`
				: `- Job match: ${jobMatch.matched} of ${jobMatch.total} posting terms (${percent.format(jobMatch.coverage)} weighted).`,
			`- Real gaps (not on the page): ${list(checks.gaps)}.`,
			`- Lexical misses (on the page, the matcher missed them): ${list(checks.lexicalMisses)}.`,
		].join("\n"),
	];
}

const moved = (fit: FitOutput) => {
	const removed = fit.moves.filter((move) => "remove" in move).length;
	return `${count(removed, "bullet", "bullets")} removed and ${fit.moves.length - removed} added in ${count(fit.tries, "try", "tries")}`;
};

/** The editor's page check: how it read the pages, what it saw, and the length of the pages as they are now. */
function pageCheckSection(
	editor: EditorOutput,
	fits: { draft: FitOutput | null | undefined; editor: FitOutput | null | undefined; triage: FitOutput | null },
) {
	const latest = fits.triage ?? fits.editor ?? fits.draft;
	const length = latest?.measure.checks.length;
	return [
		"## Page check",
		`**${editor.seen === "images" ? "The pages were seen as images." : "The pages were read as text."}** Result: ${editor.visual}.`,
		editor.problems.map((problem) => `- ${problem}`).join("\n"),
		length
			? `**Length:** ${count(length.pageCount, "page", "pages")} for a target of ${length.targetPages}, the last page ${percent.format(length.lastPageFill)} full.`
			: "",
		latest?.baseText?.length
			? [
					"**Left as your base resume has it:**",
					...latest.baseText.map((text) => `- ${text}`),
					"",
					"A build doesn't change this text. To change it, edit the base resume.",
				].join("\n")
			: "",
		[
			fits.draft ? `**Fit of the draft:** ${moved(fits.draft)}.` : "",
			// The editor changed nothing and passed the pages: fit_editor's output is fit_draft's, and nothing moved again.
			fits.editor && !sameOutput(fits.editor, fits.draft) ? `**Fit after the editor:** ${moved(fits.editor)}.` : "",
			fits.triage && !sameOutput(fits.triage, fits.editor) ? `**Fit after triage:** ${moved(fits.triage)}.` : "",
		]
			.filter(Boolean)
			.join("\n"),
	];
}

/** The editor's findings, rewrites and project check, each bullet shown by its text on the page the editor read. */
function editorSection(editor: EditorOutput, setup: SetupOutput, read: FitOutput | null | undefined) {
	const projectName = (id: string) => setup.base.sections.projects.items.find((item) => item.id === id)?.name ?? id;
	const bullets = new Map(
		[
			...(read?.draft.experience.flatMap((item) => [...item.bullets, ...item.roles.flatMap((role) => role.bullets)]) ??
				[]),
			...(read?.draft.projects.flatMap((item) => item.bullets) ?? []),
		].map((bullet) => [bullet.id, bullet.text]),
	);
	const bulletText = (id: string | null) => (id ? (bullets.get(id) ?? id) : "");
	return [
		"## Editor pass",
		editor.findings.length
			? table(
					["Rating", "Bullet", "Finding"],
					editor.findings.map((finding) => [finding.rating, bulletText(finding.bulletId), finding.finding]),
				)
			: "No findings.",
		editor.rewrites.length
			? [
					"**Rewrites:**",
					...editor.rewrites.map((rewrite) => `- "${bulletText(rewrite.bulletId)}" now reads "${rewrite.text}"`),
				].join("\n")
			: "**Rewrites:** none.",
		editor.swap
			? `**Project swap:** "${projectName(editor.swap.out)}" out, "${editor.swap.in.name ?? projectName(editor.swap.in.id)}" in. ${editor.swap.why}`.trim()
			: "**Project swap:** none.",
		editor.projects.length
			? [
					"**Projects checked:**",
					...editor.projects.map(
						(project) => `- ${project.name}: ${project.onPage ? "on the page" : "left off"}. ${project.why}`,
					),
				].join("\n")
			: "",
		editor.gaps.length ? ["**Open questions:**", ...editor.gaps.map((gap) => `- ${gap}`)].join("\n") : "",
		editor.changed ? "" : "The editor changed nothing.",
	];
}

/** The AI-writing pass: one line per step that ran it, then each text it left as written and why. */
function writingSection(outputs: NoteOutputs) {
	const fits = { editor: outputs.fit_editor, triage: ran(outputs.fit_triage) };
	const answers = ran(outputs.answers);
	const steps: [string, Writing | undefined][] = [
		["Draft", outputs.draft.writing],
		["Editor", outputs.editor?.writing],
		["Fit after editing", fits.editor?.writing],
		["Triage", ran(outputs.triage_1)?.writing],
		// A triage that changed nothing hands on fit_editor's output, its scores included.
		["Fit after triage", sameOutput(fits.triage, fits.editor) ? undefined : fits.triage?.writing],
		["Application answers", answers?.writing],
	];
	// An answer is named by its question: its text is on the Apply tab.
	const questions = new Map(answers?.answers.map((answer) => [answer.id, shortQuestion(answer.question)]));
	const lines = steps.flatMap(([step, writing]) => {
		if (!writing) return [];
		const { texts, error } = writing;
		if (error) return [`- ${step}: the pass could not run (${error}).`];
		const highest = (when: "before" | "after") => Math.round(Math.max(0, ...texts.map((text) => text[when].score)));
		return [
			`- ${step}: ${count(texts.length, "text", "texts")} read, ${texts.filter((text) => text.flagged).length} flagged, ${texts.filter((text) => text.changed).length} rewritten. Highest score ${highest("before")} before, ${highest("after")} after.`,
			...texts
				.filter((text) => text.flagged && !text.changed)
				.map(({ id, text, refusal, left }) => {
					const reason = (refusal ?? left ?? "").replace(/\s+/g, " ").replace(/[.\s]+$/, "");
					const question = writing === answers?.writing ? questions.get(id) : undefined;
					return question
						? `- Left as written: the answer to "${question}" (${reason}).`
						: `- Left as written: "${text}" (${reason}).`;
				}),
		];
	});
	return lines.length ? ["## AI-writing pass", lines.join("\n")] : null;
}

/** Each step's support check, in order; a fit step that handed on the fit before it isn't counted twice. */
function supportSteps(outputs: NoteOutputs): [string, Support][] {
	const { fit_draft: fitDraft, fit_editor: fitEditor } = outputs;
	const triage = ran(outputs.triage_1);
	const fitTriage = ran(outputs.fit_triage);
	const steps: [string, Support | undefined][] = [
		["Draft", outputs.draft.support],
		["Fit draft", fitDraft?.support],
		["Editor", outputs.editor?.support],
		["Fit after editing", sameOutput(fitEditor, fitDraft) ? undefined : fitEditor?.support],
		["Triage", triage?.support],
		["Fit after triage", sameOutput(fitTriage, fitEditor) ? undefined : fitTriage?.support],
	];
	return steps.flatMap(([step, support]) => (support ? [[step, support]] : []));
}

const HEADLINE_FROM: Record<HeadlineReplaced["from"], string> = {
	rules: "the build uses the one your resume rules fix",
	base: "the build uses the base resume's",
	title: "the build uses a job title from the base resume",
	none: "it is empty, because the build can't use a headline or a job title of the base resume",
};
/** The draft's own text that the build replaced, and why. */
const refusedText = ({ was, why }: { was: string; why: string }) =>
	`${was.trim() ? `The draft's, "${was.replace(/\s+/g, " ").trim()}", was refused: ` : ""}${sentence(why)}`;
/** The line for a headline the build replaced, and why. */
const headlineLine = ({ now, from, ...refused }: HeadlineReplaced) =>
	`- Headline replaced: ${HEADLINE_FROM[from]}${now && `, "${now}"`}. ${refusedText(refused)}`;
/** The same for a summary, which only the base resume's own ever replaces. */
const summaryLine = (refused: SummaryReplaced) => `- Summary replaced: the base resume's. ${refusedText(refused)}`;

/** The support check: one line per step, and a replaced headline and summary. */
function supportSection(outputs: NoteOutputs) {
	const steps = supportSteps(outputs);
	if (!steps.length) return null;
	const lines = steps.map(([step, support]) => {
		if (support.error && !support.checked)
			return `- ${step}: the sentences were not checked against their facts (${support.error}).`;
		const did =
			step === "Draft"
				? `${support.rewritten.length} rewritten, ${support.leftOff.length} left off`
				: `${support.dropped.length} dropped`;
		const unread = support.unchecked
			? ` ${support.unchecked} more not checked against their facts (${support.error}).`
			: support.error
				? ` One more check could not run (${support.error}).`
				: "";
		return `- ${step}: ${count(support.checked, "sentence", "sentences")} checked, ${did}.${unread}`;
	});
	const { headline, summary } = outputs.draft.support ?? {};
	if (headline) lines.push(headlineLine(headline));
	if (summary) lines.push(summaryLine(summary));
	return ["## Support check", lines.join("\n")];
}

/** The blind review round, by its number in the note: one row per reviewer. */
function reviewsSection(review: ReviewOutput, round: number) {
	// No column when no images were sent, as in every build before they were.
	const images = review.reviewers.some((reviewer) => reviewer.seenImages !== undefined);
	const seen = (reviewer: ReviewOutput["reviewers"][number]) =>
		images ? [reviewer.seenImages ? "seen as images" : "read as text"] : [];
	return [
		`## Reviews (round ${round})`,
		review.reviewOnly ? "Review only: nothing triages this round." : "",
		table(
			["Reviewer", "Model", "Fit", "Interview", ...(images ? ["Pages"] : [])],
			review.reviewers.map((reviewer) =>
				reviewer.status === "ran"
					? [
							reviewer.letter,
							reviewer.answeredModel ?? reviewer.model,
							`${reviewer.fit}%`,
							reviewer.verdict ?? "",
							...seen(reviewer),
						]
					: [
							reviewer.letter,
							reviewer.model,
							"",
							`No review (${reviewer.status}): ${reviewer.reason ?? ""}`,
							...(images ? [""] : []),
						],
			),
		),
	];
}

const DONE: Record<TriagedFinding["done"], string> = {
	fixed: "fixed",
	"verified-wrong": "verified as wrong",
	"one-reviewer": "one reviewer only",
	gap: "gap",
	padding: "rejected as padding",
	"scanning-risk": "scanning risk",
	"no-edit": "not edited",
};
const KIND = { shared: "shared", "one-reviewer": "one reviewer", "rule-break": "rule break" } as const;

/** Triage's findings with what was done and why, the edits it asked for that weren't applied, and what changed. */
function triageBlocks(triage: TriageOutput | Skipped) {
	if ("skipped" in triage) return ["**Changed after review:** nothing."];
	return [
		triage.findings.length
			? table(
					["Finding", "Raised by", "Kind", "Done", "Why"],
					triage.findings.map((finding) => [
						finding.finding,
						list(finding.letters),
						KIND[finding.kind],
						DONE[finding.done],
						finding.why,
					]),
				)
			: "Triage found nothing to sort.",
		triage.dropped.length
			? [
					"**Edits not applied:**",
					...triage.dropped.map((edit) => `- "${edit.text}" (finding ${edit.finding}): ${edit.reason}.`),
				].join("\n")
			: "",
		triage.changed
			? ["**Changed after review:**", ...triage.edits.map((edit) => `- ${edit.change}`)].join("\n")
			: "**Changed after review:** nothing.",
	];
}

/** One line, cut to what finds the question on the form. */
function shortQuestion(question: string) {
	const line = question.replace(/\s+/g, " ").trim();
	return line.length > NOTE_QUESTION_CHARS ? `${cutText(line, NOTE_QUESTION_CHARS)}\u2026` : line;
}
const sentence = (text: string) => `${text.replace(/\s+/g, " ").replace(/[.\s]+$/, "")}.`;

/** The header's line on the application form: what was drafted, or why nothing was. */
function formLine(answers: AnswersOutput | Skipped | null | undefined) {
	if (!answers) return [];
	const reason = "skipped" in answers ? answers.skipped : answers.reason;
	if (reason) return [`- **Form:** no answers drafted: ${sentence(reason)}`];
	const { fields, answers: drafted, left } = answers as AnswersOutput;
	return [
		`- **Form:** ${count(fields, "field", "fields")}, ${count(drafted.length, "answer", "answers")} drafted for the Apply tab. Left for you: ${left.length}.`,
	];
}

/** The questions drafted, with their facts, and those left for the user. The answers themselves are on the Apply tab. */
function answersSection({ answers, left }: AnswersOutput, setup: SetupOutput) {
	if (!answers.length && !left.length) return null;
	return [
		"## Application answers",
		answers
			.map(({ question, factIds }) => `- "${shortQuestion(question)}" (facts: ${evidence(factIds, setup)})`)
			.join("\n"),
		answers.length ? "An answer you already had for the same question was kept." : "",
		left.length
			? [
					"**Left for you:**",
					...left.map(({ question, why }) => `- "${shortQuestion(question)}": ${sentence(why)}`),
				].join("\n")
			: "",
	];
}

/** The note's line for a resume the last fit left shorter than its length, or none. */
function shortLine(outputs: NoteOutputs) {
	const latest = ran(outputs.fit_triage) ?? outputs.fit_editor ?? outputs.fit_draft;
	if (!latest?.lengthAccepted) return [];
	const { pageCount, targetPages, lastPageFill } = latest.measure.checks.length;
	return [
		`- **Short of its length:** ${count(pageCount, "page", "pages")} for a target of ${targetPages}, the last page ${percent.format(lastPageFill)} full. No other switched-on fact fits an entry on the page. Add facts in Knowledge and the next build has more to use.`,
	];
}

/** Triage's fit once it counts: its resume is only staged until round 2, and a build that stops before then leaves the copy without it. */
function reviewedFit(outputs: NoteOutputs) {
	const triage = ran(outputs.fit_triage);
	return triage?.candidate && !ran(outputs.review_2) ? null : triage;
}

/** The keyword map's rows: whether the final page says each term, or the writer's own word before a page is rendered. */
function keywordRows(outputs: NoteOutputs, writersWord: boolean) {
	const pages = (reviewedFit(outputs) ?? outputs.fit_editor ?? outputs.fit_draft)?.pageText;
	const missing = pages && !writersWord ? missingFrom(pages) : null;
	return outputs.draft.targeting.keywords.map(({ term, wording, present }) => {
		const onPage = missing ? !missing(term).length : present;
		return [term, wording, onPage ? "yes" : present ? "in other words" : "no"];
	});
}

/** The facts the resume's bullets cite, as the last finished step left it, and whether a fit step may have moved more. */
function factsOnPage(outputs: NoteOutputs) {
	const { draft, fit_draft: fitDraft, editor, fit_editor: fitEditor } = outputs;
	const last: Pick<FitOutput, "draft" | "printedFacts"> =
		reviewedFit(outputs) ?? fitEditor ?? (editor?.changed ? editor : (fitDraft ?? draft));
	return {
		onPage: new Set(last.printedFacts ?? citedFacts(last.draft)),
		// A fit step writes each try to the copy, and one that fails saves nothing here.
		unfinished: editor ? !fitEditor : !fitDraft,
	};
}

/** The shared facts on the page, and those off it: each one with the writer's reason, then the others up to a cap. */
function factLists(outputs: NoteOutputs) {
	const { setup } = outputs;
	const { leftOff } = outputs.draft.targeting;
	const { onPage, unfinished } = factsOnPage(outputs);
	// A run drafted before the reasons were per fact saved one text about many facts, which can't be split.
	const reasons = new Map((Array.isArray(leftOff) ? leftOff : []).map(({ factId, why }) => [factId, why.trim()]));
	const names = (ids: readonly string[]) => evidence(ids, setup);
	const ids = setup.facts.map((fact) => fact.id);
	const off = ids.filter((id) => !onPage.has(id));
	const explained = off.filter((id) => reasons.get(id));
	const rest = off.filter((id) => !reasons.get(id));
	// The ones a later step took off the page first: the draft gave no reason for those.
	const drafted = citedFacts(outputs.draft.draft);
	const ordered = [...rest.filter((id) => drafted.has(id)), ...rest.filter((id) => !drafted.has(id))];
	const more = rest.length - NOTE_FACTS_UNEXPLAINED;
	const unexplained = `${names(ordered.slice(0, NOTE_FACTS_UNEXPLAINED))}${more > 0 ? `; and ${more} more` : ""}`;
	return [
		`**On the page:** ${names(ids.filter((id) => onPage.has(id)))}`,
		explained.length
			? [
					"**Left off:**",
					...explained.map((id) => `- ${factName(id, setup)}: ${sentence(reasons.get(id) ?? "")}`),
					...(rest.length ? [`- No reason given: ${unexplained}`] : []),
				].join("\n")
			: `**Left off:** ${unexplained}`,
		unfinished
			? "The step that fits the resume to its length didn't finish, so the resume may hold other facts than these two lists say."
			: "",
	];
}

/**
 * Lead with the delivery summary once the review is in. Keep the evidence, checks and editor's findings below. The
 * build's review rounds count from `firstRound`, whatever numbers their saved rows have among the application's.
 * `writersWord` takes the keyword map as the writer filled it in, as notes did before the page was checked for it.
 */
export function composeTargetingNote(outputs: NoteOutputs, firstRound = 1, writersWord = false) {
	const { setup, draft, editor } = outputs;
	const { targeting, leftOut } = draft;
	// The editor's look at the page updates the requirement table's "on the page" column.
	const onPageNow = new Map(editor?.requirements.map((row) => [row.n, row.onPage]));
	const checks = targeting.preferenceChecks;
	const unknown = checks.filter((check) => check.status === "unknown").map((check) => check.check);
	const { savedAt, readAt } = setup.posting;
	const posting = `# Targeting note: ${setup.role} at ${setup.company}

- **Posting:** ${setup.sourceUrl ?? "pasted into the application"}`;
	const header = [
		`- **Posting saved:** ${savedAt ? dayOf(savedAt, setup) : `read ${dayOf(readAt, setup)}`}`,
		...(setup.card.source || setup.card.foundBy
			? [
					`- **Source:** ${[setup.card.source, setup.card.foundBy && `found by ${setup.card.foundBy}`].filter(Boolean).join(", ")}`,
				]
			: []),
		...formLine(outputs.answers),
		`- **Classification:** ${targeting.classification}. ${targeting.classificationWhy}`,
		`- **Primary lane:** ${targeting.primaryLane ?? "none"}`,
		...(targeting.secondaryLane ? [`- **Secondary lane:** ${targeting.secondaryLane}`] : []),
		...shortLine(outputs),
		...targeting.postingConcerns.map((concern) => `- Hey, note this: ${concern}`),
		...checks
			.filter((check) => check.status === "not-met")
			.map((check) => `- Hey, note this: ${check.check} is not met${check.note ? `. ${check.note}` : "."}`),
		// A check is unknown when the posting is silent or when the person set no preference: the table says which.
		...(unknown.length ? [`- Not checked, because the posting or your preferences don't say: ${list(unknown)}.`] : []),
	];

	const recruiter = `**Worth asking the recruiter:** ${targeting.recruiterQuestion ?? "nothing for now."}`;
	const summary: string[][] = [];
	const sections = [
		["## The role", targeting.role],
		[
			"## Three central requirements",
			table(
				["Requirement", "Evidence", "Scope", "Coverage"],
				targeting.centralRequirements.map((entry) => [
					entry.requirement,
					evidence(entry.factIds, setup),
					entry.scope,
					entry.coverage,
				]),
			),
		],
		[
			"## Requirement table",
			table(
				["Requirement", "Origin", "In Knowledge", "Evidence", "Resume wording", "On the page"],
				targeting.requirements.map((entry, n) => [
					entry.requirement,
					entry.origin,
					entry.knowledge,
					evidence(entry.factIds, setup),
					entry.wording,
					onPageNow.get(n) ?? entry.onPage,
				]),
			),
			table(
				["Preference check", "Status", "Note"],
				checks.map((check) => [check.check, STATUS[check.status], check.note]),
			),
			outputs.review_2 ? "" : recruiter,
		],
		["## Keyword map", table(["Posting term", "Resume wording", "Present"], keywordRows(outputs, writersWord))],
		[
			"## Selection and fit",
			...factLists(outputs),
			...(leftOut.facts || leftOut.stories
				? [
						`Left out by the AI limits, as the least related to the posting: facts ${leftOut.facts}, stories ${leftOut.stories}.`,
					]
				: []),
			"### Projects",
			targeting.projects
				.map((project) => `- ${project.name}: ${project.onPage ? "on the page" : "left off"}. ${project.why}`)
				.join("\n") || "No projects in Knowledge.",
		],
		[
			"## Gaps",
			[
				...targeting.gaps.map((gap) => `- ${gap}`),
				...(draft.support?.leftOff ?? []).map(
					({ text, why }) => `- Left off, its facts don't support it: "${text}" (${why})`,
				),
			].join("\n") || "None.",
		],
	];
	const support = supportSection(outputs);
	if (support) sections.push(support);
	const mechanical = ran(outputs.mechanical_triage) ?? outputs.mechanical_editor ?? outputs.mechanical_draft;
	if (mechanical) sections.push(mechanicalSection(mechanical));
	if (editor) {
		sections.push(
			pageCheckSection(editor, {
				draft: outputs.fit_draft,
				editor: outputs.fit_editor,
				triage: ran(outputs.fit_triage),
			}),
		);
		sections.push(editorSection(editor, setup, outputs.fit_draft));
	}
	const writing = writingSection(outputs);
	if (writing) sections.push(writing);
	const first = outputs.review_1;
	if (first) {
		const second = outputs.review_2;
		const triage = outputs.triage_1;
		const rounds = [[...reviewsSection(first, firstRound), ...(triage ? triageBlocks(triage) : [])]];
		const reviewed = ran(second);
		if (reviewed) rounds.push(reviewsSection(reviewed, firstRound + 1));
		// Why the reviews stopped, once the last review step ran: by the condition met, never a rule's name.
		const stopped = reviewed
			? `round ${firstRound + 1} reviewed the changed resume`
			: second && "skipped" in second
				? second.skipped === unchanged(first.round)
					? unchanged(firstRound)
					: second.skipped
				: null;
		if (stopped) rounds.at(-1)?.push(`**Why the reviews stopped:** ${stopped}.`);
		(second ? summary : sections).push(...rounds);
	}

	const drafted = ran(outputs.answers);
	const application = drafted && answersSection(drafted, setup);
	if (application) summary.push(application);

	const authors = credits(outputs);
	if (authors.length) summary.push(["## Written by", authors.join("\n")]);
	if (outputs.review_2) summary.push([recruiter]);
	sections.unshift(...summary);
	const rest = [header.join("\n"), ...sections.map((blocks) => blocks.filter(Boolean).join("\n\n"))].join("\n\n");
	// The posting's link stays as the application has it.
	return `${posting}\n${readable(rest, setup)}\n`;
}
