import type { AnswerEvidence } from "@reactive-resume/schema/application-answers";
import type { BoardPay } from "@reactive-resume/schema/boards";
import type {
	CareerNotice,
	CareerFactRevision,
	CareerProfileData,
	CareerSource,
	DiscoverySource,
	CareerStoryData,
	CareerWorkspace,
	AiLimits,
	KnowledgeReview,
	SavedItemData,
} from "@reactive-resume/schema/career";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import type { RoleAssessment } from "@reactive-resume/schema/role-search";
import type {
	ModelOverrides,
	ReportEvent,
	RunPause,
	RunStatus,
	RunStepStatus,
	RunUsage,
} from "@reactive-resume/schema/runs";
import { sql } from "drizzle-orm";
import * as pg from "drizzle-orm/pg-core";
import { generateId } from "@reactive-resume/utils/string";
import { aiProvider } from "./agent";
import { application } from "./applications";
import { user } from "./auth";
import { jobBoardPosting } from "./boards";
import { company } from "./directory";

const owned = () => ({
	id: pg
		.text("id")
		.primaryKey()
		.$defaultFn(() => generateId()),
	userId: pg
		.text("user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	updatedAt: pg
		.timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
});
const applicationId = () => pg.text("application_id").references(() => application.id, { onDelete: "cascade" });

export const careerProfile = pg.pgTable("career_profile", {
	userId: pg
		.text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	data: pg.jsonb("data").notNull().$type<CareerProfileData>(),
	/** Kept apart from `data`, which the coach reads as preferences. Null means the defaults. */
	aiLimits: pg.jsonb("ai_limits").$type<Partial<AiLimits>>(),
	/** The account's own resume build rules. Null means the defaults. */
	resumeRules: pg.jsonb("resume_rules").$type<ResumeRules>(),
	updatedAt: pg
		.timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
});
export const careerFact = pg.pgTable(
	"career_fact",
	{
		...owned(),
		applicationId: applicationId(),
		text: pg.text("text").notNull(),
		category: pg.text("category").notNull(),
		source: pg.jsonb("source").notNull().$type<CareerSource>(),
		sourceKey: pg.text("source_key").notNull(),
		status: pg.text("status").notNull().default("active"),
		revisions: pg.jsonb("revisions").notNull().$type<CareerFactRevision[]>().default([]),
		/** A path such as `experience/acme`, for switching related facts together; null when ungrouped. */
		group: pg.text("group"),
	},
	(t) => [
		pg.index().on(t.userId, t.applicationId, t.status),
		pg.uniqueIndex().on(t.userId, t.sourceKey),
		pg.index().on(t.userId, t.group),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.applicationId),
	],
);
/** Settings of one fact group. A subgroup without its own setting follows its nearest parent. */
export const careerFactGroup = pg.pgTable(
	"career_fact_group",
	{
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		group: pg.text("group").notNull(),
		/** How the group was last switched, so a fact added to it starts the same way; null starts it switched on. */
		status: pg.text("status"),
		/** Never sent to the AI, whatever its facts' switches say, unless an application includes it. Covers subgroups. */
		private: pg.boolean("private").notNull().default(false),
		createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: pg
			.timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(t) => [pg.primaryKey({ columns: [t.userId, t.group] })],
);
/**
 * One application's exception to what reaches the AI: a group (with its subgroups) or a single fact, included or
 * excluded for that application only. Nothing is copied, so a correction to a shared fact applies here too.
 */
export const careerFactOverride = pg.pgTable(
	"career_fact_override",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		applicationId: pg
			.text("application_id")
			.notNull()
			.references(() => application.id, { onDelete: "cascade" }),
		group: pg.text("group"),
		factId: pg.text("fact_id").references(() => careerFact.id, { onDelete: "cascade" }),
		/** include or exclude. */
		mode: pg.text("mode").notNull(),
		createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		pg.uniqueIndex().on(t.applicationId, t.group),
		pg.uniqueIndex().on(t.applicationId, t.factId),
		pg.index().on(t.userId),
		pg.index().on(t.factId),
		pg.check("career_fact_override_one_target", sql`(${t.group} is null) <> (${t.factId} is null)`),
	],
);
export const careerStory = pg.pgTable(
	"career_story",
	{
		...owned(),
		applicationId: applicationId(),
		data: pg.jsonb("data").notNull().$type<CareerStoryData>(),
	},
	(t) => [
		pg.index().on(t.userId, t.applicationId),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.applicationId),
	],
);
export const careerArtifact = pg.pgTable(
	"career_artifact",
	{
		...owned(),
		applicationId: applicationId(),
		interviewId: pg.text("interview_id"),
		title: pg.text("title").notNull(),
		data: pg.jsonb("data").notNull().$type<SavedItemData>(),
		/** What the coach read to write it: switched-on facts and stories. */
		evidence: pg.jsonb("evidence").notNull().$type<{ factIds: string[]; storyIds: string[] }>(),
		jobId: pg.text("job_id").references(() => careerJob.id, { onDelete: "set null" }),
		inputVersion: pg.text("input_version").notNull(),
		aiOperationId: pg.text("ai_operation_id"),
	},
	(t) => [
		pg.index().on(t.userId, t.applicationId, t.createdAt),
		pg.uniqueIndex().on(t.jobId),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.applicationId),
	],
);
export const careerSchedule = pg.pgTable(
	"career_schedule",
	{
		...owned(),
		applicationId: applicationId(),
		interviewId: pg.text("interview_id"),
		kind: pg.text("kind").notNull(),
		query: pg.text("query").notNull().default(""),
		/** Prepare only: 24h, 2h or morning (08:00 on the interview day). */
		lead: pg.text("lead"),
		/** The interface language when it was saved, so a scheduled briefing is written in it. */
		locale: pg.text("locale").notNull().default("en-US"),
		timezone: pg.text("timezone").notNull().default("UTC"),
		enabled: pg.boolean("enabled").notNull().default(false),
		email: pg.boolean("email").notNull().default(false),
		nextRunAt: pg.timestamp("next_run_at", { withTimezone: true }).notNull(),
		lastQueuedAt: pg.timestamp("last_queued_at", { withTimezone: true }),
		intervalDays: pg.integer("interval_days"),
		aiProviderId: pg.text("ai_provider_id").references(() => aiProvider.id, { onDelete: "set null" }),
		/** Recipient revision approved when this schedule was enabled; never supplied by a client. */
		aiProviderVersion: pg.text("ai_provider_version"),
		/** AI search only: the most postings one run reads; null is the search's default. */
		postingsPerRun: pg.integer("postings_per_run"),
	},
	(t) => [
		pg.index().on(t.enabled, t.nextRunAt),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.userId),
		pg.index().on(t.applicationId),
	],
);
export const careerJob = pg.pgTable(
	"career_job",
	{
		...owned(),
		scheduleId: pg
			.text("schedule_id")
			.notNull()
			.references(() => careerSchedule.id, { onDelete: "cascade" }),
		dueAt: pg.timestamp("due_at", { withTimezone: true }).notNull(),
		status: pg.text("status").notNull().default("queued"),
		attempts: pg.integer("attempts").notNull().default(0),
		lease: pg.text("lease"),
		leaseUntil: pg.timestamp("lease_until", { withTimezone: true }),
		error: pg.text("error"),
	},
	(t) => [
		pg.uniqueIndex().on(t.scheduleId, t.dueAt),
		pg.index().on(t.status, t.leaseUntil),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.userId),
	],
);
/**
 * A long procedure run as fixed steps (packages/api/src/features/runs). Working history: not in the account export.
 * The lease works as on `career_job`: a worker holds it while it works a step and renews it on a heartbeat.
 */
export const careerRun = pg.pgTable(
	"career_run",
	{
		...owned(),
		applicationId: applicationId(),
		procedure: pg.text("procedure").notNull(),
		/** What the run was started with, such as the interview a review is for; null when it was started with nothing. */
		input: pg.jsonb("input"),
		/** The models the user switched to for this run only; null while they are the ones it started with. */
		modelOverrides: pg.jsonb("model_overrides").$type<ModelOverrides>(),
		status: pg.text("status").$type<RunStatus>().notNull().default("queued"),
		/** The pause shown for the run: a step waiting for input first, else the provider limit that ends soonest. */
		pauseReason: pg.jsonb("pause_reason").$type<RunPause>(),
		error: pg.text("error"),
		/** How many times a worker has taken this run. */
		attempts: pg.integer("attempts").notNull().default(0),
		lease: pg.text("lease"),
		leaseUntil: pg.timestamp("lease_until", { withTimezone: true }),
		/** Not claimed before this time: a provider-limit pause's end, or the wait before a thrown step is tried again. */
		runAfter: pg.timestamp("run_after", { withTimezone: true }),
	},
	(t) => [
		pg
			.uniqueIndex("career_run_one_active_per_procedure")
			.on(t.applicationId, t.procedure)
			.where(sql`${t.status} in ('queued', 'running', 'paused')`),
		pg
			.uniqueIndex("career_run_one_active_search")
			.on(t.userId)
			.where(sql`${t.procedure} = 'role-search' and ${t.status} in ('queued', 'running', 'paused')`),
		pg.index().on(t.status, t.leaseUntil),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.userId),
		pg.index().on(t.applicationId),
	],
);
export const careerRunStep = pg.pgTable(
	"career_run_step",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		runId: pg
			.text("run_id")
			.notNull()
			.references(() => careerRun.id, { onDelete: "cascade" }),
		key: pg.text("key").notNull(),
		position: pg.integer("position").notNull(),
		status: pg.text("status").$type<RunStepStatus>().notNull().default("pending"),
		/** Tries of this step since it last finished or was retried; a worker that dies mid-step counts too. */
		attempts: pg.integer("attempts").notNull().default(0),
		/**
		 * Why this step paused, saved with the step so a worker that dies before releasing the run can't lose it. Cleared
		 * when the user resumes it, or when its provider limit has passed and it starts again.
		 */
		pauseReason: pg.jsonb("pause_reason").$type<RunPause>(),
		/** What the user gave when resuming a "needs input" pause at this step. */
		input: pg.jsonb("input"),
		output: pg.jsonb("output"),
		model: pg.text("model"),
		usage: pg.jsonb("usage").$type<RunUsage>(),
		error: pg.text("error"),
		startedAt: pg.timestamp("started_at", { withTimezone: true }),
		finishedAt: pg.timestamp("finished_at", { withTimezone: true }),
	},
	(t) => [pg.uniqueIndex().on(t.runId, t.key)],
);
/**
 * One blind reviewer's answer in a resume build's review round, saved as it lands, so a round that starts over never
 * asks a reviewer again for the PDF it already read. Working history, like `career_run`: not in the account export.
 */
export const careerBuildReview = pg.pgTable(
	"career_build_review",
	{
		...owned(),
		runId: pg
			.text("run_id")
			.notNull()
			.references(() => careerRun.id, { onDelete: "cascade" }),
		round: pg.integer("round").notNull(),
		letter: pg.text("letter").notNull(),
		connectionId: pg.text("connection_id").references(() => aiProvider.id, { onDelete: "set null" }),
		/** The model the connection was set to when it was asked. */
		model: pg.text("model").notNull(),
		/** The model the response named. */
		answeredModel: pg.text("answered_model"),
		independent: pg.boolean("independent").notNull(),
		status: pg.text("status").$type<"ran" | "failed" | "limited">().notNull(),
		reason: pg.text("reason"),
		answer: pg.text("answer"),
		fit: pg.integer("fit"),
		verdict: pg.text("verdict").$type<"yes" | "no" | "maybe">(),
		/** The sha256 of the PDF the reviewer read. */
		pdfSha256: pg.text("pdf_sha256").notNull(),
		/** Whether its answer came from a call with the page images; null when none were sent, and on older rows. */
		seenImages: pg.boolean("seen_images"),
		usage: pg.jsonb("usage").$type<RunUsage>(),
		/**
		 * When the reviewer was first found at its provider limit in this life of the round: kept through a failure in
		 * between, cleared by an answer or when the step fails the run (a retry starts a new life).
		 */
		limitedSince: pg.timestamp("limited_since", { withTimezone: true }),
		/** When the provider said this reviewer may be asked again; the round asks it no sooner. */
		limitedUntil: pg.timestamp("limited_until", { withTimezone: true }),
		/** Failed asks in this life of the round: the first ask and one re-run at most. */
		failures: pg.integer("failures").notNull().default(0),
	},
	(t) => [
		pg.uniqueIndex().on(t.runId, t.round, t.letter),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.userId),
		pg.index().on(t.connectionId),
	],
);
export const careerNotification = pg.pgTable(
	"career_notification",
	{
		...owned(),
		applicationId: applicationId(),
		key: pg.text("key").notNull(),
		/** What happened; its words are written when it's read. */
		notice: pg.jsonb("notice").notNull().$type<CareerNotice>(),
		url: pg.text("url"),
		readAt: pg.timestamp("read_at", { withTimezone: true }),
		emailedAt: pg.timestamp("emailed_at", { withTimezone: true }),
		emailAttemptedAt: pg.timestamp("email_attempted_at", { withTimezone: true }),
	},
	(t) => [
		pg.uniqueIndex().on(t.userId, t.key),
		pg.index().on(t.userId, t.createdAt),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.applicationId),
	],
);

export const careerOpportunity = pg.pgTable(
	"career_opportunity",
	{
		...owned(),
		url: pg.text("url").notNull(),
		/** Read from the posting page (its JobPosting data when it has some, else its title). */
		role: pg.text("role").notNull().default(""),
		company: pg.text("company").notNull().default(""),
		location: pg.text("location").notNull().default(""),
		snippet: pg.text("snippet").notNull(),
		/** Retrieval and posting-check provenance; null for results discovered before this metadata existed. */
		discoverySource: pg.jsonb("discovery_source").$type<DiscoverySource>(),
		/** The posting's text, saved with the application when it's tracked. */
		description: pg.text("description").notNull().default(""),
		firstSeenAt: pg.timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
		lastSeenAt: pg.timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
		dismissedAt: pg.timestamp("dismissed_at", { withTimezone: true }),
		/** Set when tracked in Applications; a tracked role never returns in later runs. */
		trackedApplicationId: pg.text("tracked_application_id").references(() => application.id, { onDelete: "set null" }),
		/** search (web discovery) or board (a watched company's job board). */
		source: pg.text("source").notNull().default("search"),
		/** Board finds: the Directory company whose board listed it. */
		companyId: pg.text("company_id").references(() => company.id, { onDelete: "set null" }),
		/** Board finds: the shared posting, which says when it closes. */
		postingId: pg.text("posting_id").references(() => jobBoardPosting.id, { onDelete: "set null" }),
		pay: pg.jsonb("pay").notNull().$type<BoardPay[]>().default([]),
		remote: pg.boolean("remote").notNull().default(false),
		postedAt: pg.timestamp("posted_at", { withTimezone: true }),
		/** The posting's own deadline, when its page gives one; Track copies it to the application. */
		closesAt: pg.timestamp("closes_at", { withTimezone: true }),
		/** Its posting disappeared from the board: out of New roles. Tracked applications aren't touched. */
		closedAt: pg.timestamp("closed_at", { withTimezone: true }),
		/** What the last AI search read in the posting; null until one did. */
		assessment: pg.jsonb("assessment").$type<RoleAssessment>(),
	},
	(t) => [
		pg.uniqueIndex().on(t.userId, t.url),
		pg.index().on(t.postingId),
		pg.index().on(t.companyId),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.trackedApplicationId),
	],
);

/** One application's live workspace state: answers, checklist ticks, questions to ask. */
export const careerWorkspace = pg.pgTable(
	"career_workspace",
	{
		applicationId: pg
			.text("application_id")
			.primaryKey()
			.references(() => application.id, { onDelete: "cascade" }),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		data: pg.jsonb("data").notNull().$type<Omit<CareerWorkspace, "submissionReview">>(),
		/** Old whole-workspace writers must not erase the first-submission receipt. */
		submissionReview: pg.jsonb("submission_review").$type<NonNullable<CareerWorkspace["submissionReview"]>>(),
		updatedAt: pg
			.timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	// Looked up when the row it points to is deleted.
	(t) => [pg.index().on(t.userId)],
);

export const careerTranscript = pg.pgTable(
	"career_transcript",
	{
		...owned(),
		applicationId: applicationId(),
		original: pg.text("original").notNull(),
		edited: pg.text("edited").notNull(),
		model: pg.text("model").notNull(),
		aiOperationId: pg.text("ai_operation_id"),
	},
	(t) => [
		pg.index().on(t.userId, t.applicationId),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.applicationId),
	],
);

/** The latest Knowledge review, one per account. */
export const careerReview = pg.pgTable("career_review", {
	userId: pg
		.text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	data: pg.jsonb("data").notNull().$type<KnowledgeReview>(),
	updatedAt: pg
		.timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
});

/** Explicitly reviewed reusable wording, independent of editable workspaces and submitted artifacts. */
export const careerAnswer = pg.pgTable(
	"career_answer",
	{
		...owned(),
		question: pg.text("question").notNull(),
		answer: pg.text("answer").notNull(),
		aiOperationIds: pg.text("ai_operation_ids").array().notNull().default([]),
		source: pg.text("source").$type<"manual" | "application" | "ai-assisted">().notNull(),
		scope: pg.text("scope").$type<"reusable" | "employer" | "application">().notNull(),
		employer: pg.text("employer").notNull(),
		applicationId: pg.text("application_id").references(() => application.id, { onDelete: "cascade" }),
		sourceApplicationId: pg.text("source_application_id").references(() => application.id, { onDelete: "set null" }),
		factIds: pg.jsonb("fact_ids").notNull().$type<string[]>(),
		storyIds: pg.jsonb("story_ids").notNull().$type<string[]>(),
		evidence: pg.jsonb("evidence").notNull().$type<AnswerEvidence[]>(),
		reviewedAt: pg.timestamp("reviewed_at", { withTimezone: true }).notNull(),
		revision: pg.integer("revision").notNull().default(1),
		/** Normalized question plus scope target, hashed by the owning service. */
		duplicateKey: pg.text("duplicate_key").notNull(),
	},
	(t) => [
		pg.uniqueIndex().on(t.userId, t.duplicateKey),
		// Looked up when the row it points to is deleted.
		pg.index().on(t.applicationId),
		pg.index().on(t.sourceApplicationId),
	],
);

// One durable receipt per reported transition of a run. Delivery clears what it says, leaving the key so deleting
// a conversation cannot make a retried event recreate it. Never exported with account history.
export const careerRunReport = pg.pgTable(
	"career_run_report",
	{
		id: pg.text("id").primaryKey(),
		ordinal: pg.bigint("ordinal", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull(),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** Null for an AI search, which reports in its own conversation. */
		applicationId: applicationId(),
		runId: pg
			.text("run_id")
			.notNull()
			.references(() => careerRun.id, { onDelete: "cascade" }),
		text: pg.text("text"),
		/** What happened, for the web to say in the user's language. Null when only the English text is known. */
		event: pg.jsonb("event").$type<ReportEvent>(),
		remind: pg.boolean("remind").notNull(),
		failures: pg.integer("failures").notNull().default(0),
		retryAt: pg.timestamp("retry_at", { withTimezone: true }).defaultNow(),
	},
	(t) => [
		pg.index().on(t.userId),
		pg.index().on(t.applicationId, t.ordinal),
		pg.index().on(t.runId),
		pg
			.index()
			.on(t.retryAt, t.ordinal)
			.where(sql`${t.retryAt} is not null`),
	],
);
