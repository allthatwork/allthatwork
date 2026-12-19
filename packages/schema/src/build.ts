import z from "zod";

// The writer's reply in a resume build: the targeting note's content and the resume draft. Lengths and counts are
// storage bounds; the build reads a reply with `tolerant`, so an over-long field is cut, not refused.

const text = (max: number) => z.string().trim().max(max);
const factIds = z.array(z.string().trim().min(1).max(100)).max(30).default([]);

export const buildClassificationSchema = z.enum(["core-fit", "intersection", "stretch"]);
export type BuildClassification = z.infer<typeof buildClassificationSchema>;

export const preferenceCheckStatusSchema = z.enum(["met", "not-met", "unknown"]);

export const targetingSchema = z.object({
	classification: buildClassificationSchema,
	/** One line on why. */
	classificationWhy: text(500),
	/** Chosen from the account's lanes; the build drops a lane that isn't one of them. */
	primaryLane: text(100).nullable().default(null),
	secondaryLane: text(100).nullable().default(null),
	/** What the job actually is, in a short paragraph. */
	role: text(2000),
	centralRequirements: z
		.array(
			z.object({
				requirement: text(500),
				factIds,
				scope: z.enum(["paid", "independent", "both", "not-recorded"]),
				coverage: z.enum(["direct", "adjacent", "open"]),
			}),
		)
		.length(3),
	requirements: z
		.array(
			z.object({
				requirement: text(500),
				origin: z.enum(["posting", "inferred"]),
				/** Status in Knowledge. */
				knowledge: z.enum(["supported", "partial", "missing"]),
				factIds,
				/** The resume's words for it, empty when the page doesn't carry it. */
				wording: text(1000).default(""),
				/** Status on the page. */
				onPage: z.enum(["supported", "partial", "missing"]),
			}),
		)
		.max(60),
	/** On-call, travel, pay, office days, location and the like, each against the user's preferences. */
	preferenceChecks: z
		.array(z.object({ check: text(200), status: preferenceCheckStatusSchema, note: text(500).default("") }))
		.max(20),
	/** One question worth asking the recruiter, or null. */
	recruiterQuestion: text(500).nullable().default(null),
	keywords: z.array(z.object({ term: text(200), wording: text(500).default(""), present: z.boolean() })).max(80),
	/** What went on the page and why. */
	onPage: text(3000),
	/** What was left off and why. */
	leftOff: text(3000),
	/** One line per project in Knowledge, none skipped. */
	projects: z.array(z.object({ name: text(300), onPage: z.boolean(), why: text(500) })).max(60),
	/** Unsupported or stale points, one line each. */
	gaps: z.array(text(500)).max(40),
	/** Posting concerns the user should see; they never stop the build. */
	postingConcerns: z.array(text(500)).max(20),
});
export type Targeting = z.infer<typeof targetingSchema>;

export const draftBulletSchema = z.object({
	id: text(100),
	text: text(1000),
	/** The facts the bullet states. The claim gate refuses a bullet without one. */
	factIds,
});
export type DraftBullet = z.infer<typeof draftBulletSchema>;

const bullets = z.array(draftBulletSchema).max(30).default([]);

/**
 * The writer's copy of an entry's structured dates. Kept as sent, never read as a date, so the claim gate can compare
 * it with the base's and refuse a change; `applyDraft` never writes it.
 */
const draftDatesSchema = z.object({
	start: z.string().max(20).nullable().optional(),
	end: z.string().max(20).nullable().optional(),
	present: z.boolean().optional(),
	expected: z.boolean().optional(),
	raw: z.string().max(200).optional(),
});
export type DraftDates = z.infer<typeof draftDatesSchema>;

/**
 * The identity fields are the writer's copy of the base's, which it may leave out; `applyDraft` never writes them,
 * and the claim gate refuses one that differs from the base. `name` is the company, or a project's name.
 */
const identity = {
	id: text(100),
	name: text(300).optional(),
	period: text(100).optional(),
	dates: draftDatesSchema.optional(),
	url: text(500).optional(),
	bullets,
};

/** A shown role of an experience item, by the base role's id. */
export const draftRoleSchema = z.object({
	id: text(100),
	position: text(300).optional(),
	period: text(100).optional(),
	dates: draftDatesSchema.optional(),
	bullets,
});

/** A shown experience item, by the base's id. */
export const draftExperienceSchema = z.object({
	...identity,
	position: text(300).optional(),
	location: text(300).optional(),
	roles: z.array(draftRoleSchema).max(20).default([]),
});
export type DraftExperience = z.infer<typeof draftExperienceSchema>;

/** A shown project item: the base's by its id, or a new one. A project has no roles, so a reply that gives one some is refused. */
export const draftProjectSchema = z.object({
	...identity,
	roles: z.undefined({ error: "A project item has no roles." }).optional(),
});
export type DraftProject = z.infer<typeof draftProjectSchema>;

export const draftSchema = z.object({
	headline: text(300),
	summary: text(3000),
	/** The experience items shown, by the base's ids: an item left out is hidden. */
	experience: z.array(draftExperienceSchema).max(40),
	/** The project items shown: base items by id, new ones from facts. An item left out is hidden. */
	projects: z.array(draftProjectSchema).max(40).default([]),
	/** The skills section's items, in order. */
	skills: z
		.array(z.object({ name: text(200), keywords: z.array(text(100)).max(30).default([]) }))
		.max(30)
		.default([]),
});
export type Draft = z.infer<typeof draftSchema>;

export const buildDraftReplySchema = z.object({ targeting: targetingSchema, draft: draftSchema });
export type BuildDraftReply = z.infer<typeof buildDraftReplySchema>;
