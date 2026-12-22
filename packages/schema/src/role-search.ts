import z from "zod";
import { boardPaySchema } from "./boards";

/** The most postings one AI search may be asked to read. */
export const ROLE_SEARCH_POSTINGS_MAX = 50;
/** Read when nobody says how many. */
export const ROLE_SEARCH_POSTINGS_DEFAULT = 20;

/** Searches in a row that may fail on a role's page or text before the role is left alone. */
export const ROLE_TRIES = 3;

/** The left-out list covers the roles read within this many days. */
export const LEFT_OUT_DAYS = 90;

export const employmentSchema = z.enum(["full-time", "part-time", "contract", "temporary", "internship"]);

export const senioritySchema = z.enum([
	"intern",
	"junior",
	"mid",
	"senior",
	"staff",
	"principal",
	"manager",
	"executive",
]);

/**
 * What rules a posting out of the AI search, beside the minimum base salary and office days in the career profile.
 * Everything starts off. A saved value replaces the whole object, so a field left out goes back to its default.
 */
export const dealbreakersSchema = z.object({
	/** The kinds of employment to accept. Empty accepts any. */
	employment: z.array(employmentSchema).max(employmentSchema.options.length).default([]),
	/** The levels to accept. Empty accepts any. */
	seniority: z.array(senioritySchema).max(senioritySchema.options.length).default([]),
	noRoundTheClockOnCall: z.boolean().default(false),
	/** Null accepts any amount of travel. */
	maxTravelPercent: z.number().int().min(0).max(100).nullable().default(null),
	/** Hiring systems to skip by name, such as iCIMS. Names outside the ones the app knows are kept too. */
	skipHiringSystems: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
	skipClearanceRequired: z.boolean().default(false),
});
export type Dealbreakers = z.infer<typeof dealbreakersSchema>;

/** A term as a posting states it, with the words it was read from. Null when the posting doesn't say. */
const stated = <T extends z.ZodType>(value: T) =>
	z.object({ value, quote: z.string().trim().min(1).max(4000) }).nullable();

/** The terms the AI reads out of a posting. It only reads them: code decides what they mean for the user. */
export const roleTermsSchema = z.object({
	pay: stated(z.array(boardPaySchema)),
	employment: stated(employmentSchema),
	/** Days a week in the office. 0 is fully remote. */
	officeDays: stated(z.number().int().min(0).max(5)),
	onCall: stated(z.enum(["none", "shared", "round-the-clock"])),
	travelPercent: stated(z.number().min(0).max(100)),
	clearance: stated(z.enum(["not-needed", "preferred", "required"])),
	seniority: stated(senioritySchema),
});
export type RoleTerms = z.infer<typeof roleTermsSchema>;

export const dealbreakerSchema = z.enum([...roleTermsSchema.keyof().options, "hiringSystem"]);
export type Dealbreaker = z.infer<typeof dealbreakerSchema>;

/** What a role's posting leaves open: a term it doesn't state, or that the employer's own page wasn't found. */
export const notStatedSchema = z.enum([...dealbreakerSchema.options, "employerPage"]);
export type NotStated = z.infer<typeof notStatedSchema>;

/** `stated` is what the posting says: its own words, or the hiring system's name. */
const broken = <D extends Dealbreaker, F extends z.ZodRawShape>(dealbreaker: D, fields: F) =>
	z.object({ kind: z.literal("dealbreaker"), dealbreaker: z.literal(dealbreaker), stated: z.string(), ...fields });

/** A dealbreaker the posting breaks. `value` is the term as it was read, and `limit` the user's setting it breaks. */
const brokenDealbreakerSchema = z.discriminatedUnion("dealbreaker", [
	/** The range that pays the most in the minimum's currency. */
	broken("pay", {
		value: boardPaySchema,
		limit: z.object({ amount: z.number().nonnegative(), period: boardPaySchema.shape.period }),
	}),
	broken("officeDays", { value: z.number().int(), limit: z.number().int() }),
	broken("onCall", {}),
	broken("travelPercent", { value: z.number(), limit: z.number().int() }),
	broken("employment", { value: employmentSchema }),
	broken("seniority", { value: senioritySchema, limit: z.array(senioritySchema) }),
	broken("clearance", {}),
	broken("hiringSystem", {}),
]);
export type BrokenDealbreaker = z.infer<typeof brokenDealbreakerSchema>;

/** Why a role the AI search read isn't in New roles. */
export const leftOutReasonSchema = z.discriminatedUnion("kind", [
	brokenDealbreakerSchema,
	z.object({ kind: z.literal("score"), score: z.number().int(), minRoleScore: z.number().int() }),
]);
export type LeftOutReason = z.infer<typeof leftOutReasonSchema>;

/** Something the role asks for that the user has, with the career facts that show it. */
const strengthSchema = z.object({ text: z.string(), factIds: z.array(z.string()) });

/** What the last AI search made of a found role. Saved on `career_opportunity.assessment`; null until one read it. */
export const roleAssessmentSchema = z.object({
	/**
	 * `waiting`: an AI search found the role and picked it, and nobody has read its posting yet. `terms`: the posting's terms were read. `scored`: the role was scored too. `failed`: the AI gave no usable answer; a
	 * later search tries again. A role whose terms were read keeps them when its score failed.
	 */
	status: z.enum(["waiting", "terms", "scored", "failed"]),
	terms: roleTermsSchema.nullable(),
	/** False when the posting's page couldn't be read, so the role may have closed since it was found. */
	openChecked: z.boolean(),
	/** Set when an AI search found the role itself, not a schedule. New roles shows it once it is scored. */
	foundBySearch: z.boolean().optional(),
	/** False when the role is on a general job site and the employer's own page for it wasn't found. */
	employerPage: z.boolean().optional(),
	/** The model that read the terms; null when none did. */
	termsModel: z.string().nullable(),
	/** How well the role fits the user's Knowledge, out of 100. This and the next five are set once a role is scored. */
	score: z.number().int().min(0).max(100).optional(),
	note: z.string().optional(),
	strengths: z.array(strengthSchema).optional(),
	/** What the posting asks for and Knowledge doesn't show. */
	gaps: z.array(z.string()).optional(),
	scoreModel: z.string().optional(),
	scoredAt: z.iso.datetime().optional(),
	/** The search run that wrote this; left out of an account import, where that run doesn't exist. */
	runId: z.string().optional(),
	/** The sha256 of the posting's saved text. A changed text is read again. */
	textHash: z.string(),
	/** Searches in a row that failed on this text. */
	tries: z.number().int().nonnegative(),
	at: z.iso.datetime(),
});
export type RoleAssessment = z.infer<typeof roleAssessmentSchema>;

/** An assessment as an account import reads it: the run isn't in the archive, and imported facts get new ids. */
export const importedRoleAssessmentSchema = roleAssessmentSchema.omit({ runId: true }).extend({
	strengths: z.array(strengthSchema.pick({ text: true }).transform(({ text }) => ({ text, factIds: [] }))).optional(),
});
