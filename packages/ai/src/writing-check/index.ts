import { numbersIn, PLACEHOLDERS } from "@reactive-resume/resume/claim-gate";
import { escapeRegex } from "@reactive-resume/utils/string";
import { HIT_POINTS, LABEL_FROM, SCALE_WORDS, SCORE_MAX } from "./limits";

/**
 * Finds wording that reads as written by AI and scores it. Pure: no model call, no database, nothing from Node.
 *
 * The word lists are English. A text in another language gets, in practice, only the em dash and placeholder checks.
 */

export type WritingCategory =
	| "stock word"
	| "stock phrase"
	| "contrast"
	| "closing clause"
	| "empty intensifier"
	| "opener"
	| "em dash"
	| "placeholder";
export type WritingHit = { category: WritingCategory; phrase: string };
export type WritingLabel = "clean" | "some patterns" | "many patterns";
export type WritingCheck = {
	/** 0 to 100, higher reads more like AI. */
	score: number;
	label: WritingLabel;
	/** An em dash or a placeholder: wrong whatever the score. */
	flagged: boolean;
	/** In text order. */
	hits: WritingHit[];
};
export type WritingIgnore = {
	/** The posting's text: its own words aren't hits. */
	posting?: string;
	/** Wordings the user approved: nothing inside one is a hit. */
	approvedWordings?: readonly string[];
};

const START = "(?<![\\p{L}\\p{N}_])";
const END = "(?![\\p{L}\\p{N}_])";
const words = (pattern: string) => new RegExp(`${START}(?:${pattern})${END}`, "giu");

// "Utilization" isn't listed: it names a measurement ("CPU utilization").
const STOCK_WORDS = words(
	"leverag(?:e|es|ed|ing)|spearhead(?:s|ed|ing)?|utili[sz](?:e|es|ed|ing)|seamless(?:ly|ness)?|robust(?:ly|ness)?|" +
		"cutting[-\\s]edge|passionate(?:ly)?|delv(?:e|es|ed|ing)|pivotal(?:ly)?|transformative(?:ly)?|holistic(?:ally)?",
);
const STOCK_PHRASES = words(
	"in\\s+today's\\s+fast[-\\s]paced\\s+world|proven\\s+track\\s+record|play(?:s|ed|ing)?\\s+a\\s+crucial\\s+role|" +
		"it(?:'s|\\s+is)\\s+worth\\s+noting",
);
/** Within one sentence; a dot inside a word or a number (`3.5x`) doesn't end it. */
const CONTRAST = words("not\\s+(?:just|only)(?:[^.!?\\n]|[.!?](?=\\S))*?\\sbut");
const CLOSING_CLAUSE = /,\s*(?:ensuring|enabling|showcasing|highlighting|fostering)(?![\p{L}\p{N}_])/giu;
const INTENSIFIER = words("(?:significantly|greatly|substantially|dramatically|vastly)(?:\\s+\\p{L}+)?");
const OPENER = /(?<=^\s*)(?:moreover|furthermore|additionally)(?![\p{L}\p{N}_])/giu;
const EM_DASH = /\u2014/gu;

type Span = { start: number; end: number };

/** Curly quotes and the non-breaking hyphen as their plain forms, one character for one, so positions stay. */
const plain = (text: string) => text.replace(/[\u2018\u2019]/gu, "'").replace(/\u2011/gu, "-");

const spans = (pattern: RegExp, text: string, from = 0): Span[] =>
	[...text.matchAll(pattern)].map((match) => ({
		start: from + match.index,
		end: from + match.index + match[0].length,
	}));

/** Where a text holds a wording: as whole words, in any case, with any spacing. */
function wordingSpans(text: string, wording: string) {
	const pattern = escapeRegex(plain(wording).trim()).replace(/[\s-]+/gu, "[\\s-]+");
	return pattern ? spans(words(pattern), plain(text)) : [];
}

/** Every place a text holds one of the wordings, as the text spells it. */
export const wordingsIn = (text: string, wordings: readonly string[]) =>
	wordings.flatMap((wording) => wordingSpans(text, wording).map(({ start, end }) => text.slice(start, end)));

/** A dot after one of these, or after a single letter (`e.g.`, `U.S.`), doesn't end a sentence. */
const ABBREVIATION =
	/(?<![\p{L}\p{N}])(?:(?:\p{L}\.)*\p{L}|vs|etc|inc|ltd|llc|co|corp|dr|mr|mrs|ms|st|no|approx|jr|sr|dept|prof|bros|incl|esp|est|fig|intl|univ|assn|assoc)$/iu;

/** The text's sentences with where each starts, together the whole text. */
export function sentences(text: string) {
	const found: { start: number; text: string }[] = [];
	let start = 0;
	for (const end of text.matchAll(/[.!?]+["'\u201d\u2019)\]]*\s+|\n+/gu)) {
		const dot = end[0].startsWith(".") && !end[0].includes("\n");
		if (dot && ABBREVIATION.test(text.slice(start, end.index))) continue;
		const next = end.index + end[0].length;
		found.push({ start, text: text.slice(start, next) });
		start = next;
	}
	found.push({ start, text: text.slice(start) });
	return found;
}

type Found = Span & { category: WritingCategory; points: number };

const labelOf = (score: number): WritingLabel =>
	score >= LABEL_FROM.many ? "many patterns" : score >= LABEL_FROM.some ? "some patterns" : "clean";

/** Scores a text for wording that reads as written by AI, and names each phrase that does. */
export function checkWriting(text: string, { ignore = {} }: { ignore?: WritingIgnore } = {}): WritingCheck {
	const { posting = "", approvedWordings = [] } = ignore;
	const read = plain(text);
	const found: Found[] = [];
	const add = (category: WritingCategory, points: number, at: readonly Span[]) =>
		found.push(...at.map((span) => ({ ...span, category, points })));
	// The posting's own words stay, as the posting spells them.
	const own = ({ start, end }: Span) => wordingSpans(posting, read.slice(start, end)).length > 0;
	add(
		"stock word",
		HIT_POINTS.strong,
		spans(STOCK_WORDS, read).filter((span) => !own(span)),
	);
	add(
		"stock phrase",
		HIT_POINTS.strong,
		spans(STOCK_PHRASES, read).filter((span) => !own(span)),
	);
	add("contrast", HIT_POINTS.strong, spans(CONTRAST, read));
	add("closing clause", HIT_POINTS.weak, spans(CLOSING_CLAUSE, read));
	for (const sentence of sentences(read)) {
		add("opener", HIT_POINTS.weak, spans(OPENER, sentence.text, sentence.start));
		// With a number beside it, the intensifier says how much.
		if (!numbersIn(sentence.text).length)
			add("empty intensifier", HIT_POINTS.weak, spans(INTENSIFIER, sentence.text, sentence.start));
	}
	add("em dash", HIT_POINTS.weak, spans(EM_DASH, read));
	const placeholders = PLACEHOLDERS.flatMap((pattern) => spans(new RegExp(pattern.source, `${pattern.flags}g`), read));
	const inside = (span: Span, other: Span) => span !== other && other.start <= span.start && span.end <= other.end;
	// "[TBD]" matches two of the patterns and is one placeholder.
	add(
		"placeholder",
		HIT_POINTS.placeholder,
		placeholders.filter((span) => !placeholders.some((other) => inside(span, other))),
	);

	const approved = approvedWordings.flatMap((wording) => wordingSpans(text, wording));
	const hits = found
		.filter((hit) => !approved.some((wording) => inside(hit, wording)))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const length = text.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
	const points = hits.reduce((sum, hit) => sum + hit.points, 0);
	const score = Math.min(SCORE_MAX, (points * SCALE_WORDS) / Math.max(SCALE_WORDS, length));
	return {
		score,
		label: labelOf(score),
		flagged: hits.some((hit) => hit.category === "em dash" || hit.category === "placeholder"),
		hits: hits.map(({ category, start, end }) => ({ category, phrase: text.slice(start, end) })),
	};
}
