import { APICallError, RetryError } from "ai";
import { StepFailed } from "../runs/procedure";
import { HTTP_ERROR_STATUS } from "./limits";

/** Like StepFailed, carries a reason written for the user, but allows automatic retries. */
export class RetryBuildError extends Error {}

/** A provider can echo prompts or credentials. Only use its numeric HTTP status. */
export function buildError(error: unknown) {
	if (error instanceof StepFailed || error instanceof RetryBuildError) return error.message;
	const cause = RetryError.isInstance(error) ? error.lastError : error;
	if (APICallError.isInstance(cause)) {
		const status = cause.statusCode;
		if (status && Number.isInteger(status) && status >= HTTP_ERROR_STATUS.first && status <= HTTP_ERROR_STATUS.last)
			return "Status " + status;
		return "The AI request failed. Check your connection and retry the build.";
	}
	return "The build step failed. Retry the build.";
}
