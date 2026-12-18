/** Why a run stopped to wait, and the step it stopped at. Saved on `career_run.pause_reason`. */
export type RunPause =
	| { kind: "needs-input"; needs: string; step: string }
	| { kind: "provider-limit"; until: string; step: string };

/** What a step's model calls used, as the AI SDK reports it. Saved on `career_run_step.usage`. */
export type RunUsage = { inputTokens?: number; outputTokens?: number; totalTokens?: number };

export const RUN_STATUSES = ["queued", "running", "paused", "completed", "failed", "canceled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** A run in one of these holds its application: only one per application at a time. */
export const ACTIVE_RUN_STATUSES = ["queued", "running", "paused"] as const satisfies readonly RunStatus[];

export const RUN_STEP_STATUSES = ["pending", "running", "done", "failed", "stale"] as const;
export type RunStepStatus = (typeof RUN_STEP_STATUSES)[number];
