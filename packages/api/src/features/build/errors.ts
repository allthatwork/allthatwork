import { APICallError, RetryError } from "ai";
import { StepFailed } from "../runs/procedure";
import { HTTP_ERROR_STATUS } from "./limits";

export const LANES_CHANGED =
	"The lanes changed during the build. Check the application's lanes and your preferences before retrying.";
export const SHARED_ID = "Two entries of the base resume share";
export const PDF_CHANGED =
	"The resume copy is no longer the one the build fitted: it was changed after the fit step, so the reviewers would read another PDF. Start a new build to review the copy as it is now.";
export const EDITOR_BROKE_RULE = "The editor broke a rule:";
export const EDITOR_UNREADABLE = "The editor's reply couldn't be read.";
export const TRIAGE_UNREADABLE = "Triage's reply couldn't be read.";
export const TRIAGE_BROKE_RULE = "Triage broke a rule:";
export const SUPPORT_REFUSED = "The support check refused the draft twice:";
export const CALL_TIMEOUT_PREFIX = "The AI didn't finish within the ";
export const REVIEW_TIMEOUT = "still at the provider limit after 24 hours of waiting";

/** Like StepFailed, carries a reason written for the user, but allows automatic retries. */
export class RetryBuildError extends Error {}

const providerCause = (error: unknown) => (RetryError.isInstance(error) ? error.lastError : error);

/** "Status 503" for a provider's refusal, else null. Its own words can echo prompts or credentials. */
export function httpStatus(error: unknown) {
	const cause = providerCause(error);
	const status = APICallError.isInstance(cause) ? cause.statusCode : undefined;
	return status && Number.isInteger(status) && status >= HTTP_ERROR_STATUS.first && status <= HTTP_ERROR_STATUS.last
		? "Status " + status
		: null;
}

export function buildError(error: unknown) {
	if (error instanceof StepFailed || error instanceof RetryBuildError) return error.message;
	if (APICallError.isInstance(providerCause(error)))
		return httpStatus(error) ?? "The AI request failed. Check your connection and retry the build.";
	return "The build step failed. Retry the build.";
}
