// Fixed numbers of the step runner. They stay fixed: they pace the server's own worker, not one user's AI use.

/** How many times a step is tried (a throw, or its worker dying) before the run fails at it. */
export const RUN_STEP_ATTEMPTS = 3;

/** How long a claim holds a run. The heartbeat renews it while a step works, so a long step keeps its run. */
export const RUN_LEASE_MS = 5 * 60_000;

/** How often the worker renews the lease while a step works: well inside one lease, so one missed beat is harmless. */
export const RUN_HEARTBEAT_MS = 60_000;

/** The worker's pause between claims when it found nothing to do or its claim failed. */
export const RUN_WORKER_IDLE_MS = 5_000;

/** How long a run waits before a step that threw is tried again. */
export const RUN_RETRY_DELAY_MS = 30_000;

/** Waiting runs looked at per claim; runs whose owner is busy or locked are skipped, not waited on. */
export const RUN_CLAIM_CANDIDATES = 20;

/** A step's saved error is cut to this many characters. */
export const RUN_ERROR_CHARS = 2_000;

/** The most runs `forApplication` lists, newest first. Each queuing of a job makes one, so a job rarely has more. */
export const RUNS_FOR_APPLICATION_MAX = 50;
