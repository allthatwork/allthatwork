import type {
	AiMetadata,
	ApplicationClosedReason,
	ApplicationStatus,
	ApplicationTimelineEntry,
	Contact,
	PostingSource,
	TargetingBuildStatus,
	TargetingQuestion,
	TargetingReview,
} from "@reactive-resume/schema/applications/data";
import type { ApplicationViewFilters, ApplicationViewLayout } from "@reactive-resume/schema/applications/views";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import * as pg from "drizzle-orm/pg-core";
import { generateId } from "@reactive-resume/utils/string";
import { user } from "./auth";
import { coverLetter, coverLetterVersion } from "./cover-letter";
import { company } from "./directory";
import { resume, resumeVersion } from "./resume";

export const applicationPipeline = pg.pgTable("application_pipeline", {
	userId: pg
		.text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	revision: pg.integer("revision").notNull().default(0),
});

export const applicationLane = pg.pgTable(
	"application_lane",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		category: pg.text("category").$type<ApplicationStatus>().notNull(),
		label: pg.text("label"),
		color: pg.text("color").notNull(),
		position: pg.integer("position").notNull(),
		systemKey: pg.text("system_key").$type<ApplicationStatus>(),
		closedReason: pg.text("closed_reason").$type<ApplicationClosedReason>(),
		retiredAt: pg.timestamp("retired_at", { withTimezone: true }),
	},
	(t) => [
		pg.unique("application_lane_owner_id_unique").on(t.userId, t.id),
		pg.unique("application_lane_owner_system_unique").on(t.userId, t.systemKey),
		pg.index().on(t.userId),
	],
);

// A tracked job application. Points at the live Reactive Resume that was sent (resumeId),
// which is the reason this lives inside the product rather than a generic tracker.
export const application = pg.pgTable(
	"application",
	{
		id: pg
			.text("id")
			.notNull()
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		company: pg.text("company").notNull(),
		companyId: pg.text("company_id").references(() => company.id, { onDelete: "set null" }),
		role: pg.text("role").notNull(),
		location: pg.text("location"),
		salary: pg.text("salary"),
		// Fixed pipeline stage enum (see applicationStatusSchema); stored as text per repo convention.
		status: pg.text("status").$type<ApplicationStatus>().notNull().default("saved"),
		laneId: pg.text("lane_id"),
		// Why a closed application ended (not selected, withdrew, accepted another offer, no response). Insights use it.
		closedReason: pg.text("closed_reason").$type<ApplicationClosedReason>(),
		// Live link to one of the user's resumes. Kept on resume delete (set null) so the
		// application history survives.
		resumeId: pg.text("resume_id").references(() => resume.id, { onDelete: "set null" }),
		// The saved cover letter sent with this application.
		// Typed explicitly: cover_letter references application too, and the cycle would defeat inference.
		coverLetterId: pg.text("cover_letter_id").references((): AnyPgColumn => coverLetter.id, { onDelete: "set null" }),
		// The linked resume as it was when the application reached Applied, and its Check score then.
		sentResumeVersionId: pg.text("sent_resume_version_id").references(() => resumeVersion.id, { onDelete: "set null" }),
		sentCheckScore: pg.smallint("sent_check_score"),
		// The linked letter as it was when the application was sent.
		sentCoverLetterVersionId: pg
			.text("sent_cover_letter_version_id")
			.references((): AnyPgColumn => coverLetterVersion.id, { onDelete: "set null" }),
		source: pg.text("source"),
		tags: pg.text("tags").array().notNull().default([]),
		// --- AI reservations (no working AI this pass; see feature AI roadmap) ---
		sourceUrl: pg.text("source_url"),
		jobDescription: pg.text("job_description"),
		postingSource: pg.jsonb("posting_source").$type<PostingSource>(),
		/** When the posting stops taking applications, as it says (schema.org validThrough) or as set through the API. */
		closesAt: pg.timestamp("closes_at", { withTimezone: true }),
		/** The weekly posting recheck: the last one, the first that found the page gone, and when it was found closed. */
		postingCheckedAt: pg.timestamp("posting_checked_at", { withTimezone: true }),
		postingMissingAt: pg.timestamp("posting_missing_at", { withTimezone: true }),
		postingClosedAt: pg.timestamp("posting_closed_at", { withTimezone: true }),
		// The original job posting kept as an uploaded PDF, so it survives the posting changing or disappearing.
		// Stored as the storage URL + original filename for display.
		postingFileUrl: pg.text("posting_file_url"),
		postingFileName: pg.text("posting_file_name"),
		// What the posting asks for, as read from it when the application was added.
		requirements: pg.jsonb("requirements").notNull().$type<string[]>().default([]),
		matchScore: pg.integer("match_score"),
		aiMetadata: pg.jsonb("ai_metadata").$type<AiMetadata>(),
		notes: pg.text("notes"),
		// Who or what found the job (a search agent, the in-app search, a referral, the user). `source` is where.
		foundBy: pg.text("found_by"),
		// The search's own assessment, kept apart from the user's notes: its fit (0-100) and what it wrote, and when.
		searchFit: pg.smallint("search_fit"),
		searchNotes: pg.text("search_notes"),
		searchAt: pg.timestamp("search_at", { withTimezone: true }),
		// What targeting the resume produced: the whole targeting note, its fit (0-100) and the lanes it aimed at.
		targetingBuildStatus: pg.text("targeting_build_status").$type<TargetingBuildStatus>(),
		targetingNotes: pg.text("targeting_notes"),
		// Set by the server from targeting_reviews: the median of the latest round's reviewers that ran.
		targetingFit: pg.smallint("targeting_fit"),
		targetingReviews: pg.jsonb("targeting_reviews").notNull().$type<TargetingReview[]>().default([]),
		targetingPrimaryLane: pg.text("targeting_primary_lane"),
		targetingSecondaryLane: pg.text("targeting_secondary_lane"),
		targetingAt: pg.timestamp("targeting_at", { withTimezone: true }),
		// What targeting asked the user, answered into Knowledge from the workspace's Questions tab.
		targetingQuestions: pg.jsonb("targeting_questions").notNull().$type<TargetingQuestion[]>().default([]),
		// An uploaded resume file (PDF) sent with this application, distinct from the live
		// resumeId link. Stored as the storage URL + original filename for display.
		resumeFileUrl: pg.text("resume_file_url"),
		resumeFileName: pg.text("resume_file_name"),
		// A cover letter sent with this application (PDF/doc uploaded to storage). Stored as the
		// key returned by the storage upload plus the original filename for display.
		coverLetterUrl: pg.text("cover_letter_url"),
		coverLetterName: pg.text("cover_letter_name"),
		followUpAt: pg.timestamp("follow_up_at", { withTimezone: true }),
		followUpDateOnly: pg.boolean("follow_up_date_only").notNull().default(false),
		followUpNote: pg.text("follow_up_note"),
		contacts: pg.jsonb("contacts").notNull().$type<Contact[]>().default([]),
		activity: pg.jsonb("activity").notNull().$type<ApplicationTimelineEntry[]>().default([]),
		trashedAt: pg.timestamp("trashed_at", { withTimezone: true }),
		appliedAt: pg.timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
		// Durable lifetime submission marker: set on the first sent stage or explicit submit, never cleared by timeline
		// edits. It distinguishes a genuine first submission from reopening a job that was applied earlier.
		submittedAt: pg.timestamp("submitted_at", { withTimezone: true }),
		createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: pg
			.timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date()),
	},
	(t) => [
		pg.index().on(t.userId),
		pg.index().on(t.userId, t.updatedAt.desc()),
		pg.index().on(t.userId, t.trashedAt),
		pg.foreignKey({
			name: "application_lane_owner_fk",
			columns: [t.userId, t.laneId],
			foreignColumns: [applicationLane.userId, applicationLane.id],
		}),
		pg.index().on(t.userId, t.laneId),
		pg.index().on(t.companyId),
		// Deleting a resume, a letter or one of their versions looks these up; without an index each lookup reads
		// every application.
		pg.index().on(t.resumeId),
		pg.index().on(t.coverLetterId),
		pg.index().on(t.sentResumeVersionId),
		pg.index().on(t.sentCoverLetterVersionId),
	],
);

// A saved view of the Applications screen: a name for a set of filters (by value, no ids), a sort and the List
// columns. Read with the lenient readers in @reactive-resume/schema/applications/views, so old values never break one.
export const applicationView = pg.pgTable(
	"application_view",
	{
		id: pg
			.text("id")
			.notNull()
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: pg.text("name").notNull(),
		filters: pg.jsonb("filters").notNull().$type<ApplicationViewFilters>(),
		layout: pg.jsonb("layout").notNull().$type<ApplicationViewLayout>(),
		position: pg.integer("position").notNull().default(0),
		// The view a new tab opens with; one per user at most.
		isDefault: pg.boolean("is_default").notNull().default(false),
		createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: pg
			.timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date()),
	},
	(t) => [
		pg.uniqueIndex("application_view_user_name_unique_idx").on(t.userId, sql`lower(${t.name})`),
		pg
			.uniqueIndex("application_view_user_default_unique_idx")
			.on(t.userId)
			.where(sql`${t.isDefault}`),
	],
);
