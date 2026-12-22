// Fixed numbers of the AI search. The posting's length, the time for one posting and the retries are AI limits.

/** Postings one search reads: the default, and the most a caller may ask for. */
export const SEARCH_POSTINGS = { default: 20, max: 50 } as const;

/** Searches in a row that may fail on a role's text before the role is left alone. */
export const ROLE_TRIES = 3;

/** A posting page read within this long isn't opened again. */
export const PAGE_REUSE_MS = 24 * 60 * 60_000;

/** After this long, a search still at its provider's limit ends with what it has. The next one reads the rest. */
export const SEARCH_WAIT_MAX_MS = 24 * 60 * 60_000;

/**
 * The app opens so many pages a minute for one account, and a search can need more. It waits for room, a little over
 * that minute in all, before it takes a page for unreadable.
 */
export const PAGE_ROOM_WAITS = 5;
export const PAGE_ROOM_WAIT_MS = 15_000;
