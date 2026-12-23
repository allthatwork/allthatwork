import {
	DIGITS_PER_SCRIPT,
	PERCENT_MAX,
	REVIEW_REASON_LINES,
	REVIEW_REMARK_MAX,
	REVIEW_REMARK_MIN_WORDS,
	REVIEW_SCORE_READING as READING,
} from "./limits";

/**
 * A reviewer's fit and interview verdict, read from the answer itself, ported from Dorel's `review_scores.py`
 * (`parse_review` and its fallback). Every reviewer prompt ends with the two format lines `FIT: <number>%` and
 * `INTERVIEW: yes|no|maybe`; the last of each counts, in any case, with markdown, "~" and spaces around. An answer
 * without them falls back to the first fit percentage stated near the word "fit" (the first number of a range, so
 * "40-45%" is 40) and the first yes, no or maybe stated near "interview" or "schedule".
 */

export type ReviewVerdict = "yes" | "no" | "maybe";
export type ReviewScore = {
	fit: number | null;
	verdict: ReviewVerdict | null;
	/** "format-lines" when both came from the two lines, "fallback" when either came from the prose, else null. */
	from: "format-lines" | "fallback" | null;
};

// Markdown and quote characters a model wraps a label or value in.
const MD = String.raw`[\s*_\x60>#|~"'\u2018\u2019\u201c\u201d\[\]-]*`;
// Any script's decimal digits, as Python's `\d` reads them ("７５", "٧٢").
const NUM = String.raw`(\p{Nd}{1,3}(?:\.\p{Nd}+)?)(?:\s*(?:-|\u2013|\u2014|to)\s*\p{Nd}{1,3}(?:\.\p{Nd}+)?)?`;
// The number ends in % or ends the line, so "Fit: 3 of 5 requirements" is not a FIT line.
const FIT_LINE = new RegExp(String.raw`^${MD}fit${MD}:${MD}${NUM}\s*(?:%|[\s*_.]*$)`, "iu");
const INTERVIEW_LINE = new RegExp(String.raw`^${MD}interview${MD}:${MD}(yes|no|maybe)\b(?!\s*\|)`, "i");
const TEMPLATE = /^.*(?:<number>|\byes\s*\|\s*no\s*\|\s*maybe\b).*$/gim;
// A percentage within a few words of "fit" (or "match score"), either side, on one line.
const FIT_WORD = String.raw`\bfit\b|\bmatch(?:\s+(?:score|percentage))?[\s*_]*:`;
const FIT_NEAR = new RegExp(
	String.raw`(?:${FIT_WORD})[^%\n.]{0,70}?${NUM}\s*%|(?<![\p{Nd}.])${NUM}\s*%[\s*_]*(?:[a-z]+\s+){0,2}fit\b`,
	"iu",
);
const PERCENT = new RegExp(String.raw`(?<![\p{Nd}.])${NUM}\s*%`, "u");

// Where an interview answer starts: "Would I schedule an interview? Yes...", "Interview: ...", "Decision: YES, ...".
const QUESTION = /\b(?:would|will)\s+(?:i|you|we)\s+(?:schedule|interview|book|advance|move)\b[^?\n]*\?/gi;
const LABEL = new RegExp(
	String.raw`(?:^|(?<=[\s*_|#>.(]))(?:(?:overall|final|my|the)\s+)?` +
		String.raw`(?:interview(?:\s+(?:decision|recommendation|verdict|call)|\s+for\s+[^:?\n]{1,40}?)?` +
		String.raw`|schedule(?:\s+an?)?(?:\s+interview)?|verdict|decision|recommendation)` +
		String.raw`[\s*_]*(?::|\?(?=[\s*_|]))`,
	"gi",
);
const CUE = /interview|schedul|verdict|decision/i;
// Clauses: split at sentence ends, semicolons and en or em dashes.
const CLAUSE = /[^.!?;\u2013\u2014\n]+[.!?;]?/g;

const MAYBE =
	/^(?:maybe|possibly|perhaps|borderline|conditional(?:ly)?|tentative(?:ly)?|on the fence|it depends|depends|undecided|unsure|not sure)\b/;
const SOFTENER =
	/^(?:probably|likely|leaning(?:\s+towards?)?|lean|strong|firm|clear|cautious|hesitant|reluctant|qualified|soft|definite|a|an)\b[\s,:]*/;
const WORD = /^(yes|yeah|yep|absolutely|definitely|certainly|no|nope|not|pass)\b(.{0,12})/;
const FIRST_PERSON =
	/\b(?:i|we)(?:\s*'d|\s+would|\s+will)(?<neg>\s+not|n't)?\s+(?:\w+\s+){0,2}?(?<verb>schedule|interview|book|take|do|advance|move|forward|send|put|recommend|bring|invite|seek|consider|be open|be interested|be willing|pass|hold|decline|reject|skip)\b/;

const lines = (text: string) => text.split(/\r\n|\r|\n/);

/** Python's `str.strip(chars)`. */
const strip = (text: string, chars: string) => {
	let start = 0;
	let end = text.length;
	while (start < end && chars.includes(text.charAt(start))) start++;
	while (end > start && chars.includes(text.charAt(end - 1))) end--;
	return text.slice(start, end);
};

/** Lower case, curly quotes made straight, markdown and table characters dropped. */
const clean = (text: string) =>
	strip(
		text
			.replace(/[\u2018\u2019]/g, "'")
			.replace(/[*_`#|>]+/g, " ")
			.replace(/\s+/g, " "),
		" \t-\u2013\u2014:",
	).toLowerCase();

/** A digit of any script as its value: each script's digits run 0 to 9 in Unicode, so it counts from its run's start. */
function asciiDigits(text: string) {
	return text.replace(/\p{Nd}/gu, (digit) => {
		const point = digit.codePointAt(0) ?? 0;
		let start = point;
		while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
		return String((point - start) % DIGITS_PER_SCRIPT);
	});
}

/**
 * "72" is 72, "62.6" rounds to 63; null when it isn't a percentage, "100.4" included, before any rounding. `fraction`
 * (a FIT line without "%"): a decimal of 1 or less is a fraction, so "FIT: 0.72" is 72.
 */
function percentOf(text: string, fraction = false) {
	const written = asciiDigits(text);
	let value = Number(written);
	if (fraction && written.includes(".") && value <= 1) value *= PERCENT_MAX;
	return Number.isFinite(value) && value <= PERCENT_MAX ? Math.round(value) : null;
}

/** The decision a cleaned phrase opens with: "yes, a recruiter screen", "probably not", "a cautious yes"; else null. */
function lead(text: string): ReviewVerdict | null {
	let s = strip(text, " \t-\u2013\u2014:,;\"'()");
	s = s.replace(/^(?:my answer is|answer|decision|verdict|recommendation)\s*:?\s*/, "");
	s = s.replace(/^for (?:this|the|a|an) [^:]{0,80}:\s*/, "");
	if (MAYBE.test(s) || /^(?:a\s+)?(?:conditional|tentative|soft)\s+yes\b/.test(s)) return "maybe";
	const hedged = /^(?:probably|likely)\b/.test(s);
	for (let i = 0; i < READING.softeners; i++) s = s.replace(SOFTENER, "");
	const word = WORD.exec(s);
	if (!word) {
		// "Probably a preliminary recruiter screen", "A 30-minute recruiter screen, not a hiring-manager loop yet"
		if (/^(?:[\w-]+\s+){0,4}?(?:screen|screening call|phone call|call)\b/.test(s)) return hedged ? "maybe" : "yes";
		return null;
	}
	const [, said = "", rest = ""] = word;
	if (said === "no" && /^(?:-brainer|\s+(?:doubt|question)\b)/.test(rest)) return "yes";
	if (["no", "nope", "not", "pass"].includes(said) || /^\s+not\b/.test(rest)) return "no";
	return "yes";
}

/** Yes, no or maybe from an answer, looking at its first four clauses; null when it states none. */
function decision(text: string): ReviewVerdict | null {
	for (const clause of (clean(text).match(CLAUSE) ?? []).slice(0, READING.clauses)) {
		const found = lead(clause);
		if (found) return found;
		if (/\bconditional yes\b|\bmaybe pile\b|\bon the fence\b/.test(clause)) return "maybe";
		if (/\bno interview\b|\bnot (?:schedule|interview|advance)\b/.test(clause)) return "no";
		const person = FIRST_PERSON.exec(clause);
		if (person) {
			const verb = person.groups?.verb ?? "";
			if (person.groups?.neg || ["pass", "hold", "decline", "reject", "skip"].includes(verb)) return "no";
			if (["consider", "be open", "be interested", "be willing"].includes(verb) || /\bonly if\b/.test(clause))
				return "maybe";
			return "yes";
		}
	}
	return null;
}

function fallbackFit(text: string) {
	const all = lines(text);
	for (const [i, line] of all.entries()) {
		const near = FIT_NEAR.exec(line);
		if (near) {
			const fit = percentOf(near[1] ?? near[2] ?? "");
			if (fit !== null) return fit;
		}
		// A short "fit" heading with the number on the next line: "## Percentage fit" then "**~58%**".
		if (
			new RegExp(FIT_WORD, "i").test(line) &&
			!/\p{Nd}/u.test(line) &&
			clean(line).split(" ").length <= READING.headingWords
		) {
			const next = all.slice(i + 1, i + 1 + READING.fitLines).find((entry) => clean(entry)) ?? "";
			const percent = PERCENT.exec(next);
			const fit = percent ? percentOf(percent[1] ?? "") : null;
			if (fit !== null) return fit;
		}
	}
	return null;
}

function fallbackVerdict(text: string) {
	const all = lines(text);
	for (const [i, line] of all.entries()) {
		if (!CUE.test(line)) continue;
		for (const match of [...line.matchAll(QUESTION), ...line.matchAll(LABEL)]) {
			let answer = line.slice(match.index + match[0].length);
			// The question is a heading: the answer is on the next text line.
			if (!clean(answer)) answer = all.slice(i + 1, i + 1 + READING.answerLines).find((entry) => clean(entry)) ?? "";
			const verdict = decision(answer);
			if (verdict) return verdict;
		}
	}
	// No labelled answer: the first clause that decides and mentions an interview, or sits on the fit line.
	for (const line of lines(text)) {
		const onFitLine = FIT_NEAR.test(line);
		for (const clause of line.match(CLAUSE) ?? []) {
			if (onFitLine || /interview|schedul|\bscreen/i.test(clause)) {
				const verdict = decision(clause);
				if (verdict) return verdict;
			}
		}
	}
	return null;
}

/** The fit and the verdict an answer gives, and whether the format lines or the prose gave them. */
export function readReviewScore(answer: string): ReviewScore {
	// A copy of the prompt's own template lines ("FIT: <number>%", "INTERVIEW: yes|no|maybe") is not an answer.
	const text = answer.replace(TEMPLATE, "");
	let fit: number | null = null;
	let verdict: ReviewVerdict | null = null;
	for (const line of lines(text)) {
		const fitLine = FIT_LINE.exec(line);
		const value = fitLine ? percentOf(fitLine[1] ?? "", !fitLine[0].includes("%")) : null;
		if (value !== null) fit = value;
		const interview = INTERVIEW_LINE.exec(line);
		if (interview) verdict = (interview[1] ?? "").toLowerCase() as ReviewVerdict;
	}
	if (fit !== null && verdict) return { fit, verdict, from: "format-lines" };
	fit ??= fallbackFit(text);
	verdict ??= fallbackVerdict(text);
	return { fit, verdict, from: fit !== null || verdict ? "fallback" : null };
}

/** One line of an answer as plain text: no list or heading marks, no table bars, no bold. */
const plain = (line: string) =>
	line
		.replace(/^\s*(?:>\s*)*(?:#+\s+|[-*+\u2022]\s+|\p{Nd}+[.)]\s+)?/u, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*`|]+|(?<![\p{L}\p{Nd}])_+|_+(?![\p{L}\p{Nd}])/gu, " ")
		.replace(/\s+/g, " ")
		.replace(/ (?=[.,;:!?])/g, "")
		.replace(/^[\s:\u2013\u2014-]+/, "")
		.trim();

const words = (text: string) => text.split(" ").filter((word) => /\p{L}/u.test(word)).length;
const isHeading = (line: string) => /^\s*(?:>\s*)*#/.test(line);
/** A heading, a line in bold or one that ends in a colon or a question mark: it names what comes below it. */
const isLabel = (line: string) =>
	isHeading(line) || /[:?]$/.test(plain(line)) || /^\s*(?:\*\*|__)[^*_]+(?:\*\*|__)\s*$/.test(line);
/** A fit, or an interview answer with nothing beside it. */
const isScore = (line: string) =>
	FIT_LINE.test(line) || (INTERVIEW_LINE.test(line) && /(?:yes|no|maybe)\W*$/i.test(line));
const asks = (line: string) => line.search(QUESTION) >= 0 || line.search(LABEL) >= 0;
/** A label a reviewer's doubts stand under. */
const DOUBTS =
	/\b(?:why|because|reason(?:s|ing)?|rationale|concerns?|gaps?|weak(?:ness(?:es)?|er)?|risks?|doubts?|missing|lacks?|hesitations?|cons|hold(?:s|ing)? (?:me|it|you) back)\b/i;
/** Small talk an answer may open with. */
const GREETING =
	/^(?:hi|hello|hey|dear|greetings|thanks|thank you|sure|certainly|of course|absolutely|happy to|here(?:'s|\u2019s| is| are))\b/i;
/** A line that says something: not a label, a question, a format line or a fit. */
const says = (line: string) =>
	!isLabel(line) &&
	!isScore(line) &&
	!asks(line) &&
	words(plain(line)) > (FIT_NEAR.test(line) ? READING.headingWords : 1);

/** Table rows as sentences ("Interview: Maybe. The scale is missing"), without their header and rule. */
function untable(all: string[]) {
	const isRow = (line = "") => /^\s*\|.*\|\s*$/.test(line);
	const isRule = (line = "") => isRow(line) && /^[\s|:-]+$/.test(line);
	return all.flatMap((line, i) => {
		if (!isRow(line)) return [line];
		if (isRule(line) || isRule(all[i + 1])) return [];
		const [first = "", ...rest] = line.split("|").map(plain).filter(Boolean);
		return [[/[:?]$/.test(first) ? first : `${first}:`, rest.join(". ")].join(" ")];
	});
}

/** Whole sentences up to `REVIEW_REMARK_MAX`, or the first one cut at a word. */
function shorten(text: string) {
	let kept = "";
	for (const { segment } of new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)) {
		if ((kept + segment).trimEnd().length > REVIEW_REMARK_MAX) break;
		kept += segment;
	}
	if (words(kept) >= REVIEW_REMARK_MIN_WORDS || kept.trimEnd() === text) return kept.trimEnd();
	const cut = text.slice(0, REVIEW_REMARK_MAX);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 1)).replace(/[\s,;:.\u2013\u2014-]+$/, "")}\u2026`;
}

/** The first line that says something from `from` on, past labels a reason stands under, up to any other label. */
function reasonBelow(all: string[], from: number) {
	for (const line of all.slice(from, from + REVIEW_REASON_LINES)) {
		if (says(line)) return plain(line);
		if (isScore(line) || (isLabel(line) && plain(line) && !DOUBTS.test(line))) return null;
	}
	return null;
}

/**
 * What an answer says beside its interview decision, in the reviewer's own words and as one short line: the text after
 * "Would I schedule an interview?", with the reason below it when that is only a yes, no or maybe; else the line that
 * decides; else the first of the reviewer's doubts, or the first line that says something. Never the question itself.
 * Null when the answer is nothing but its scores.
 */
export function readReviewRemark(answer: string): string | null {
	const all = untable(lines(answer.replace(TEMPLATE, "")));
	let bare = "";
	const withReason = (reason: string) => shorten(bare ? `${bare} ${reason}` : reason);
	for (const [i, line] of all.entries()) {
		if (!CUE.test(line) || isScore(line)) continue;
		for (const match of [...line.matchAll(QUESTION), ...line.matchAll(LABEL)]) {
			let at = i;
			let said = plain(line.slice(match.index + match[0].length));
			if (!said) {
				at = all.findIndex((below, j) => j > i && j <= i + READING.answerLines && plain(below));
				if (at < 0 || isScore(all[at] ?? "")) continue;
				said = plain(all[at] ?? "");
			}
			if (!decision(said)) continue;
			if (words(said) > READING.headingWords) return shorten(said);
			bare = `${said.replace(/[\s,;:.\u2013\u2014-]+$/, "")}.`;
			const reason = reasonBelow(all, at + 1);
			if (reason) return withReason(reason);
		}
	}
	const deciding = all.find((line) => says(line) && /interview|schedul|\bscreen/i.test(line) && decision(line));
	if (deciding) return shorten(plain(deciding));
	for (const [i, line] of all.entries()) {
		const doubt = isLabel(line) && DOUBTS.test(line) && reasonBelow(all, i + 1);
		if (doubt) return withReason(doubt);
	}
	const first = all.find((line) => says(line) && !GREETING.test(plain(line)));
	if (first) return withReason(plain(first));
	return words(bare) >= REVIEW_REMARK_MIN_WORDS ? bare : null;
}
