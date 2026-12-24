import { expect, it } from "vite-plus/test";
import { APICallError } from "ai";
import fc from "fast-check";
import { RESUME_PAGES } from "@reactive-resume/utils/resume-pages";
import { budgetUsedUp } from "../ai/errors";
import {
	baseTooLong,
	CONNECTION_UNAVAILABLE,
	LAYOUT_FAILS,
	NO_FACTS,
	nothingToRemove,
	PDF_CHANGED,
	REVIEW_TIMEOUT,
	SHARED_ID,
	stillTooLong,
	stillTooShort,
} from "../build/errors";
import { CallTimedOut } from "../build/model";
import { resumePackage } from "../build/procedure";
import * as reviewErrors from "../interview-prep/procedure";
import * as searchErrors from "../search/errors";
import { roleSearch } from "../search/procedure";
import { OVERRIDES_UNREADABLE, StepFailed } from "./procedure";
import { failure as why, STEP_LABELS, summaryText } from "./words";

const failure = (error: string | null) => why(error).text;

const names = 'the id "e1": "Lead at Cascade" and "Associate at Cascade", so the build can\'t tell them apart.';

it.each([
	["old", "or choose another base resume, then retry the build."],
	["new", "or choose another base resume, then choose Start over."],
])("points a shared id at Start over without naming the entries (%s error)", (_wording, end) => {
	const shown = failure(`Two entries of the base resume share ${names} Re-create one of them in the resume, ${end}`);
	expect(shown).toBe(
		"Two entries of the base resume share an id, so the build can't tell them apart. Re-create one of them in the resume, then choose Start over.",
	);
});

it("says what Retry and Start over do after a triage edit failed the claim check", () => {
	const shown =
		"A triage edit failed the claim check. Retry asks triage again. After changing facts or rules, choose Start over.";
	expect(failure('Triage broke a rule: The user rejected the claim "game director".')).toBe(shown);
	expect(shown).not.toContain("game director");
});

it.each([
	["now", "The draft's reply couldn't be read."],
	["in runs that failed before", "The claim gate refused the draft twice:"],
])("says a draft reply couldn't be read, not that it failed the claim check, as saved %s", (_when, lead) => {
	expect(failure(`${lead} The reply must be one JSON object with targeting and draft, in the shape asked for.`)).toBe(
		"The model's answer couldn't be read. Retry to ask again. If it keeps failing, choose another model for the writer in Settings and start over.",
	);
	expect(failure('The claim gate refused the draft twice: The user rejected the claim "game director".')).toBe(
		"The draft failed the claim check.",
	);
});

it("shows what to do when a switched run's connection or saved choice can't be used", () => {
	expect(failure(CONNECTION_UNAVAILABLE)).toBe(
		"This step's AI connection is no longer available. Choose another model, or fix the connection in Settings → AI and retry.",
	);
	expect(failure(OVERRIDES_UNREADABLE)).toBe("The models chosen for this run can't be read. Start the build over.");
});

it("keeps the fixed messages of runs that failed before, and hides any other error", () => {
	const lanes =
		"The lanes changed during the build. Check the application's lanes and your preferences before retrying.";
	expect(failure(lanes)).toBe(lanes);
	expect(failure("The reviewed resume changed in private")).toBe("The run could not finish.");
	expect(failure(null)).toBe("The run could not finish.");
});

it("shows each error an AI search can end with as it was saved, a bare status as a sentence, with nothing about builds", () => {
	const { searchError, UnreadableReplies, ...messages } = searchErrors;
	const saved = [
		searchError(new CallTimedOut(120)),
		searchError(new UnreadableReplies()),
		searchError(new StepFailed(messages.CONNECTION_CHANGED)),
		searchError(new StepFailed(messages.NO_KNOWLEDGE)),
		searchError(new StepFailed(messages.NO_TARGET_ROLES)),
		searchError(new StepFailed(messages.SEARCH_CHANGED)),
		searchError(new Error("made-up provider words echoing the posting")),
	];
	// Every fixed message the search has is one of them, so a new one can't be left out here.
	expect([...saved].sort()).toEqual(Object.values(messages).sort());
	for (const error of [
		...saved,
		searchError(new StepFailed("Status 401")),
		"The worker stopped while running this step.",
		"The procedure changed since this run started.",
		"This run's procedure no longer exists.",
	]) {
		expect(failure(error)).toBe(error.startsWith("Status ") ? `${error}.` : error);
		expect(error).not.toMatch(/build|resume|Start over/i);
	}
});

it("shows what stopped an interview review, with nothing about a build", () => {
	const { stepError } = reviewErrors.interviewPrep;
	if (!stepError) throw new Error("Missing the review's own words");
	const saved = [
		reviewErrors.NO_SENT_RESUME,
		reviewErrors.NO_POSTING,
		reviewErrors.RESUME_GONE,
		reviewErrors.INTERVIEW_GONE,
		"The application is gone.",
	];
	for (const error of saved) expect(failure(stepError(new StepFailed(error)))).toBe(error);
	const shown = (error: Error) => failure(stepError(error));
	expect(shown(new StepFailed(PDF_CHANGED))).toBe(reviewErrors.REVIEWED_PDF_CHANGED);
	expect(shown(new StepFailed("Add an AI connection and test it, then retry the build."))).toBe(
		"Add an AI connection and test it, then retry the review.",
	);
	expect(shown(new APICallError({ message: "PRIVATE", url: "https://ai.example.test", requestBodyValues: {} }))).toBe(
		"The AI request failed. Check your connection and retry the review.",
	);
	// The rule it broke can repeat the model's reply, so it stays off the screen.
	expect(shown(new StepFailed(`${reviewErrors.REPLY_UNREADABLE} PRIVATE`))).toBe(
		"The review's reply couldn't be read twice.",
	);
	expect(shown(new StepFailed(`reviewer A (PRIVATE) ${REVIEW_TIMEOUT}, since`))).toBe(
		"Too few reviews came in after 24 hours. Check your provider limits before retrying.",
	);
	expect(shown(new Error("PRIVATE"))).toBe("The run could not finish.");
});

it("gives an AI search that timed out before the settings page was renamed the code and words of one that times out now", () => {
	const old =
		'The AI didn\'t finish within the time limit. Raise "Time limit for Fit, Apply and other actions" in Settings → AI & developer → AI limits, or use a faster model, then start a new search.';
	expect(why(old)).toEqual({
		code: "search-timed-out",
		values: null,
		text: 'The AI didn\'t finish within the time limit. Raise "Time limit for Fit, Apply and other actions" in Settings → AI → AI limits, or use a faster model, then start a new search.',
	});
	expect(why(old)).toEqual(why(searchErrors.searchError(new CallTimedOut(120))));
	expect(why(new CallTimedOut(120).message).code).toBe("timed-out");
});

it("names the build's own time limit when a build call timed out", () => {
	expect(failure(new CallTimedOut(120).message)).toContain("the time limit for one build call");
});

const pages = fc.integer({ min: RESUME_PAGES.min, max: RESUME_PAGES.max + 1 });
const lengthMessage = fc
	.record({
		pages,
		target: pages,
		from: fc.constantFrom("account" as const, "resume" as const, undefined),
		layoutPages: pages,
		lastPageFill: fc.double({ min: 0, max: 1, noNaN: true }),
	})
	.chain((facts) =>
		fc.constantFrom(
			NO_FACTS,
			LAYOUT_FAILS,
			baseTooLong(facts),
			nothingToRemove(facts),
			stillTooLong(facts),
			stillTooShort(facts),
		),
	);
const FIXED = "Its layout has 7 pages: Design → Page → Pages and sections merges them.";

it("shows a length message whole, and none of the name, facts or model text after it", () => {
	fc.assert(
		fc.property(lengthMessage, fc.oneof(fc.string(), fc.constant(FIXED), lengthMessage), (message, text) => {
			expect(failure(message)).toBe(message);
			// As a failed step writes it: the base resume's name, then the checks, which can quote the page.
			expect(failure(`${message} base resume "${text}"; length (3 pages); bold bullets ("${text}")`)).toBe(message);
			// Matched from its start only.
			expect(failure(`x${text} ${message}`)).toBe("The run could not finish.");
		}),
	);
});

it("hides a length message whose fixed words were changed", () => {
	const facts = { pages: 3, target: 1, from: "account" as const };
	expect(failure(nothingToRemove(facts).replace("Settings → Preferences", "Harbor Labs"))).toBe(
		"The run could not finish.",
	);
	expect(failure(stillTooLong(facts).replace("3 pages", "Harbor pages"))).toBe("The run could not finish.");
});

it("keeps the old line for runs that failed before the length messages", () => {
	expect(failure('The layout still fails after three fixes: bold bullets ("Led Harbor Labs")')).toBe(
		"The resume did not fit after layout adjustments.",
	);
});

it("ends every failure with a full stop, so what follows it on the job reads as the next sentence", () => {
	expect(failure("Status 401")).toBe("Status 401.");
	expect(failure("Status 503")).toBe("Status 503.");
	fc.assert(
		fc.property(
			fc.oneof(
				fc.string(),
				lengthMessage,
				fc.integer({ min: 0, max: 999 }).map((n) => `Status ${n}`),
				fc.constantFrom(...Object.values(searchErrors).filter((value) => typeof value === "string")),
			),
			(error) => {
				expect(failure(error)).toMatch(/\.$/);
			},
		),
	);
	for (const start of [
		"The AI didn't finish within the ",
		"The editor broke a rule:",
		"The claim gate refused the draft twice:",
		"The draft's reply couldn't be read.",
		"Fewer reviewers answered",
		"The resume copy is no longer",
		SHARED_ID,
	])
		expect(failure(`${start} something without an end`)).toMatch(/\.$/);
});

it.each([resumePackage, roleSearch])("names every step of $name", ({ name, steps }) => {
	expect(Object.keys(STEP_LABELS[name] ?? {}).sort()).toEqual(steps.map(({ key }) => key).sort());
});

it("names the day the AI budget starts again, for every month and timezone", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: 60 }),
			fc.constantFrom("UTC", "America/Los_Angeles", "Pacific/Auckland"),
			fc.string(),
			(months, timeZone, text) => {
				const message = budgetUsedUp(new Date(Date.UTC(2026, months, 1)), timeZone);
				expect(why(message)).toMatchObject({ code: "ai-budget", text: message });
				expect(failure(`x${text} ${message}`)).toBe("The run could not finish.");
			},
		),
	);
	expect(why(budgetUsedUp(new Date("2027-01-01T00:00:00Z"), "America/Los_Angeles")).values).toEqual({
		month: 12,
		day: 31,
	});
});

it.each([
	[1, 1, "1 reviewer answered."],
	[0, 1, "0 reviewers answered."],
	[1, 2, "1 of 2 reviewers answered."],
	[2, 3, "2 of 3 reviewers answered."],
	[3, 3, "3 of 3 reviewers answered."],
])("counts %i of %i reviewers against the total only when there is more than one", (answered, total, text) => {
	expect(summaryText({ code: "reviewers", answered, total })).toBe(text);
});
