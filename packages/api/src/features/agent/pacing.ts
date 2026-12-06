import { smoothStream } from "ai";
import { REPLY_WORD_DELAY_MS } from "./limits";

export function replyPacing() {
	return smoothStream({ chunking: "word", delayInMs: REPLY_WORD_DELAY_MS });
}
