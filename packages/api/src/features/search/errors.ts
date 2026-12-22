import { CALL_TIMEOUT_PREFIX, httpStatus, RetryBuildError } from "../build/errors";
import { StepFailed } from "../runs/procedure";

export const CONNECTION_CHANGED = "The AI connection changed since this search started. Start a new search.";
export const TERMS_UNREADABLE = "The AI's replies couldn't be read. Choose another model, then start a new search.";
/** Names the limit a search uses, by its label in Settings; a build's calls have their own. */
export const SEARCH_TIMED_OUT =
	'The AI didn\'t finish within the time limit. Raise "Time limit for Fit, Apply and other actions" in Settings → AI & developer → AI limits, or use a faster model, then start a new search.';
export const SEARCH_FAILED = "The AI search couldn't finish. Try again.";

/** No reply in every try could be read as terms. */
export class UnreadableTerms extends Error {
	constructor() {
		super(TERMS_UNREADABLE);
	}
}

/** The reason saved for a failed step. A provider's own words can echo the posting, so only its status is kept. */
export function searchError(error: unknown) {
	if (error instanceof StepFailed || error instanceof UnreadableTerms) return error.message;
	if (error instanceof RetryBuildError && error.message.startsWith(CALL_TIMEOUT_PREFIX)) return SEARCH_TIMED_OUT;
	return httpStatus(error) ?? SEARCH_FAILED;
}
