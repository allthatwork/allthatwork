import { expect, it } from "vite-plus/test";
import { failure } from "./display";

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
