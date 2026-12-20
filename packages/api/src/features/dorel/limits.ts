/** More than the package procedure needs, with room for older and future steps. */
export const REPORT_STEPS_MAX = 100;

/** Delivery has its own clock and failure budget, independent of the step runner. */
export const REPORT_POLL_MS = 5000;
export const REPORT_BATCH = 25;
export const REPORT_FAILURE_LIMIT = 10;
export const REPORT_LOCK_MS = 1500;
