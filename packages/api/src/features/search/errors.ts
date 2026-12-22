import { CALL_TIMEOUT_PREFIX, httpStatus, RetryBuildError } from "../build/errors";
import { StepFailed } from "../runs/procedure";

export const CONNECTION_CHANGED = "The AI connection changed since this search started. Start a new search.";
export const NO_KNOWLEDGE = "Add facts to Knowledge first, so roles can be scored.";
export const NO_TARGET_ROLES = "Add target roles in Preferences first.";
export const SEARCH_UNAVAILABLE = "The AI search isn't available on this server.";
export const SEARCH_CHANGED = "The AI search changed since this one started. Start a new search.";
export const REPLIES_UNREADABLE = "The AI's replies couldn't be read. Choose another model, then start a new search.";
/** Names the limit a search uses, by its label in Settings; a build's calls have their own. */
export const SEARCH_TIMED_OUT =
	'The AI didn\'t finish within the time limit. Raise "Time limit for Fit, Apply and other actions" in Settings → AI & developer → AI limits, or use a faster model, then start a new search.';
export const SEARCH_FAILED = "The AI search couldn't finish. Try again.";

/** No reply in every try could be read as what was asked for. */
export class UnreadableReplies extends Error {
	constructor() {
		super(REPLIES_UNREADABLE);
	}
}

/** The reason saved for a failed step. A provider's own words can echo the posting, so only its status is kept. */
export function searchError(error: unknown) {
	if (error instanceof StepFailed || error instanceof UnreadableReplies) return error.message;
	if (error instanceof RetryBuildError && error.message.startsWith(CALL_TIMEOUT_PREFIX)) return SEARCH_TIMED_OUT;
	return httpStatus(error) ?? SEARCH_FAILED;
}
