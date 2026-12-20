// A package can take hours. Only refresh visible work while it is in flight.
export const RUN_POLL_MS = 10_000;
// Give a worker time to claim a reset provider, then leave a stale deadline alone.
export const RESET_CHECKS_MS = [0, RUN_POLL_MS, 3 * RUN_POLL_MS];
export const MAX_TIMER_MS = 2_147_483_647;
