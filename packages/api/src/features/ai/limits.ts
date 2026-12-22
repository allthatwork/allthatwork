/**
 * The longest passage the writing review may rewrite. A rewrite replaces the whole passage, so a passage is sent whole
 * or not at all: the client leaves longer ones out, and the review only reads them in the resume's text.
 */
export const MAX_PASSAGE_CHARS = 4_000;
/** The most passages one writing review takes: a long resume's bullets and paragraphs. */
export const MAX_PASSAGES = 120;
/** Roughly a very long resume. The client truncates the extracted text to this before sending. */
export const MAX_EXTRACTED_TEXT_CHARS = 50_000;
/** The most resume-check findings one writing review takes. The client sends no more than this. */
export const MAX_FINDINGS = 120;

/** Writing review: what one review keeps of each list. They size the review panel's sections. */
export const REVIEW_STRENGTHS = 8;
export const REVIEW_MISSING_CONCEPTS = 15;
export const REVIEW_JOB_MATCH_STRENGTHS = 10;

/** The most of a line Improve rewrites, and the most of the field around it the model reads. */
export const IMPROVE_LINE_CHARS = 10_000;
export const IMPROVE_CONTEXT_CHARS = 10_000;
/** The field Improve accepts before cutting it around the line: a sanity cap on the request, far above a real field. */
export const IMPROVE_FIELD_CHARS = 200_000;
/** The share of the spare context put before the line: half, so the line sits in the middle. */
export const IMPROVE_CONTEXT_BEFORE_SHARE = 0.5;

/** The output budget for testing a reasoning model's connection: enough to reason a little and still answer. */
export const TEST_CONNECTION_REASONING_MAX_OUTPUT_TOKENS = 4096;

/** Strings capped at this many characters or more are cut at a word; shorter caps are labels, cut exactly. */
export const WORD_CUT_FROM = 200;
/**
 * A word cut keeps at least this share of the cap. One very long "word" (a URL, an unbroken string) is cut where it
 * is rather than losing most of the text.
 */
export const WORD_CUT_MIN_SHARE = 0.5;

/** Retries of the one call that fixes stock phrases in a draft: none, since the draft is already there to return. */
export const WRITING_FIX_RETRIES = 0;
/**
 * The share of a paragraph's words its fix must keep. Rewording drops a word or two; a fix well under this left out
 * something the draft said.
 */
export const WRITING_FIX_MIN_WORDS_SHARE = 0.75;

/**
 * What a request on the server's connection counts for until its real tokens are known, and for good when they never
 * arrive. Fixed, because it only has to be near a typical request (a posting, a resume and an answer): the real count
 * replaces it, and the budget itself is the operator's setting.
 */
export const AI_BUDGET_RESERVE_TOKENS = { input: 20_000, output: 4_000 } as const;
/** Costs are counted in millionths of a dollar, so a sum is exact. A unit and a percentage, not limits. */
export const MICROS_PER_USD = 1_000_000;
export const BUDGET_USED_UP_PERCENT = 100;

/** The year behind a day named without one, when a budget starts again. Fixed: a leap year has every day, and it is never shown. */
export const LEAP_YEAR = 2000;
