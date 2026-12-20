// A package can take hours. Only refresh visible work while it is in flight.
export const RUN_POLL_MS = 10_000;
// After the quick reset checks, another run can still be holding the account lease.
export const RESET_CHECKS_MS = [0, RUN_POLL_MS, 3 * RUN_POLL_MS];
export const OVERDUE_POLL_MS = 60_000;
export const MAX_TIMER_MS = 2_147_483_647;
