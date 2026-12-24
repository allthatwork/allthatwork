import type { FitOutput } from "./fit";
import type { NoteOutputs } from "./note";
import { describe, expect, it } from "vite-plus/test";
import { fixture } from "../../test-build";
import { fittedData, matchesReviewedData } from "./reviewed-data";

const { base, setup, draft: written } = fixture(0);
const names = base.sections.projects.items.map((item) => item.name);
// The writer lists the projects in another order than the base resume.
const draft = { ...written, projects: written.projects.toReversed() };
/** Setup's output as a run saved it before the projects printed in the draft's order. */
const { projectOrder: _, ...before } = setup;
const projects = (of: typeof setup) =>
	fittedData(of, draft, base.metadata).sections.projects.items.map((item) => item.name);

describe("the copy a build writes", () => {
	it("prints the projects in the draft's order, and in the base's in a run set up before that", () => {
		expect(projects(setup)).toEqual(names.toReversed());
		expect(projects(before)).toEqual(names);
	});

	it("still matches what the reviewers of a run set up before that read", () => {
		// The copy as such a run wrote it: the base's order, whatever the draft's.
		const now = fittedData(setup, draft, base.metadata);
		const { projects: section } = now.sections;
		const items = section.items.toSorted((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
		const wrote = { ...now, sections: { ...now.sections, projects: { ...section, items } } };
		const matches = (of: typeof setup) =>
			matchesReviewedData(wrote, {
				setup: of,
				fit_editor: { draft, metadata: base.metadata, sha256: "pdf" } as FitOutput,
				review_1: { sha256: "pdf" },
				triage_1: { skipped: "made up" },
				review_2: { skipped: "made up" },
			} as unknown as NoteOutputs);
		expect(matches(before)).toBe(true);
		expect(matches(setup)).toBe(false);
	});
});
