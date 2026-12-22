import { expect, it } from "vite-plus/test";
import { CallTimedOut } from "../build/model";
import * as searchErrors from "../search/errors";
import { failure } from "./display";
import { StepFailed } from "./procedure";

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

it("keeps the fixed messages of runs that failed before, and hides any other error", () => {
	const lanes =
		"The lanes changed during the build. Check the application's lanes and your preferences before retrying.";
	expect(failure(lanes)).toBe(lanes);
	expect(failure("The reviewed resume changed in private")).toBe("The run could not finish.");
	expect(failure(null)).toBe("The run could not finish.");
});

it("shows each error an AI search can end with as it was saved, with nothing about builds", () => {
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
		expect(failure(error)).toBe(error);
		expect(error).not.toMatch(/build|resume|Start over/i);
	}
});

it("names the build's own time limit when a build call timed out", () => {
	expect(failure(new CallTimedOut(120).message)).toContain("the time limit for one build call");
});
