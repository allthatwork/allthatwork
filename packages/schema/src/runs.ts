import z from "zod";
import { buildClassificationSchema } from "./build";

/** Why a run stopped to wait, and the step it stopped at. Saved on `career_run.pause_reason`. */
export type RunPause =
	| { kind: "needs-input"; needs: string; step: string }
	/** `detail` is what the step said about the limit, such as the resume build's writers that were limited. */
	| { kind: "provider-limit"; until: string; step: string; detail?: unknown };

/** What a step's model calls used, as the AI SDK reports it. Saved on `career_run_step.usage`. */
export type RunUsage = { inputTokens?: number; outputTokens?: number; totalTokens?: number };

export const RUN_STATUSES = ["queued", "running", "paused", "completed", "failed", "canceled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** A run in one of these is active: an application has at most one active run of each procedure. */
export const ACTIVE_RUN_STATUSES = ["queued", "running", "paused"] as const satisfies readonly RunStatus[];

export const RUN_STEP_STATUSES = ["pending", "running", "done", "failed", "stale"] as const;
export type RunStepStatus = (typeof RUN_STEP_STATUSES)[number];

/** A connection as a run names it. */
export const runConnectionSchema = z.object({ id: z.string().min(1), label: z.string(), model: z.string() });
/**
 * The connections chosen for one run after it started, with "Switch model". Saved on `career_run.model_overrides`, null
 * while nothing was switched. Strict, so a value this version can't read is an error and never a switch that is ignored.
 */
export const modelOverridesSchema = z.strictObject({
	writer: runConnectionSchema.optional(),
	/** By the reviewer's letter. */
	reviewers: z.record(z.string(), runConnectionSchema).optional(),
});
export type ModelOverrides = z.infer<typeof modelOverridesSchema>;

/**
 * Why a run failed, as the web translates it. A new failure text needs a code here, its English in the API's
 * `features/runs/words.ts` and its message in the web's `features/runs/words.ts`.
 */
export const RUN_FAILURE_CODES = [
	"unknown",
	"status",
	"request-failed",
	"timed-out",
	"connection-unavailable",
	"no-connection",
	"models-unreadable",
	"lanes-changed",
	"copy-unavailable",
	"copy-public",
	"copy-locked",
	"copy-changed",
	"posting-closed",
	"application-gone",
	"no-resume",
	"worker-stopped",
	"procedure-changed",
	"procedure-gone",
	"package-too-large",
	"shared-id",
	"draft-unreadable",
	"draft-refused",
	"draft-unsupported",
	"editor-unreadable",
	"editor-refused",
	"triage-unreadable",
	"triage-refused",
	"review-timeout",
	"few-reviewers",
	"no-facts",
	"layout-fails",
	"layout-failed",
	"base-too-long",
	"nothing-to-remove",
	"still-too-long",
	"still-too-short",
	"search-connection-changed",
	"search-no-knowledge",
	"search-no-target-roles",
	"search-replies-unreadable",
	"search-timed-out",
	"search-changed",
	"search-failed",
] as const;
export type RunFailureCode = (typeof RUN_FAILURE_CODES)[number];

const count = z.number().int().nonnegative();

/** The values a failure's sentence uses: numbers and fixed words only, never a name or a model's text. */
export const runFailureValuesSchema = z.object({
	status: count.optional().describe("The AI provider's HTTP status."),
	pages: count.optional().describe("Pages the resume has."),
	target: count.optional().describe("Pages it should have."),
	layoutPages: count.optional().describe("Pages the base resume's layout has, when that is more than the target."),
	lastPage: count.optional().describe("How full the last page is, in percent."),
	lengthFrom: z.enum(["resume", "account"]).optional().describe("Whose Resume length the build read."),
});
export type RunFailureValues = z.infer<typeof runFailureValuesSchema>;

/** What a reviewer's note says. */
export const RUN_NOTE_CODES = ["waiting", "provider-limit", "no-review", "shared-model"] as const;
export type RunNoteCode = (typeof RUN_NOTE_CODES)[number];

/** What a finished step did, with the values its sentence uses. The ones from `targets` on are an AI search's. */
export const runSummarySchema = z.discriminatedUnion("code", [
	z.object({ code: z.literal("skipped") }),
	z.object({ code: z.literal("posting-saved") }),
	z.object({ code: z.literal("draft"), classification: buildClassificationSchema }),
	z.object({ code: z.literal("pages"), pages: count, target: count }),
	z.object({ code: z.literal("terms"), matched: count, total: count }),
	z.object({ code: z.literal("edited"), changed: z.boolean() }),
	z.object({ code: z.literal("reviewers"), answered: count, total: count }),
	z.object({ code: z.literal("answers"), drafted: count }),
	z.object({ code: z.literal("note-prepared") }),
	z.object({ code: z.literal("targets"), roles: count }),
	z.object({ code: z.literal("chosen"), roles: count }),
	z.object({
		code: z.literal("titles"),
		titles: count,
		over: count,
		dropped: count,
		companies: count.describe("Companies that couldn't be read."),
		web: z
			.object({ failed: count, cutShort: z.boolean() })
			.nullable()
			.describe("The web searches that failed; null when web search was skipped."),
	}),
	z.object({ code: z.literal("shortlist"), picked: count, now: count, waiting: count, missed: count }),
	z.object({
		code: z.literal("opened"),
		open: count,
		closed: count,
		unchecked: count,
		notOne: count.describe("Pages that weren't a posting."),
		known: count,
	}),
	z.object({ code: z.literal("terms-read"), read: count, kept: count, failed: count, left: count }),
	z.object({ code: z.literal("scored"), scored: count, leftOut: count, failed: count, left: count }),
	z.object({
		code: z.literal("found"),
		terms: count,
		scored: count,
		good: count,
		leftOut: count,
		closed: count,
		failed: count,
		left: count,
	}),
]);
export type RunSummary = z.infer<typeof runSummarySchema>;
