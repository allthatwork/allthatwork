import type { RulesChange } from "./changes";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { addRule, arrangeRules, removeRule, replaceRule, restoreRule, setRules } from "./changes";

const rules = (patch: Partial<ResumeRules> = {}) => resumeRulesSchema.parse(patch);
const notes = (change: RulesChange, stored: string[]) => change.apply(rules({ notes: stored })).notes;

describe("an edit applied to rules that changed elsewhere", () => {
	it("adds beside a rule added elsewhere", () => {
		expect(notes(addRule("notes", "Mine"), ["Theirs"])).toEqual(["Theirs", "Mine"]);
	});

	it("edits and removes the right rule after others were put in front of it", () => {
		expect(notes(replaceRule("notes", "Old", 0, "New"), ["Theirs", "Old"])).toEqual(["Theirs", "New"]);
		expect(notes(removeRule("notes", "Old", 0), ["Theirs", "Old"])).toEqual(["Theirs"]);
	});

	it("removes nothing when the rule is already gone, and keeps an edit to one that is", () => {
		expect(notes(removeRule("notes", "Old", 0), ["Theirs"])).toEqual(["Theirs"]);
		expect(notes(replaceRule("notes", "Old", 0, "New"), ["Theirs"])).toEqual(["Theirs", "New"]);
	});

	it("edits the one that was pressed when two rules say the same", () => {
		expect(notes(replaceRule("notes", "Same", 1, "New"), ["Same", "Same"])).toEqual(["Same", "New"]);
	});

	it("reorders the rules it knows and keeps the ones it doesn't", () => {
		expect(notes(arrangeRules("notes", ["B", "A", "Gone"]), ["A", "Theirs", "B"])).toEqual(["B", "A", "Theirs"]);
	});

	it("puts a removed rule back in its place, or at the end of a shorter list", () => {
		expect(notes(restoreRule("notes", "Back", 1), ["A", "B"])).toEqual(["A", "Back", "B"]);
		expect(notes(restoreRule("notes", "Back", 5), ["A"])).toEqual(["A", "Back"]);
	});

	it("keeps one limit for a section", () => {
		const wordCaps = [
			{ section: "Summary", words: 80 },
			{ section: "awards", words: 40 },
		];
		const caps = (change: RulesChange) => change.apply(rules({ wordCaps })).wordCaps;
		expect(caps(addRule("wordCaps", { section: "summary", words: 60 }))).toEqual([
			{ section: "awards", words: 40 },
			{ section: "summary", words: 60 },
		]);
		expect(caps(restoreRule("wordCaps", { section: "summary", words: 60 }, 0))).toEqual(wordCaps);
	});

	it("marks only an edit of Start from as one the server can refuse for its resume", () => {
		expect(setRules({ baseResumeId: "r1" }).base).toBe("r1");
		expect(setRules({ baseResumeId: null }).base).toBeNull();
		expect("base" in setRules({ lastPageFill: 0.9 })).toBe(false);
	});
});

describe("any edits, in any order", () => {
	const text = fc.constantFrom<string>("a", "b", "c", "d");
	const index = fc.nat(5);
	const edit = fc.oneof(
		text.map((item) => addRule("notes", item)),
		fc.tuple(text, index).map(([item, at]) => removeRule("notes", item, at)),
		fc.tuple(text, index, text).map(([item, at, next]) => replaceRule("notes", item, at, next)),
		fc.tuple(text, index).map(([item, at]) => restoreRule("notes", item, at)),
		fc.array(text, { maxLength: 6 }).map((order) => arrangeRules("notes", order)),
		fc.integer({ min: 50, max: 100 }).map((share) => setRules({ lastPageFill: share / 100 })),
	);

	it("never lose, repeat or change a rule they don't name, nor another kind of rule", () => {
		const others = rules({
			rejectedClaims: [{ match: "managed a team of 30", regex: false, why: "It was 12.", instead: "" }],
			headlines: [{ lane: "Data platform", titleContains: null, headline: "Data platform engineer" }],
			wordCaps: [{ section: "awards", words: 40 }],
			approvedWordings: ["Kept as it is."],
			earliestRole: "2015-01",
			baseResumeId: "r1",
		});
		fc.assert(
			fc.property(
				fc.array(text, { maxLength: 5 }),
				fc.uniqueArray(fc.constantFrom<string>("theirs 1", "theirs 2", "theirs 3")),
				fc.array(edit, { maxLength: 12 }),
				(mine, theirs, edits) => {
					const start = { ...others, notes: [...mine, ...theirs] };
					const end = edits.reduce<ResumeRules>((current, change) => change.apply(current), start);
					expect(end.notes.filter((note) => note.startsWith("theirs"))).toEqual(theirs);
					expect({ ...end, notes: [], lastPageFill: 0 }).toEqual({ ...others, notes: [], lastPageFill: 0 });
				},
			),
		);
	});
});
