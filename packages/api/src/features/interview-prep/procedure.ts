import { buildError, PDF_CHANGED } from "../build/errors";
import { defineProcedure } from "../runs/procedure";

export const INTERVIEW_PREP = "interview-prep";
export const NO_SENT_RESUME = "No sent resume is saved for this application. Pick the resume you sent to review it.";
export const NO_INTERVIEW = "Add the interview first, then start the review.";
export const NO_POSTING = "Add the job posting to this application first.";
export const NO_CONNECTION = "Connect an AI provider in Settings first.";
export const REVIEWED_PDF_CHANGED =
	"The resume's picture or fonts changed while it was being reviewed. Start the review again.";

export const REQUEST_FAILED = "The AI request failed. Check your connection and retry the review.";
export const CONNECTION_MISSING = "Add an AI connection and test it, then retry the review.";
export const RESUME_GONE = "The resume you picked is gone. Pick another one.";
export const INTERVIEW_GONE = "The interview is no longer on this application. Start the review again.";
export const REPLY_UNREADABLE = "The review's reply couldn't be read twice.";

/** The review's only round, which its reviewers' rows are saved under. */
export const REVIEW_ROUND = 1;

/** The build's reasons, in this run's words: it borrows the build's setup, review round and model calls. */
function stepError(error: unknown) {
	const reason = buildError(error);
	if (reason === PDF_CHANGED) return REVIEWED_PDF_CHANGED;
	return reason
		.replace("The build step failed", "The review step failed")
		.replace("for a build step", "for a review step")
		.replace(/retry the build/iu, (match) => match.replace("build", "review"));
}

/**
 * A fresh review of the resume the employer has, and what changed since. Each step's code loads when it first runs,
 * as the resume build's does, so the runner's registry never imports the services that load the runner.
 */
export const interviewPrep = defineProcedure({
	name: INTERVIEW_PREP,
	stepError,
	steps: [
		{ key: "setup", run: async (context) => (await import("./setup")).setup(context) },
		{ key: "review", reads: ["setup"], run: async (context) => (await import("./setup")).review(context) },
		{ key: "brief", reads: ["setup", "review"], run: async (context) => (await import("./brief")).brief(context) },
		{
			key: "finish",
			reads: ["setup", "review", "brief"],
			run: async (context) => (await import("./finish")).finish(context),
		},
	],
});
