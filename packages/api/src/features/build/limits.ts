// Fixed numbers of the resume build. Each one is Dorel's rule or the agreed design, not one user's AI use.

/** How long a writer at its provider limit is left alone when the provider doesn't say (no `Retry-After`). */
export const PROVIDER_LIMIT_WAIT_MS = 15 * 60_000;

/** Tries again on the same writer after a transient failure (a timeout, a 5xx), as Dorel's `claude_step.py` does. */
export const WRITER_TRANSIENT_RETRIES = 1;

/** What a provider answers when a connection is at its limit: 402 (out of credit) and 429 (too many requests). */
export const PROVIDER_LIMIT_STATUSES: readonly number[] = [402, 429];

/**
 * What a failed call's status says about its images, since each provider words a refusal its own way. After any 4xx but
 * the `never` ones the call is made once more with the text alone: the key (401, 403), a limit (402, 429) and a timeout (408)
 * fail the same without images, while a 404 can be OpenRouter's answer for a text-only model. So it is after a 500,
 * llama.cpp's answer without its image projector, and a 501. Any other 5xx says the server is busy or down.
 */
export const IMAGE_REFUSAL_STATUSES = {
	client: { first: 400, last: 499, never: [401, 402, 403, 408, 429] as readonly number[] },
	server: [500, 501] as readonly number[],
};

/** How large a page is drawn for a model: about 920 by 1,190 pixels for a Letter page, enough to read its body text. */
export const PAGE_IMAGE_SCALE = 1.5;

/** The most pages sent as images. A longer resume goes as text only: each image makes every call of the round larger. */
export const PAGE_IMAGES_MAX = 5;

/** HTTP defines client and server errors in the 4xx and 5xx ranges. */
export const HTTP_ERROR_STATUS = { first: 400, last: 599 } as const;

/** Times the writer is asked again after the claim gate refuses a draft: once, then the run fails (Dorel's rule). */
export const DRAFT_GATE_RERUNS = 1;

/** How much of an unreadable reply's error goes back to the writer with the refusal: enough to say what to fix. */
export const UNREADABLE_REPLY_ERROR_CHARS = 1000;

/** The fewest words a base must hold to say how many fit a page: with less, its titles and spacing decide the number. */
export const BUDGET_BASE_WORDS_MIN = 100;

/** The smallest word budget worth sending: with less, a draft would be a summary and no bullet. */
export const BUDGET_WORDS_MIN = 50;

/**
 * Where in the last page's allowed range the word budget aims: the middle, so a draft somewhat over or under it still
 * passes the length check.
 */
export const BUDGET_LAST_PAGE_AIM = 0.5;

/**
 * How full a page before the last one comes out, for a base with a single page to tell: a page breaks before a bullet
 * that doesn't fit, so it is never quite full.
 */
export const BUDGET_FULL_PAGE_FILL = 0.95;

/** The draft's word budget is rounded to this: about a line of text, and no more exact than the budget is. */
export const BUDGET_WORDS_STEP = 10;

/** Reasons a failed draft's message lists before "and N more", so the whole message fits the run's error. */
export const GATE_REASONS_SHOWN = 10;

/** Times a fit step asks the writer for moves before the run fails: three fixes, then stop (Alex's rule, #189). */
export const FIT_TRIES = 3;

/** Replies in a row with no moves that settle a fit: one can be lazy, so a short page isn't accepted on its word. */
export const NO_MOVES_SETTLE = 2;

/**
 * Whole bullets one fit try may move. More than Dorel's one per try, so a draft a page too long can fit within three
 * tries; a reply with more is cut to its first ones.
 */
export const FIT_MOVES_MAX = 8;

/**
 * The score from which the AI-writing pass sends a text to be fixed: one strong tell or two weak ones in a bullet. A
 * single weak one is normal English.
 */
export const WRITING_PASS_SCORE = 20;

/** Times the support check is asked again when its reply can't be read or leaves out a sentence: once, as a reviewer is. */
export const SUPPORT_FORMAT_RETRIES = 1;

/** Times the writer is asked again for the form answers the build refused, or for a reply it couldn't read: once. */
export const ANSWERS_RERUNS = 1;

/** How much of a form's question the note repeats: enough to find it on the form. */
export const NOTE_QUESTION_CHARS = 200;

/** How many of a fact's words the note names it by. */
export const NOTE_FACT_WORDS = 8;

/** The longest such name, for a fact written without spaces, as in Japanese. */
export const NOTE_FACT_CHARS = 100;

/**
 * Facts off the page the note names without a reason; the rest are counted. Fixed, since it bounds the note and not what
 * the AI reads: a person can have hundreds of facts, and every rebuild adds a note to the same 200,000 characters.
 */
export const NOTE_FACTS_UNEXPLAINED = 20;

/** Findings the editor reports, highest rated first, as Dorel's editor prompt caps them. */
export const EDITOR_FINDINGS_MAX = 12;

/** Reviewers that must raise a finding for triage's edit to count as shared: two or more (Dorel's rule). */
export const SHARED_FINDING_REVIEWERS = 2;

/** How far after an entry's title a "continued" mark still makes it a label, as in "Acme, Platform team (continued):". */
export const TITLE_LABEL_CHARS = 40;

/** Times a reviewer whose answer lacks the FIT and INTERVIEW lines is asked again, as Dorel's `reviews.py` does. */
export const REVIEW_FORMAT_RETRIES = 1;

/** Times a short review round asks its missing reviewers once more before the run fails (Dorel's `step_reviews`). */
export const REVIEW_ROUND_RERUNS = 1;

/** How long a round waits on a reviewer at its provider limit before the run fails: 24 hours (Dorel's rule). */
export const REVIEW_WAIT_MAX_MS = 24 * 60 * 60_000;

/**
 * A fit is a percentage, 0 to this, as written: Dorel's `review_scores.py` refuses "100.4%" rather than round it. A fit
 * written as a fraction (`FIT: 0.72`) is read in hundredths of it.
 */
export const PERCENT_MAX = 100;

/** Each script's digits sit in Unicode in runs of ten, 0 to 9, which is how a digit's value is read. */
export const DIGITS_PER_SCRIPT = 10;

/**
 * How far the review score reader looks, as Dorel's `review_scores.py` does: softening words dropped before a verdict
 * ("a cautious yes"), clauses of an answer read for a verdict, words in a fit heading whose number is on the next
 * lines, and how many lines after a fit heading or an interview question hold their answer.
 */
export const REVIEW_SCORE_READING = { softeners: 3, clauses: 4, headingWords: 6, fitLines: 2, answerLines: 3 };
/** The most characters of a reviewer's reason a finished build shows: about three lines, for one that ran long. */
export const REVIEW_REASON_MAX = 280;

/**
 * The fewest letters a word keeps once an ending is taken off, when the posting's words are looked for on the page.
 * Fixed: it is spelling, not a budget. With fewer, "used" would count as "US".
 */
export const WORD_BASE_MIN = 3;
