import { smoothStream } from "ai";
import { REPLY_WORD_DELAY_MS } from "./limits";

/** The stream transform the Coach and the Assistant reply through. */
export function replyPacing() {
	return smoothStream({ chunking: "word", delayInMs: REPLY_WORD_DELAY_MS });
}
