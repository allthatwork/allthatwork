/** The conversation kept in view when the window is unknown, and the least a blank setting ever keeps. */
export const AGENT_CONTEXT_TOKEN_BUDGET = 40_000;

/**
 * With "Conversation kept in view" blank, the share of the connection's context window a reply keeps in view. Half
 * leaves room for the instructions, the Knowledge shared up front and the answer.
 */
export const CONTEXT_WINDOW_SHARE = 0.5;

/**
 * What an attachment costs the model, roughly. Providers bill an image by its pixels, not its file size, and scale big
 * ones down, so an image counts as a flat 1,500 tokens whatever its bytes: at one token per 4 bytes a phone screenshot
 * would fill the budget alone and prune every earlier tool result. A PDF or audio file counts its bytes / 4, capped.
 */
export const IMAGE_ATTACHMENT_TOKENS = 1500;
export const FILE_ATTACHMENT_TOKEN_CAP = 30_000;
export const BYTES_PER_TOKEN = 4;

/** Base64 (or a data URL) carries 3 bytes in every 4 characters. */
export const BASE64_BYTES_PER_CHAR = 3 / 4;

/**
 * How long a reply waits between words as it streams. The SDK's default is 10 ms, which on a full 8,192-token step
 * (about 6,500 words) spends over a minute of the reply time limit on pacing alone (pacing.test.ts measures it);
 * 2 ms still reads smoothly and spends about 13 seconds.
 */
export const REPLY_WORD_DELAY_MS = 2;

/** The longest conversation title, and the longest search for one: what a person types, not a budget. */
export const THREAD_TEXT_MAX = 200;

/** Bound the conversation index, including the application runs displayed beside it. */
export const THREAD_LIST_MAX = 5000;
export const ATTENTION_RUNS_MAX = 500;

/** Same default as the other paged library queries when only an offset is supplied. */
export const THREAD_PAGE_DEFAULT = 20;
