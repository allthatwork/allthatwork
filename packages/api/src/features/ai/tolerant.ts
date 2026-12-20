import z from "zod";
import { isHighSurrogate } from "@reactive-resume/utils/text";
import { WORD_CUT_FROM, WORD_CUT_MIN_SHARE } from "./limits";

type Def = {
	type: string;
	checks?: {
		_zod: {
			def: { check: string; maximum?: number; minimum?: number; value?: unknown; inclusive?: boolean; format?: string };
		};
	}[];
	shape?: Record<string, z.ZodType>;
	element?: z.ZodType;
	innerType?: z.ZodType;
	options?: z.ZodType[];
	in?: z.ZodType;
};

const defOf = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;

export function cutText(text: string, max: number) {
	if (text.length <= max) return text;
	const trimmed = text.trim();
	if (trimmed.length <= max) return trimmed;
	// Never half of a character pair: a lone surrogate can't be stored as JSON.
	const code = trimmed.charCodeAt(max - 1);
	const hard = trimmed.slice(0, isHighSurrogate(code) ? max - 1 : max);
	if (max < WORD_CUT_FROM) return hard.trimEnd();
	if (/\s/.test(trimmed.charAt(hard.length))) return hard.trimEnd();
	const space = hard.search(/\s\S*$/);
	return (space > max * WORD_CUT_MIN_SHARE ? hard.slice(0, space) : hard).trimEnd();
}

const check = (def: Def, name: string) => def.checks?.find((entry) => entry._zod.def.check === name)?._zod.def;

/** A list of strings where one text is asked for: the lines, joined. Models split a "what and why" field into points. */
const joined = (value: unknown) =>
	Array.isArray(value) && value.length > 0 && value.every((line) => typeof line === "string")
		? value.join("\n")
		: value;

/** `join` is off on a union's first pass, so a list still goes to the option that takes a list. */
function fit(schema: z.ZodType, input: unknown, join = true): unknown {
	const def = defOf(schema);
	const value = join && def.type === "string" ? joined(input) : input;
	switch (def.type) {
		case "optional":
		case "nullable":
		case "default":
		case "prefault":
		case "catch":
		case "readonly":
		case "nonoptional":
			return value === undefined || value === null || !def.innerType ? value : fit(def.innerType, value, join);
		case "pipe":
			return def.in ? fit(def.in, value, join) : value;
		case "string": {
			const max = check(def, "max_length")?.maximum;
			return typeof value === "string" && max !== undefined ? cutText(value, max) : value;
		}
		case "number": {
			if (typeof value !== "number" || !Number.isFinite(value)) return value;
			let result = check(def, "number_format")?.format?.includes("int") ? Math.round(value) : value;
			const low = check(def, "greater_than");
			const high = check(def, "less_than");
			if (low?.inclusive && typeof low.value === "number") result = Math.max(result, low.value);
			if (high?.inclusive && typeof high.value === "number") result = Math.min(result, high.value);
			return result;
		}
		case "array": {
			if (!Array.isArray(value)) return value;
			const max = check(def, "max_length")?.maximum;
			const items = max === undefined ? value : value.slice(0, max);
			return def.element ? items.map((item) => fit(def.element as z.ZodType, item, join)) : items;
		}
		case "object": {
			if (!value || typeof value !== "object" || Array.isArray(value) || !def.shape) return value;
			const result: Record<string, unknown> = { ...value };
			for (const [key, field] of Object.entries(def.shape))
				if (key in result) result[key] = fit(field, result[key], join);
			return result;
		}
		case "union": {
			for (const joining of join ? [false, true] : [false])
				for (const option of def.options ?? []) {
					const fitted = fit(option, value, joining);
					if (option.safeParse(fitted).success) return fitted;
				}
			return value;
		}
		default:
			return value;
	}
}

export function tolerant<T extends z.ZodType>(schema: T) {
	return z.preprocess((value) => fit(schema, value), schema);
}
