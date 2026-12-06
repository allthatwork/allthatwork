/** Searches over several regions run one after another with this gap, so one discovery run doesn't trip the block. */
export const BUILTIN_SEARCH_GAP_MS = 1_000;

/** Search services get this much less than the web call's time limit, so their own timeout reports first. */
export const SERVICE_TIMEOUT_MARGIN_MS = 6_000;
/** The least time a search service gets, however short the web call's time limit. */
export const MIN_SERVICE_TIMEOUT_MS = 1_000;

/** The part of one page read's time limit kept for the direct reader when a reading service is set up. */
export const DIRECT_READER_RESERVE_MS = 5_000;
