import type { RunFailureCode, RunFailureValues } from "@reactive-resume/schema/runs";
import { APICallError, RetryError } from "ai";
import { escapeRegex } from "@reactive-resume/utils/string";
import { StepFailed } from "../runs/procedure";
import { FIT_TRIES, HTTP_ERROR_STATUS } from "./limits";

export const LANES_CHANGED =
	"The lanes changed during the build. Check the application's lanes and your preferences before retrying.";
export const SHARED_ID = "Two entries of the base resume share";
export const PDF_CHANGED =
	"The resume copy is no longer the one the build fitted: it was changed after the fit step, so the reviewers would read another PDF. Start a new build to review the copy as it is now.";
export const EDITOR_BROKE_RULE = "The editor broke a rule:";
export const DRAFT_UNREADABLE = "The draft's reply couldn't be read.";
export const EDITOR_UNREADABLE = "The editor's reply couldn't be read.";
export const TRIAGE_UNREADABLE = "Triage's reply couldn't be read.";
export const TRIAGE_BROKE_RULE = "Triage broke a rule:";
export const SUPPORT_REFUSED = "The support check refused the draft twice:";
export const CONNECTION_UNAVAILABLE =
	"This step's AI connection is no longer available. Choose another model, or fix the connection in Settings → AI and retry.";
export const CALL_TIMEOUT_PREFIX = "The AI didn't finish within the ";
export const REVIEW_TIMEOUT = "still at the provider limit after 24 hours of waiting";

/** Why a build has no second review round when the first one's triage had nothing to change. */
export const unchanged = (round: number) => `round ${round}'s triage changed nothing`;

/** Whose length the build read: the resume's own, or the account's. */
export type LengthFrom = "resume" | "account";
/** What a length message says: page counts and whose length it is, so no name or model text can be in one. */
type LengthFacts = { pages: number; target: number; from: LengthFrom | undefined };

export const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });
export const pageCount = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;
/** Where the person changes the length. Runs saved before setup recorded whose it was point at the account's. */
const place = (from: LengthFrom | undefined) =>
	from === "resume" ? "the base resume's Design → Page" : "Settings → Preferences";
const AFTER_TRIES = `after ${["one", "two", "three", "four", "five"][FIT_TRIES - 1] ?? FIT_TRIES} tries`;

export const NO_FACTS =
	"This build has no facts to write from. Add or import some in Career → Knowledge, or switch on the ones you have, then choose Start over.";
export const LAYOUT_FAILS = `The layout still fails ${AFTER_TRIES}. The targeting note says which check. Retry asks again.`;

/** The base can't reach the length, whatever a draft leaves out. `layoutPages` is how many pages the build's layout has. */
export const baseTooLong = ({ pages, target, from, layoutPages }: LengthFacts & { layoutPages: number }) =>
	`The resume this build starts from can't get shorter than ${pageCount(pages)}, and its length is set to ${target}. Set Resume length to ${pages} in ${place(from)}, or shorten that resume, then choose Start over.${layoutPages > target ? ` Its layout has ${layoutPages} pages: Design → Page → Pages and sections merges them.` : ""}`;

/** Too long with no bullet left to remove. */
export const nothingToRemove = ({ pages, target, from }: LengthFacts) =>
	`The resume runs to ${pageCount(pages)} with nothing left this build may remove, and its length is set to ${target}. Raise Resume length in ${place(from)}, or shorten the parts a build doesn't change, such as education, custom sections and the sidebar. Then choose Start over.`;

/** Too long after the last try. */
export const stillTooLong = ({ pages, target, from }: LengthFacts) =>
	`The resume still runs to ${pageCount(pages)} ${AFTER_TRIES}, and its length is set to ${target}. Retry asks again. Or raise Resume length in ${place(from)} and choose Start over.`;

/** Too short after the last try. `lastPage` is how full the last page is, such as "35%". */
export const tooShortText = ({ pages, target, from, lastPage }: LengthFacts & { lastPage: string }) =>
	`The resume is still too short ${AFTER_TRIES}: ${pageCount(pages)} for a length of ${target}, the last page ${lastPage} full. Retry asks again. Or add facts in Career → Knowledge or lower Resume length in ${place(from)}, then choose Start over.`;
/** The same from the measured page: `lastPageFill` is 0 to 1. */
export const stillTooShort = ({ lastPageFill, ...facts }: LengthFacts & { lastPageFill: number }) =>
	tooShortText({ ...facts, lastPage: percent.format(lastPageFill) });

/**
 * Every wording of the messages above (0 pages is the plural), any number in place of theirs, and what those numbers are
 * in order. The one with the base's layout comes before the one without.
 */
const lengthMessages = (["account", "resume"] as const)
	.flatMap((from) =>
		[0, 1].flatMap((pages) => {
			const facts = { pages, target: 0, from };
			return [
				lengthPattern("base-too-long", baseTooLong({ ...facts, layoutPages: 1 }), from, [
					"pages",
					"target",
					"pages",
					"layoutPages",
				]),
				lengthPattern("base-too-long", baseTooLong({ ...facts, layoutPages: 0 }), from, ["pages", "target", "pages"]),
				lengthPattern("nothing-to-remove", nothingToRemove(facts), from, ["pages", "target"]),
				lengthPattern("still-too-long", stillTooLong(facts), from, ["pages", "target"]),
				lengthPattern("still-too-short", stillTooShort({ ...facts, lastPageFill: 0 }), from, [
					"pages",
					"target",
					"lastPage",
				]),
			];
		}),
	)
	.concat(lengthPattern("no-facts", NO_FACTS), lengthPattern("layout-fails", LAYOUT_FAILS));

function lengthPattern(
	code: RunFailureCode,
	message: string,
	lengthFrom?: LengthFrom,
	numbers: Exclude<keyof RunFailureValues, "lengthFrom">[] = [],
) {
	return { code, lengthFrom, numbers, start: new RegExp(`^${escapeRegex(message).replace(/\d+/g, "(\\d+)")}`) };
}

/** The length message a run's error starts with, as its code and its numbers without the name and the checks after it, or null. */
export function lengthMessage(error: string): { code: RunFailureCode; values?: RunFailureValues } | null {
	for (const { code, lengthFrom, numbers, start } of lengthMessages) {
		const found = start.exec(error);
		if (!found) continue;
		if (!lengthFrom) return { code };
		return {
			code,
			values: { lengthFrom, ...Object.fromEntries(numbers.map((name, index) => [name, Number(found[index + 1])])) },
		};
	}
	return null;
}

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

/** What stopped one request of a build that goes on without its answer: there is nothing to retry. */
export function requestError(error: unknown) {
	if (error instanceof StepFailed || error instanceof RetryBuildError) return error.message;
	return httpStatus(error) ?? "The AI request failed. Check this connection in Settings → AI.";
}

export function buildError(error: unknown) {
	if (error instanceof StepFailed || error instanceof RetryBuildError) return error.message;
	if (APICallError.isInstance(providerCause(error)))
		return httpStatus(error) ?? "The AI request failed. Check your connection and retry the build.";
	return "The build step failed. Retry the build.";
}
