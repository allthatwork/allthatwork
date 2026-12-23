/** The applications feature's cap on a saved posting. Fixed, apart from "Text kept from one page": it's storage. */
export const MAX_POSTING_CHARS = 20_000;
/** The shortest text a paused build takes as a posting, from its box or the chat: a short reply is never one. */
export const MIN_POSTING_CHARS = 120;

/** The weekly recheck of saved postings: how often one is read, how soon again once its page is gone, and how many a tick. */
export const POSTING_CHECK_EVERY_MS = 7 * 86_400_000;
export const POSTING_GONE_AGAIN_MS = 86_400_000;
export const POSTING_CHECKS_PER_TICK = 5;
