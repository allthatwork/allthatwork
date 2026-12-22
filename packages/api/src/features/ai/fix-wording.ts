import type { LanguageModel } from "ai";
import { sentences } from "@reactive-resume/ai/writing-check";
import { writingPass } from "../build/writing";
import { careerService } from "../career/service";
import { generatePlainText } from "./application-generation";
import { WRITING_FIX_MIN_WORDS_SHARE, WRITING_FIX_RETRIES } from "./limits";
import { isTimeLimit } from "./request-limits";

/** Two or more line ends with nothing between them. Captured, so the text is joined again exactly as it was split. */
const BLANK_LINES = /((?:\r?\n[^\S\r\n]*){2,})/;

/** What differs from the resume lines the pass's own prompt is written for. */
export const DRAFT_RULES = `## These texts

They are the paragraphs of a letter, an answer or a message, not resume text. These win over the rules above:

- Keep the language each text is written in.
- Keep every line break, list marker and formatting mark a text has, where it is.
- Keep every sentence and everything it says. Only the flagged wording changes.
- Use no more words than the text has.`;

const count = (text: string, separator: RegExp) => text.trim().split(separator).length;
/** List markers and headings at the start of a line, and Markdown's marks anywhere. */
const MARKUP = /^[^\S\n]*(?:[-+•‣◦·–]|#+|\d+[.)])(?=\s)|\*+|__|`/gmu;
const markup = (text: string) => (text.match(MARKUP) ?? []).map((mark) => mark.trim()).join(" ");

/**
 * Whether a fix kept what the build's own checks don't look at, since resume lines have none of it: the lines, the
 * formatting and every sentence. A form's limit can be in words, so it has no more of them, and not many fewer.
 */
export function keepsShape(text: string, fix: string) {
	const words = { text: count(text, /\s+/u), fix: count(fix, /\s+/u) };
	return (
		count(fix, /\n/) === count(text, /\n/) &&
		markup(fix) === markup(text) &&
		sentences(fix.trim()).length >= sentences(text.trim()).length &&
		words.fix <= words.text &&
		words.fix >= words.text * WRITING_FIX_MIN_WORDS_SHARE
	);
}

/**
 * A draft with its stock phrases fixed, for text that's sent once and read closely. The model that wrote the draft is
 * asked at most once more, inside the action's own signal. Whatever goes wrong, a time limit included, the draft comes
 * back as it was; only a stop by the user is thrown on.
 */
export async function fixWording({
	text,
	application,
	model,
	userId,
	signal,
}: {
	text: string;
	/** Its words are the posting's: they stay as they are. */
	application: { role: string; company: string; jobDescription: string | null; requirements: string[] } | null;
	/** The draft's own model, so the fix is recorded under the same operation. */
	model: LanguageModel;
	userId: string;
	signal: AbortSignal;
}): Promise<string> {
	const parts = text.split(BLANK_LINES);
	try {
		const { texts } = await writingPass({
			texts: parts.map((part, index) => {
				const paragraph = part.trim();
				return { id: `p${index}`, text: paragraph, max: paragraph.length };
			}),
			posting: application
				? [application.role, application.company, application.jobDescription, ...application.requirements]
						.filter(Boolean)
						.join("\n")
				: "",
			rules: await careerService.resumeRules(userId),
			userId,
			signal,
			write: ({ system, prompt }) =>
				generatePlainText(
					model,
					{ system: `${system}\n\n${DRAFT_RULES}`, prompt },
					{ signal, maxRetries: WRITING_FIX_RETRIES },
				),
		});
		// No texts when the check itself broke.
		return parts
			.map((part, index) => {
				const fixed = texts[index];
				if (!fixed?.changed || !keepsShape(part, fixed.text)) return part;
				// The spaces around the paragraph weren't sent, and stay.
				return part.replace(part.trim(), () => fixed.text);
			})
			.join("");
	} catch (error) {
		if (signal.aborted && !isTimeLimit(signal)) throw error;
		return text;
	}
}
