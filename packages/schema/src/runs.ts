import z from "zod";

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
