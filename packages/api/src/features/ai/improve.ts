import type { ModelCallOptions } from "./request-limits";
import { z } from "zod";
import { improveSystemPrompt, improveUserPromptTemplate } from "@reactive-resume/ai/prompts";
import { isHighSurrogate } from "@reactive-resume/utils/text";
import { inertMarkers } from "./data-block";
import { generateJson } from "./generate-json";
import { IMPROVE_CONTEXT_BEFORE_SHARE, IMPROVE_CONTEXT_CHARS, IMPROVE_FIELD_CHARS, IMPROVE_LINE_CHARS } from "./limits";
import { getModel } from "./service";

const REQUESTS = {
	verb: "Stronger verb",
	result: "Add a result",
	shorter: "Make it shorter",
	posting: "Tie to the posting",
	warmer: "Warmer",
} as const;

export const improveInputSchema = z.object({
	aiProviderId: z.string().optional(),
	line: z.string().trim().min(1).max(IMPROVE_LINE_CHARS),
	action: z.enum(["verb", "result", "shorter", "posting", "warmer", "custom"]),
	/** The user's own words: what to change for "Ask for something else…", or the result itself for "Add a result". */
	request: z.string().trim().max(500).optional(),
	/** Where the line sits, e.g. "Description · Fieldnote". */
	where: z.string().trim().max(200).default(""),
	context: z.string().max(IMPROVE_FIELD_CHARS).default(""),
	/** The application whose job posting "Tie to the posting" works from (a cover letter's linked application). */
	applicationId: z.string().optional(),
});

type ImproveInput = z.infer<typeof improveInputSchema> & { posting?: string | undefined };

export const improveOutputSchema = z.object({
	text: z
		.string()
		.transform((text) => text.replace(/\s+/g, " ").trim())
		.pipe(z.string().min(1)),
	why: z.string().catch(""),
	addsFacts: z.boolean().catch(true),
});

export type ImproveOutput = z.infer<typeof improveOutputSchema>;

type ImproveServiceInput = ImproveInput & {
	usage: Parameters<typeof getModel>[0]["usage"];
	signal?: AbortSignal | undefined;
	provider: Parameters<typeof getModel>[0]["provider"];
	model: string;
	apiKey: string;
	baseURL: string;
	reasoning?: Parameters<typeof getModel>[0]["reasoning"];
	contextTokens?: Parameters<typeof getModel>[0]["contextTokens"];
};

export function contextAround(context: string, line: string, max = IMPROVE_CONTEXT_CHARS): string {
	if (context.length <= max) return context;
	const at = Math.max(0, context.indexOf(line));
	const length = Math.min(line.length, max);
	const start = Math.min(
		Math.max(0, at - Math.floor((max - length) * IMPROVE_CONTEXT_BEFORE_SHARE)),
		context.length - max,
	);
	let from = start;
	let to = start + max;
	if (from > 0) {
		const newline = context.indexOf("\n", from);
		if (newline !== -1 && newline < at) from = newline + 1;
	}
	if (to < context.length) {
		const newline = context.lastIndexOf("\n", to - 1);
		if (newline >= at + length) to = newline;
	}
	// A hard cut between the two halves of a character would send malformed Unicode.
	if (isHighSurrogate(context.charCodeAt(from - 1))) from++;
	if (isHighSurrogate(context.charCodeAt(to - 1))) to--;
	return context.slice(from, to);
}

export function buildUserPrompt(input: ImproveInput): string {
	const request =
		input.action === "custom"
			? `Something else: ${input.request || "Improve it."}`
			: input.action === "result" && input.request
				? `${REQUESTS.result}. The user says the result was: ${input.request}`
				: REQUESTS[input.action];
	const values: Record<string, string> = {
		REQUEST: request,
		WHERE: input.where || "Not given",
		LINE: inertMarkers(input.line),
		CONTEXT: inertMarkers(contextAround(input.context, input.line) || "None"),
		POSTING: inertMarkers(input.posting || "None"),
	};

	// One pass, so text in the line that looks like a placeholder stays as it is.
	return improveUserPromptTemplate.replace(
		/\{\{([A-Z_]+)\}\}/g,
		(placeholder, name: string) => values[name] ?? placeholder,
	);
}

/** One suggested rewrite of one line. Nothing is written: the user replaces the line or keeps theirs. */
export function improveLine(input: ImproveServiceInput, options?: ModelCallOptions): Promise<ImproveOutput> {
	return generateJson(
		getModel(input),
		{ system: improveSystemPrompt, prompt: buildUserPrompt(input) },
		improveOutputSchema,
		options,
	);
}
