/** More than the package procedure needs, with room for older and future steps. */
export const REPORT_STEPS_MAX = 100;

/** Delivery has its own clock and failure budget, independent of the step runner. */
export const REPORT_POLL_MS = 5000;
export const REPORT_BATCH = 25;
export const REPORT_FAILURE_LIMIT = 10;
export const REPORT_LOCK_MS = 1500;

/** Roles an AI search's report names, highest score first, and the characters it keeps of a role's or company's name. */
export const REPORT_ROLES_MAX = 5;
export const REPORT_NAME_CHARS = 100;
