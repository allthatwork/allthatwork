import z from "zod";
import { COVER_LETTER_VERSION_KINDS, RESUME_VERSION_KINDS } from "@reactive-resume/db/schema";
import { applicationProfileDataSchema } from "@reactive-resume/schema/application-profile";
import {
	aiMetadataSchema,
	applicationClosedReasonSchema,
	applicationStatusSchema,
	applicationTimelineEntrySchema,
	contactSchema,
	postingSourceSchema,
	targetingBuildStatusSchema,
	targetingQuestionSchema,
	targetingReviewSchema,
} from "@reactive-resume/schema/applications/data";
import {
	applicationLaneColorSchema,
	applicationLaneLabelSchema,
	createDefaultApplicationLanes,
} from "@reactive-resume/schema/applications/lanes";
import {
	APPLICATION_VIEW_NAME_MAX,
	readApplicationViewFilters,
	readApplicationViewLayout,
} from "@reactive-resume/schema/applications/views";
import { boardRefSchema, boardSourceSchema } from "@reactive-resume/schema/boards";
import {
	careerSourceSchema,
	careerStoryInputSchema,
	careerWorkspaceSchema,
	factCategorySchema,
	savedItemDataSchema,
} from "@reactive-resume/schema/career";
import { coverLetterContentSchema } from "@reactive-resume/schema/cover-letter/data";
import { importedRoleAssessmentSchema, ROLE_SEARCH_POSTINGS_MAX } from "@reactive-resume/schema/role-search";
import { resumePagesSchema } from "@reactive-resume/utils/resume-pages";
import { ROLE_SEARCH } from "../search/procedure";

// One record of an "Export everything" archive, read leniently: exports come from older versions and from upstream
// Reactive Resume, so a field that's missing or no longer valid falls back to its default, and a record that still
// can't be read is skipped and counted, never fatal.

const id = z.string().min(1).max(64);
const optionalId = id.nullable().catch(null).default(null);
const stamp = z.coerce.date().optional().catch(undefined);
const nullableStamp = z.preprocess((value) => value ?? null, z.coerce.date().nullable()).catch(null);
// Trash dates decide when a document is deleted for good, so unlike `stamp` nothing but a real date counts: coercing
// `false` or `0` would read as 1970 and lose the document at the next cleanup.
const exactStamp = z.iso
	.datetime({ offset: true })
	.transform((value) => new Date(value))
	.pipe(z.date().min(new Date(0)).max(new Date("9999-12-31T23:59:59.999Z")));
const shelfStamp = exactStamp.nullable().catch(null).default(null);
const nullableText = (max: number) => z.string().max(max).nullable().catch(null).default(null);
const cappedText = z.string().nullable().catch(null).default(null);
export const fileUrl = z
	.string()
	.refine((value) => /^(https?:\/\/|\/)/.test(value))
	.nullable()
	.catch(null)
	.default(null);
const tags = z.array(z.string().trim().min(1).max(100)).max(50).catch([]).default([]);

export const resumeRecord = z.object({
	id,
	name: z.string().trim().max(100).catch("").default(""),
	slug: z.string().max(200).catch("").default(""),
	// Upstream exports don't have it; their addresses come in as random ones.
	slugChosen: z.boolean().catch(false).default(false),
	tags,
	isPublic: z.boolean().catch(false).default(false),
	showDownloadButtons: z.boolean().catch(true).default(true),
	allowWordDownload: z.boolean().catch(false).default(false),
	hideContactDetails: z.boolean().catch(false).default(false),
	resumePages: resumePagesSchema.nullable().catch(null).optional(),
	isLocked: z.boolean().catch(false).default(false),
	// The "made for" link; it's restored with the applications area (`resumeLinks`), once the application exists.
	applicationId: optionalId,
	trashedAt: shelfStamp,
	archivedAt: shelfStamp,
	autoName: z.boolean().catch(false).default(false),
	autoSlug: z.boolean().catch(false).default(false),
	data: z.unknown(),
	createdAt: stamp,
	updatedAt: stamp,
	editedAt: exactStamp.optional().catch(undefined),
});

export const letterRecord = coverLetterContentSchema.extend({
	id,
	sourceResumeId: optionalId,
	sourceApplicationId: optionalId,
	senderLinked: z.boolean().catch(false).default(false),
	designLinked: z.boolean().catch(false).default(false),
	isLocked: z.boolean().catch(false).default(false),
	trashedAt: shelfStamp,
	archivedAt: shelfStamp,
	tags,
	createdAt: stamp,
	updatedAt: stamp,
});

// JSON writes a NUL and half a surrogate pair as these escapes. Postgres keeps neither, so one such version would fail
// its whole batch.
const UNSTORABLE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/;
const isStorable = (value: unknown) => !UNSTORABLE.test(JSON.stringify(value));

const defaultColor = (category: z.infer<typeof applicationStatusSchema>) =>
	createDefaultApplicationLanes().find((lane) => lane.category === category)?.color ?? "#8D8C80";

const versionFields = {
	id,
	// The user's name for a named version, or the company a sent one went to.
	name: nullableText(500),
	sessionId: nullableText(64),
	createdAt: exactStamp.optional().catch(undefined),
};

export const resumeVersionRecord = z
	.object({ ...versionFields, resumeId: id, kind: z.enum(RESUME_VERSION_KINDS), data: z.unknown() })
	.refine(isStorable);

export const letterVersionRecord = z
	.object({
		...versionFields,
		coverLetterId: id,
		kind: z.enum(COVER_LETTER_VERSION_KINDS),
		data: coverLetterContentSchema,
	})
	.refine(isStorable);

/** One stage of `application-stages.json`. A built-in one may go by its default name; an added one needs its own. */
export const stageRecord = z
	.object({
		id,
		category: applicationStatusSchema,
		label: applicationLaneLabelSchema.nullable().default(null),
		color: applicationLaneColorSchema.nullable().catch(null).default(null),
		position: z.number().catch(0).default(0),
		systemKey: applicationStatusSchema.nullable().default(null),
		closedReason: applicationClosedReasonSchema.nullable().catch(null).default(null),
		// A damaged date still says the stage was removed.
		retiredAt: exactStamp
			.nullable()
			.catch(() => new Date())
			.default(null),
	})
	.refine(({ systemKey, category, label }) => (systemKey ? systemKey === category : label !== null))
	.refine(isStorable)
	.transform((stage) => ({
		...stage,
		color: stage.color ?? defaultColor(stage.category),
		closedReason: stage.category === "closed" && !stage.systemKey ? stage.closedReason : null,
		retiredAt: stage.systemKey ? null : stage.retiredAt,
	}));

export const applicationRecord = z.object({
	companyId: z.string().nullable().optional(),
	laneId: optionalId,
	id,
	company: z.string().trim().min(1).max(500),
	role: z.string().trim().min(1).max(500),
	location: nullableText(500),
	salary: nullableText(500),
	status: applicationStatusSchema.catch("saved").default("saved"),
	closedReason: applicationClosedReasonSchema.nullable().catch(null).default(null),
	resumeId: optionalId,
	coverLetterId: optionalId,
	sentCheckScore: z.number().int().min(0).max(100).nullable().catch(null).default(null),
	source: nullableText(500),
	tags,
	sourceUrl: fileUrl,
	postingFileUrl: fileUrl,
	postingFileName: nullableText(500),
	jobDescription: cappedText,
	postingSource: postingSourceSchema.nullable().catch(null).default(null),
	closesAt: nullableStamp,
	postingCheckedAt: nullableStamp,
	postingMissingAt: nullableStamp,
	postingClosedAt: nullableStamp,
	requirements: z.array(z.string().max(2000)).max(200).catch([]).default([]),
	matchScore: z.number().int().min(0).max(100).nullable().catch(null).default(null),
	aiMetadata: aiMetadataSchema.nullable().catch(null).default(null),
	notes: nullableText(200_000),
	foundBy: nullableText(100),
	searchFit: z.number().int().min(0).max(100).nullable().catch(null).default(null),
	searchNotes: cappedText,
	searchAt: nullableStamp,
	targetingBuildStatus: targetingBuildStatusSchema.nullable().catch(null).default(null),
	targetingNotes: cappedText,
	targetingFit: z.number().int().min(0).max(100).nullable().catch(null).default(null),
	targetingReviews: z.array(targetingReviewSchema).max(100).catch([]).default([]),
	targetingPrimaryLane: nullableText(100),
	targetingSecondaryLane: nullableText(100),
	targetingAt: nullableStamp,
	targetingQuestions: z
		.array(targetingQuestionSchema)
		.max(50)
		.catch([])
		.default([])
		.transform((questions) => questions.map((question) => ({ ...question, factId: null }))),
	resumeFileUrl: fileUrl,
	resumeFileName: nullableText(500),
	coverLetterUrl: fileUrl,
	coverLetterName: nullableText(500),
	followUpAt: nullableStamp,
	followUpNote: nullableText(2000),
	followUpDateOnly: z.boolean().catch(false).default(false),
	contacts: z.array(contactSchema).max(200).catch([]).default([]),
	activity: z.array(applicationTimelineEntrySchema).max(2000).catch([]).default([]),
	appliedAt: stamp,
	createdAt: stamp,
	updatedAt: stamp,
	// The first recorded submission (upstream v6.1.0); older exports leave it out.
	submittedAt: nullableStamp,
	trashedAt: nullableStamp,
});

export const boardRecord = boardRefSchema.extend({
	companyId: id,
	source: boardSourceSchema.catch("link").default("link"),
	// Roles first seen after it are the new ones, so a date to come would hide them.
	confirmedAt: exactStamp.catch(() => new Date()).transform((at) => (at.getTime() < Date.now() ? at : new Date())),
});

export const applicationProfileRecord = z
	.object({ data: applicationProfileDataSchema, reviewedAt: exactStamp.catch(() => new Date()) })
	.refine(isStorable);

export const workspaceRecord = z.object({ applicationId: id, data: careerWorkspaceSchema, updatedAt: stamp });

export const letterLink = z.object({ letterId: id, applicationId: id });

export const resumeLink = z.object({ resumeId: id, applicationId: id });

export const factRecord = z.object({
	id,
	applicationId: optionalId,
	text: z.string().max(20_000),
	category: factCategorySchema.catch("experience"),
	source: careerSourceSchema,
	sourceKey: z.string().min(1).max(200),
	status: z.enum(["active", "excluded", "archived", "forgotten"]).catch("active").default("active"),
	revisions: z
		.array(z.object({ text: z.string().max(20_000), at: z.string().max(64) }))
		.max(200)
		.catch([])
		.default([]),
	group: nullableText(500),
	createdAt: stamp,
	updatedAt: stamp,
});

export const factGroupRecord = z.object({
	group: z.string().trim().min(1).max(500),
	status: z.enum(["active", "excluded"]).nullable().catch(null).default(null),
	private: z.boolean().catch(false).default(false),
	createdAt: stamp,
	updatedAt: stamp,
});

export const factOverrideRecord = z.object({
	applicationId: id,
	group: nullableText(500),
	factId: optionalId,
	mode: z.enum(["include", "exclude"]),
	createdAt: stamp,
});

export const storyRecord = z.object({
	id,
	applicationId: optionalId,
	data: careerStoryInputSchema,
	createdAt: stamp,
	updatedAt: stamp,
});

export const artifactRecord = z.object({
	id,
	applicationId: optionalId,
	interviewId: nullableText(64),
	title: z.string().max(500),
	data: savedItemDataSchema,
	evidence: z
		.object({ factIds: z.array(z.string()).max(500), storyIds: z.array(z.string()).max(500) })
		.catch({ factIds: [], storyIds: [] }),
	inputVersion: z.string().max(200).catch("").default(""),
	createdAt: stamp,
	updatedAt: stamp,
});

export const opportunityRecord = z.object({
	url: z.string().min(1).max(4000),
	role: z.string().max(500).catch("").default(""),
	company: z.string().max(500).catch("").default(""),
	location: z.string().max(500).catch("").default(""),
	snippet: z.string().max(10_000).catch("").default(""),
	description: z.string().max(200_000).catch("").default(""),
	closesAt: nullableStamp,
	firstSeenAt: stamp,
	lastSeenAt: stamp,
	dismissedAt: nullableStamp,
	trackedApplicationId: optionalId,
	assessment: importedRoleAssessmentSchema.nullable().catch(null).default(null),
	createdAt: stamp,
	updatedAt: stamp,
});

export const scheduleRecord = z.object({
	id,
	applicationId: optionalId,
	interviewId: nullableText(64),
	kind: z.enum(["discovery", "boards", "prepare", "follow-up", "role-search"]),
	query: z.string().max(500).catch("").default(""),
	lead: z.enum(["24h", "2h", "morning"]).nullable().catch(null).default(null),
	locale: z.string().min(2).max(20).catch("en-US").default("en-US"),
	timezone: z.string().min(1).max(100).catch("UTC").default("UTC"),
	email: z.boolean().catch(false).default(false),
	nextRunAt: z.coerce.date(),
	intervalDays: z.number().int().min(1).max(30).nullable().catch(null).default(null),
	postingsPerRun: z.number().int().min(1).max(ROLE_SEARCH_POSTINGS_MAX).nullable().catch(null).default(null),
	createdAt: stamp,
	updatedAt: stamp,
});

export const threadRecord = z.object({
	id,
	sourceResumeId: optionalId,
	workingResumeId: optionalId,
	coverLetterId: optionalId,
	scope: z.string().max(40).catch("document").default("document"),
	applicationId: optionalId,
	title: z.string().max(500).catch("").default(""),
	review: z.boolean().nullable().catch(null).default(null),
	procedure: z.literal(ROLE_SEARCH).nullable().catch(null).default(null),
	editsProposed: z.number().int().min(0).catch(0).default(0),
	editsAccepted: z.number().int().min(0).catch(0).default(0),
	status: z.string().max(40).catch("active").default("active"),
	reviewPatches: z.boolean().catch(false).default(false),
	lastMessageAt: stamp,
	archivedAt: nullableStamp,
	deletedAt: nullableStamp,
	createdAt: stamp,
	updatedAt: stamp,
});

export const messageRecord = z.object({
	threadId: id,
	role: z.string().min(1).max(40),
	status: z.string().max(40).catch("completed").default("completed"),
	// Reserve room for new replies in the signed PostgreSQL integer.
	sequence: z.number().int().min(0).max(1_000_000_000),
	uiMessage: z.record(z.string(), z.unknown()),
	error: nullableText(10_000),
	createdAt: stamp,
	updatedAt: stamp,
});

export const transcriptRecord = z.object({
	applicationId: optionalId,
	original: z.string().max(200_000),
	edited: z.string().max(200_000),
	model: z.string().max(200).catch("").default(""),
	createdAt: stamp,
	updatedAt: stamp,
});

export const applicationViewRecord = z.object({
	name: z.string().trim().min(1).max(APPLICATION_VIEW_NAME_MAX),
	filters: z.unknown().transform(readApplicationViewFilters),
	layout: z.unknown().transform(readApplicationViewLayout),
	isDefault: z.boolean().catch(false).default(false),
	createdAt: stamp,
	updatedAt: stamp,
});
