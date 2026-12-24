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

	it.each([
		["a new run", setup, setup],
		["a run set up before the draft's order was printed", before, before],
	])("still matches what was reviewed in %s", (_name, wrote, read) => {
		const fit = { draft, metadata: base.metadata, sha256: "pdf" } as FitOutput;
		const outputs = {
			setup: read,
			fit_editor: fit,
			review_1: { sha256: "pdf" },
			triage_1: { skipped: "made up" },
			review_2: { skipped: "made up" },
		} as unknown as NoteOutputs;
		expect(matchesReviewedData(fittedData(wrote, draft, base.metadata), outputs)).toBe(true);
	});
});
