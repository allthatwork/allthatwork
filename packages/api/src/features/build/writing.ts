import type { ModelCall, WrittenBy } from "./model";
import type { WritingLabel } from "@reactive-resume/ai/writing-check";
import type { Refusal } from "@reactive-resume/resume/claim-gate";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { buildWritingSystemPrompt } from "@reactive-resume/ai/prompts";
import { checkWriting, sentences, wordingsIn } from "@reactive-resume/ai/writing-check";
import { linksIn, numberKey, numbersIn, PLACEHOLDERS } from "@reactive-resume/resume/claim-gate";
import { buildWritingReplySchema } from "@reactive-resume/schema/build";
import { careerService } from "../career/service";
import { WRITING_PASS_SCORE } from "./limits";
import { CallTimedOut, callJson, callWriter } from "./model";
import { sameWords } from "./moves";

/**
 * The AI-writing pass over what a build step wrote: code scores each text, the connection that wrote them fixes the
 * flagged ones in one call, and a fix is kept only when it changed nothing but wording. It never fails or pauses the
 * step: whatever goes wrong, the texts stay as they were written.
 */

export type WritingText = {
	id: string;
	text: string;
	/** The most characters the field holds. */
	max: number;
	/** The bullet this text replaces: a fix that puts those words back would undo the edit. */
	was?: string | undefined;
};

type Scored = { score: number; label: WritingLabel };

export type WritingResult = {
	id: string;
	/** The text after the pass: the fix when one was kept, else the original. */
	text: string;
	before: Scored;
	after: Scored;
	/** Whether the check flagged it, so it needed a fix. */
	flagged: boolean;
	changed: boolean;
	/** Why a pattern stays, in the writer's words or the build's. */
	left: string | null;
	/** Why its fix wasn't kept. */
	refusal: string | null;
};

/** What a step saves of its pass, for the note. `texts` is empty when the check itself broke. */
export type Writing = { texts: WritingResult[]; error: string | null };
export type WritingPass = Writing & { operationIds: string[]; usage: RunUsage };

export const WRITING_LIMITED = "the AI provider is at its limit";
export const WRITING_TIMED_OUT = "the AI didn't finish in time";
export const WRITING_UNREADABLE = "the writer's reply couldn't be read";
export const WRITING_CALL_FAILED = "the AI request failed";
export const WRITING_OTHER_MODEL = "the connection answered with another model than the one that wrote them";
export const WRITING_CHECK_FAILED = "the wording check failed";
const NO_FIX = "the writer sent no fix for it";
const SAME_TEXT = "the writer left it as it was";
const ONLY_SCORED = "added to fit the pages, so it was scored and not rewritten";

type Sources = { posting: string; rules: ResumeRules };

const checked = (text: string, { posting, rules }: Sources) =>
	checkWriting(text, { ignore: { posting, approvedWordings: rules.approvedWordings } });
const scored = ({ score, label }: Scored): Scored => ({ score, label });

/** Each text with its score, before any fix. */
function scoreTexts(texts: readonly Pick<WritingText, "id" | "text">[], sources: Sources) {
	return texts.map(({ id, text }) => {
		const check = checked(text, sources);
		const flagged = check.flagged || check.score >= WRITING_PASS_SCORE;
		const result: WritingResult = {
			id,
			text,
			before: scored(check),
			after: scored(check),
			flagged,
			changed: false,
			left: null,
			refusal: null,
		};
		return { result, patterns: check.hits };
	});
}

/** A word that is a name wherever it stands: with a digit, `+` or `#` in it, or a dot between letters (`Node.js`). */
const WHOLE_NAME = /[\p{N}+#]|\p{L}\.\p{L}/u;
const INNER_CAPITAL = /[\p{L}\p{N}]\P{Z}*\p{Lu}/u;
const CAPITALIZED = /^\P{L}*\p{Lu}/u;

/**
 * The names in a text, as they're spelled: a word with a digit or an inner capital, or a capitalized word that doesn't
 * start a sentence. A joined word ("Scikit-learn", "CI/CD") is one name. Quotes, brackets, closing punctuation and a
 * possessive aren't part of one. A capitalized word right before the break may be an abbreviation or a name with its
 * own mark ("Prof. Chen", "Yahoo! Finance"), so the word after it counts too, as does a first word in `known`.
 */
export function namesIn(text: string, known: ReadonlySet<string> = new Set()) {
	const names: string[] = [];
	let previous = "";
	for (const sentence of sentences(text.normalize("NFKC"))) {
		let starts = !CAPITALIZED.test(previous);
		for (const raw of sentence.text.split(/[\s\u2014]+/u)) {
			const word = raw
				.replace(/^["'“”‘’([{,;:!?*]+/u, "")
				.replace(/["'“”‘’)\]}.,;:!?*]+$/u, "")
				.replace(/['’]s$/u, "");
			if (!/[\p{L}\p{N}]/u.test(word)) continue;
			const [first = "", ...joined] = word.split(/[-\u2010-\u2013/&]/u);
			if (
				WHOLE_NAME.test(word) ||
				INNER_CAPITAL.test(first) ||
				joined.some((part) => CAPITALIZED.test(part) || INNER_CAPITAL.test(part)) ||
				(CAPITALIZED.test(first) && (!starts || known.has(word) || known.has(first)))
			)
				names.push(word);
			starts = false;
			previous = word;
		}
		if (/\n\s*$/u.test(sentence.text)) previous = "";
	}
	return names;
}

/** The names these texts hold, without the words they also write in lower case ("Build" in a heading). */
function knownNames(texts: readonly string[]) {
	const common = new Set(texts.flatMap((text) => text.match(/(?<![\p{L}\p{N}])\p{Ll}[\p{L}\p{N}-]*/gu) ?? []));
	return new Set(texts.flatMap((text) => namesIn(text)).filter((name) => !common.has(name.toLowerCase())));
}

/** English words that say an amount or its unit: "$3 million" and "$3 billion" hold the same digits. */
const AMOUNT_WORDS = [
	"zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen",
	"eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?",
	"trillions?|dozens?|half|halves|halved|halving|thirds?|quarters?|quarterly|single|doubl(?:e|ed|es|ing)",
	"tripl(?:e|ed|es|ing)|quadrupl(?:e|ed|es|ing)|once|twice|times|(?:two|three|four|five|ten)fold|percent|percentage|points?",
	"nanoseconds?|microseconds?|milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|decades?|hourly|daily",
	"weekly|monthly|yearly|annually|bytes?|kilobytes?|megabytes?|gigabytes?|terabytes?|petabytes?|dollars?|euros?|pounds?",
	"first|fourth|fifth|sixth|seventh|eighth|ninth|tenth|ns|\u03bcs|ms|sec|secs|min|mins|hr|hrs|bn|mm|kb|mb|gb|tb|pb|[bhkmsx]",
].join("|");
const AMOUNT = new RegExp(`(?<![\\p{L}\\p{N}'’])(?:${AMOUNT_WORDS})(?![\\p{L}\\p{N}])`, "giu");
const amountWordsIn = (text: string) => (text.normalize("NFKC").match(AMOUNT) ?? []).map((word) => word.toLowerCase());

/** The same items in the same order: "from 40 to 20" isn't "from 20 to 40". */
const sameList = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
/** The same items, each as many times, in any order. */
const sameItems = (a: readonly string[], b: readonly string[]) =>
	JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** Why a fix can't replace its text: it may change wording and nothing else. Null keeps it. */
function refusalOf(
	{ text, max, was }: WritingText,
	fix: string,
	{ before, after, rules, known }: { before: number; after: number; rules: ResumeRules; known: ReadonlySet<string> },
) {
	if (!/[\p{L}\p{N}]/u.test(fix)) return "the fix was empty";
	if (fix.length > max) return "the fix was too long";
	if (fix.includes("\u2014")) return "the fix had an em dash";
	if (PLACEHOLDERS.some((pattern) => pattern.test(fix))) return "the fix had a placeholder";
	if (was !== undefined && sameWords(was, fix)) return "the fix undid the edit";
	if (!sameItems(linksIn(text), linksIn(fix))) return "the fix changed a link";
	if (!sameList(numbersIn(text).map(numberKey), numbersIn(fix).map(numberKey))) return "the fix changed a number";
	if (!sameList(amountWordsIn(text), amountWordsIn(fix))) return "the fix changed an amount";
	if (!sameItems(namesIn(text, known), namesIn(fix, known))) return "the fix changed a name";
	const kept = new Set(wordingsIn(fix, rules.approvedWordings));
	if (!wordingsIn(text, rules.approvedWordings).every((wording) => kept.has(wording)))
		return "the fix changed an approved wording";
	if (after >= before) return "the fix read no better";
	return null;
}

/** Sends the prompt to the model that wrote the texts and returns the reply's text. */
type WriteFix = (prompt: { system: string; prompt: string }) => Promise<string>;

/**
 * Scores the texts and has the flagged ones fixed in one call to the connection that wrote them, with no fallback: a
 * second model would be a second writer. With nothing flagged no model is called. Only an aborted signal is thrown on.
 * The ids must be unique. A caller outside a build passes `write`, which makes the call its own way.
 */
export async function writingPass({
	texts,
	posting,
	rules,
	writtenBy,
	kind,
	addedRules,
	write,
	userId,
	signal,
}: Sources & {
	texts: readonly WritingText[];
	userId: string;
	signal: AbortSignal;
} & (
		| {
				/** The connection that wrote the texts and the model it answered as. */
				writtenBy: Pick<WrittenBy, "connection" | "model">;
				kind?: ModelCall["kind"];
				/** Rules for texts that aren't resume lines, after the pass's own. */
				addedRules?: string;
				write?: undefined;
		  }
		| { write: WriteFix; writtenBy?: undefined; kind?: undefined; addedRules?: undefined }
	)): Promise<WritingPass> {
	const pass: WritingPass = { texts: [], error: null, operationIds: [], usage: {} };
	// What the pass was doing, so a failure says what broke and never repeats a provider's own words.
	let failure = WRITING_CHECK_FAILED;
	try {
		const scores = scoreTexts(texts, { posting, rules });
		pass.texts = scores.map(({ result }) => result);
		const flagged = scores.filter(({ result }) => result.flagged);
		if (!flagged.length) return pass;

		failure = WRITING_CALL_FAILED;
		const limits = await careerService.aiLimits(userId);
		const maxOf = new Map(texts.map(({ id, max }) => [id, max]));
		const message = {
			texts: flagged.map(({ result: { id, text }, patterns }) => ({ id, text, patterns, max: maxOf.get(id) })),
			posting: posting.slice(0, limits.buildPostingChars),
			rules: { approvedWordings: rules.approvedWordings, rejectedClaims: rules.rejectedClaims },
		};
		const prompt = JSON.stringify(message);
		let replied: string;
		if (write) {
			replied = await write({ system: buildWritingSystemPrompt, prompt });
			signal.throwIfAborted();
		} else {
			const reply = await callWriter({
				userId,
				system: [buildWritingSystemPrompt, addedRules].filter(Boolean).join("\n\n"),
				content: [{ type: "text", text: prompt }],
				signal,
				kind,
				lineup: { writer: writtenBy.connection, fallbacks: [] },
			});
			signal.throwIfAborted();
			if ("pause" in reply) return { ...pass, error: WRITING_LIMITED };
			pass.operationIds.push(reply.operationId);
			pass.usage = reply.usage;

			// A connection that routes to several models can answer with another one, and the reviewers must not share it.
			if (reply.answeredModel !== writtenBy.model) return { ...pass, error: WRITING_OTHER_MODEL };
			replied = reply.text;
		}

		failure = WRITING_UNREADABLE;
		const fixes = new Map(callJson(buildWritingReplySchema, replied).texts.map((fix) => [fix.id, fix]));

		failure = WRITING_CHECK_FAILED;
		const known = knownNames([posting, ...texts.map(({ text }) => text)]);
		pass.texts = texts.map((text, index): WritingResult => {
			const result = pass.texts[index] as WritingResult;
			if (!result.flagged) return result;
			const fix = fixes.get(text.id);
			if (!fix) return { ...result, left: NO_FIX };
			const left = fix.left || null;
			if (sameWords(fix.text, text.text)) return { ...result, left: left ?? SAME_TEXT };
			const after = checked(fix.text, { posting, rules });
			const refusal = refusalOf(text, fix.text, {
				before: result.before.score,
				after: after.score,
				rules,
				known,
			});
			return refusal
				? { ...result, left, refusal }
				: { ...result, text: fix.text, after: scored(after), changed: true, left };
		});
		return pass;
	} catch (error) {
		if (signal.aborted) throw error;
		return { ...pass, error: error instanceof CallTimedOut ? WRITING_TIMED_OUT : failure };
	}
}

/** The texts with their scores and no fix, for bullets added to pages that are already fitted. No model is called. */
export function scoreOnly(texts: readonly Pick<WritingText, "id" | "text">[], sources: Sources): Writing {
	try {
		const results = scoreTexts(texts, sources).map(({ result }) => result);
		return {
			texts: results.map((result) => (result.flagged ? { ...result, left: ONLY_SCORED } : result)),
			error: null,
		};
	} catch {
		return { texts: [], error: WRITING_CHECK_FAILED };
	}
}

/** The field a step saves: nothing when there was nothing to read. */
export const savedWriting = ({ texts, error }: Writing): { writing?: Writing } =>
	texts.length || error ? { writing: { texts, error } } : {};

/**
 * What the step wrote with the kept fixes in it. `build` makes it from each text by id and runs the claim gate on it;
 * when the gate refuses it, every fix of the step is dropped and `passed`, which the gate let through, stays.
 */
export function withFixes<T>(
	pass: WritingPass,
	texts: readonly WritingText[],
	passed: T,
	build: (textOf: (id: string, original: string) => string) => { result: T; refusals: readonly Refusal[] },
): { result: T } & Pick<WritingPass, "operationIds" | "usage"> & { writing?: Writing } {
	const { operationIds, usage } = pass;
	if (!pass.texts.some((text) => text.changed)) return { result: passed, operationIds, usage, ...savedWriting(pass) };
	const fixed = new Map(pass.texts.map(({ id, text }) => [id, text]));
	const { result, refusals } = build((id, original) => fixed.get(id) ?? original);
	const [refused] = refusals;
	if (!refused) return { result, operationIds, usage, ...savedWriting(pass) };
	const originals = new Map(texts.map(({ id, text }) => [id, text]));
	const dropped = pass.texts.map((text) =>
		text.changed
			? {
					...text,
					text: originals.get(text.id) ?? text.text,
					after: text.before,
					changed: false,
					refusal: `the claim gate refused the step's fixes: ${refused.rule}`,
				}
			: text,
	);
	return { result: passed, operationIds, usage, ...savedWriting({ texts: dropped, error: pass.error }) };
}
