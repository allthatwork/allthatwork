import z from "zod";
import { BUILD_MODELS_LIST_MAX } from "./career";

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
	/**
	 * Why each fact is off the page, one row per fact. Later steps move facts on and off, so the note works out both lists
	 * itself and shows a reason only while its fact is off. A row that can't be read costs its reason, never the draft.
	 */
	leftOff: z
		.array(z.object({ factId: text(100).catch(""), why: text(300).catch("") }))
		.max(60)
		.catch([]),
	/** One line per project in Knowledge, none skipped. */
	projects: z.array(z.object({ name: text(300), onPage: z.boolean(), why: text(500) })).max(60),
	/** Unsupported or stale points, one line each. */
	gaps: z.array(text(500)).max(40),
	/** Posting concerns the user should see; they never stop the build. */
	postingConcerns: z.array(text(500)).max(20),
});
export type Targeting = z.infer<typeof targetingSchema>;

/** The most characters a bullet, the headline and the summary hold. */
export const DRAFT_TEXT_MAX = { bullet: 1000, headline: 300, summary: 3000 } as const;

export const draftBulletSchema = z.object({
	id: text(100),
	text: text(DRAFT_TEXT_MAX.bullet),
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
	/** One that is missing or no text reads as empty, which the draft step refuses. */
	headline: text(DRAFT_TEXT_MAX.headline).catch(""),
	summary: text(DRAFT_TEXT_MAX.summary),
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

// A fit step's reply: whole-bullet moves that bring the draft to the page target. Each move is read on its own
// (`fitMoveSchema`), so a bad move is refused with its reason and the reply's other moves still apply.

/** Takes one whole bullet off the page, by its id. */
export const fitRemoveMoveSchema = z.strictObject({ remove: text(100) });
/**
 * Puts one whole bullet on the page: on an item the draft shows, or one of its roles (`roleId`), after the bullet
 * `after` names (null puts it first). Its facts are ones the page doesn't state yet.
 */
export const fitAddMoveSchema = z.strictObject({
	add: z.strictObject({
		itemId: text(100),
		roleId: text(100).nullable().default(null),
		after: text(100).nullable().default(null),
		text: text(1000),
		factIds,
	}),
});
export const fitMoveSchema = z.union([fitRemoveMoveSchema, fitAddMoveSchema]);
export type FitMove = z.infer<typeof fitMoveSchema>;

/** The writer's moves, read as they come: the build cuts them to its limit and checks each one. */
export const buildFitReplySchema = z.object({ moves: z.array(z.unknown()).max(100) });

// The editor's reply: a page check, then findings and whole-bullet rewrites. Rewrites and the swap are read on their
// own, so a reply that changes anything but whole bullets is refused with the reason.

export const editorRatingSchema = z.enum(["high", "medium", "low"]);

/** One bullet written again, whole, by its id: it cites every fact the bullet cited. */
export const editorRewriteSchema = z.strictObject({ bulletId: text(100), text: text(1000), factIds });
export type EditorRewrite = z.infer<typeof editorRewriteSchema>;

/** The one project swap: the shown project `out` gives its place to `in`, a base project or a new one from facts. */
export const editorSwapSchema = z.strictObject({
	out: text(100),
	in: z.strictObject({
		id: text(100),
		name: text(300).optional(),
		bullets: z.array(z.strictObject({ text: text(1000), factIds })).max(30),
	}),
	why: text(500).default(""),
});
export type EditorSwap = z.infer<typeof editorSwapSchema>;

export const buildEditorReplySchema = z.object({
	/** The page check: whether the pages look right. */
	visual: z.enum(["pass", "fail"]),
	/** What the page check saw wrong, one line each ("page 2: ..."). */
	problems: z.array(text(500)).max(20).default([]),
	/** How the editor read the pages; the build records "text" whenever it sent no images. */
	seen: z.enum(["images", "text"]).default("text"),
	findings: z
		.array(
			z.object({
				rating: editorRatingSchema,
				bulletId: text(100).nullable().default(null),
				finding: text(1000),
			}),
		)
		.max(40)
		.default([]),
	rewrites: z.array(z.unknown()).max(60).default([]),
	swap: z.unknown().nullable().default(null),
	/** Every project the editor weighed against the posting, and why it's on or off the page. */
	projects: z
		.array(z.object({ name: text(300), onPage: z.boolean(), why: text(500) }))
		.max(60)
		.default([]),
	/** The requirement table's "on the page" column after the edit, by each row's `n`. */
	requirements: z
		.array(z.object({ n: z.number().int().min(0), onPage: z.enum(["supported", "partial", "missing"]) }))
		.max(60)
		.default([]),
	/** Questions only the person can answer, such as a number the facts don't hold. */
	gaps: z.array(text(500)).max(20).default([]),
	changed: z.boolean().default(false),
});
export type BuildEditorReply = z.infer<typeof buildEditorReplySchema>;

// The triage after the first review round: every finding sorted, and whole-bullet edits for the ones that earn one.
// Each edit is read on its own, so a reply that changes anything but whole bullets is refused with the reason.

/** Why a finding may earn an edit: two or more reviewers raised it, one did, or the page breaks a rule. */
export const triageKindSchema = z.enum(["shared", "one-reviewer", "rule-break"]);
/** What triage did with a finding. */
export const triageDoneSchema = z.enum(["fixed", "verified-wrong", "one-reviewer", "gap", "padding", "scanning-risk"]);
export type TriageDone = z.infer<typeof triageDoneSchema>;

export const triageFindingSchema = z.object({
	id: text(100).min(1),
	finding: text(1000).min(1),
	/** The letters of the reviewers that raised it; empty for a rule break no reviewer raised. */
	letters: z.array(text(10).min(1)).max(BUILD_MODELS_LIST_MAX),
	kind: triageKindSchema,
	done: triageDoneSchema,
	why: text(1000).min(1),
});
export type TriageFinding = z.infer<typeof triageFindingSchema>;

/** One bullet written again, whole, by its id, for the finding it names, with one line saying what changed. */
export const triageEditSchema = z.strictObject({
	finding: text(100).min(1),
	bulletId: text(100).min(1),
	text: text(1000).min(1),
	factIds,
	change: text(500).min(1),
});
export type TriageEdit = z.infer<typeof triageEditSchema>;

export const buildTriageReplySchema = z.object({
	findings: z.array(triageFindingSchema).max(60),
	edits: z.array(z.unknown()).max(60),
});

/** The AI-writing pass's reply: each text it was sent, by its id, with the wording fixed. */
export const buildWritingReplySchema = z.object({
	texts: z.array(
		z.object({
			id: text(100),
			// No maximum: the build cuts an over-long field to fit, and a text cut short must be refused instead.
			text: z.string().trim(),
			/** Why a pattern stays, when one does. */
			left: text(500).nullable().default(null),
		}),
	),
});

/**
 * The support check's reply: each sentence it was sent, by its id, and whether its facts support it. For a headline or a
 * summary also its claims, each with the facts or the job (`role`, its id) behind it. Claims that can't be read count as
 * none, which the build asks for again.
 */
export const buildSupportReplySchema = z.object({
	sentences: z.array(
		z.object({
			id: z.string().trim(),
			supported: z.boolean(),
			why: text(500).nullable().default(null),
			claims: z
				.array(
					z.object({ text: text(500).min(1), factIds: factIds.nullable(), role: text(100).nullable().default(null) }),
				)
				.nullable()
				.catch(null),
		}),
	),
});

/** The writer's reply for the sentences the support check called unsupported: each one again, by its id. */
export const buildSupportFixReplySchema = z.object({
	// No maximum on the text: the build cuts an over-long field to fit, and a text cut short must be refused instead.
	sentences: z.array(z.object({ id: z.string().trim(), text: z.string().trim(), factIds })),
});

/** The writer's answers to an application form: each by its field's number, and the fields it leaves to the user. */
export const buildAnswersReplySchema = z.object({
	answers: z.array(
		z.object({
			field: z.number().int(),
			// No maximum: an answer the build cut to fit could still pass its checks, so an over-long one is refused instead.
			answer: z.union([z.string().trim(), z.array(z.string().trim())]),
			factIds,
		}),
	),
	left: z.array(z.object({ field: z.number().int(), why: text(300) })).default([]),
});
