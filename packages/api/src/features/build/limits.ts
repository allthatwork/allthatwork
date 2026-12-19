// Fixed numbers of the resume build. Each one is Dorel's rule or the agreed design, not one user's AI use.

/** How long a writer at its provider limit is left alone when the provider doesn't say (no `Retry-After`). */
export const PROVIDER_LIMIT_WAIT_MS = 15 * 60_000;

/** Tries again on the same writer after a transient failure (a timeout, a 5xx), as Dorel's `claude_step.py` does. */
export const WRITER_TRANSIENT_RETRIES = 1;

/** What a provider answers when a connection is at its limit: 402 (out of credit) and 429 (too many requests). */
export const PROVIDER_LIMIT_STATUSES: readonly number[] = [402, 429];

/** Times the writer is asked again after the claim gate refuses a draft: once, then the run fails (Dorel's rule). */
export const DRAFT_GATE_RERUNS = 1;

/** How much of an unreadable reply's error goes back to the writer with the refusal: enough to say what to fix. */
export const UNREADABLE_REPLY_ERROR_CHARS = 1000;

/** Reasons a failed draft's message lists before "and N more", so the whole message fits the run's error. */
export const GATE_REASONS_SHOWN = 10;

/** Times a fit step asks the writer for moves before the run fails: three fixes, then stop (Alex's rule, #189). */
export const FIT_TRIES = 3;

/**
 * Whole bullets one fit try may move. More than Dorel's one per try, so a draft a page too long can fit within three
 * tries; a reply with more is cut to its first ones.
 */
export const FIT_MOVES_MAX = 8;

/** Findings the editor reports, highest rated first, as Dorel's editor prompt caps them. */
export const EDITOR_FINDINGS_MAX = 12;
