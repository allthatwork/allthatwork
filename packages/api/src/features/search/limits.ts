import { ROLE_SEARCH_POSTINGS_DEFAULT, ROLE_SEARCH_POSTINGS_MAX } from "@reactive-resume/schema/role-search";

// Fixed numbers of the AI search. The posting's length, the time for one posting and the retries are AI limits.

/** Postings one search reads: the default, and the most a caller may ask for. */
export const SEARCH_POSTINGS = { default: ROLE_SEARCH_POSTINGS_DEFAULT, max: ROLE_SEARCH_POSTINGS_MAX } as const;

/** How far back the first search looks for new postings. A later one starts where the last completed one stopped. */
export const SEARCH_FIRST_LOOK_DAYS = 7;
export const SEARCH_FIRST_LOOK_MS = SEARCH_FIRST_LOOK_DAYS * 24 * 60 * 60_000;

/** Web searches in one run, one for each target role. Each can cost the user, and all share the step's time limit. */
export const SEARCH_WEB_QUERIES = 10;

/** Sites that list other companies' postings. A role found on one is looked for on the employer's own page. */
export const GENERAL_JOB_SITES = [
	/(?:^|\.)linkedin\.com$/,
	/(?:^|\.)indeed\.[a-z.]+$/,
	/(?:^|\.)glassdoor\.[a-z.]+$/,
	/(?:^|\.)ziprecruiter\.[a-z.]+$/,
	/(?:^|\.)dice\.com$/,
	/(?:^|\.)wellfound\.com$/,
	/(?:^|\.)welcometothejungle\.com$/,
];

/** Searches in a row that may fail on a role's page or text before the role is left alone. */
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

/** A score is out of this many. */
export const SCORE_MAX = 100;

/** The note beside a score: two or three sentences on a role's row. */
export const SCORE_NOTE_CHARS = 400;

/** Strengths and gaps kept for a role: as many as someone reads before deciding to open it. */
export const SCORE_STRENGTHS_MAX = 6;
export const SCORE_GAPS_MAX = 6;

/** Jobs of the user's resume sent with a role, the newest first: a whole career, for the years a posting asks for. */
export const SCORE_JOBS_MAX = 20;

/** One strength or gap: a sentence or two. */
export const SCORE_LINE_CHARS = 300;

/** The left-out list: roles read within this many days, and the most it returns, the last read first. */
export const LEFT_OUT_DAYS = 90;
export const LEFT_OUT_MS = LEFT_OUT_DAYS * 24 * 60 * 60_000;
export const LEFT_OUT_MAX = 500;
