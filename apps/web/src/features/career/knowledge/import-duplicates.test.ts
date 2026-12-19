import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { findImportDuplicates, type ImportDuplicates, type ImportKnownFact } from "./import-duplicates";

const draft = (id: string, text: string) => ({ text, source: { id } });
const known = (id: string, text: string, change: Partial<ImportKnownFact> = {}): ImportKnownFact => ({
	id,
	text,
	applicationId: null,
	status: "active",
	source: { kind: "manual", id },
	...change,
});

describe("findImportDuplicates", () => {
	it("points repeats to their first row while keeping distinct facts and ignoring empty keys", () => {
		const variant = fc.record({
			word: fc.constantFrom("Café", "CAFE", "cafe\u0301", "café"),
			gap: fc.constantFrom(" ", "\t", "  ", "\n", " / ", "-", "\u00a0"),
			ending: fc.constantFrom("", "!", "...", "  "),
			group: fc.integer({ min: 1, max: 4 }),
		});
		fc.assert(
			fc.property(fc.array(variant, { minLength: 5, maxLength: 15 }), (variants) => {
				// Each number denotes a different fact. Two words stay below the near-match threshold.
				const rows = variants.map(({ word, gap, group, ending }, i) =>
					draft(String(i), `  ${word}${gap}${group}${ending}`),
				);
				const matches = findImportDuplicates([...rows, draft("blank", "  "), draft("punctuation", "...")], []);
				const expected: ImportDuplicates = new Map();
				variants.forEach(({ group }, i) => {
					const first = variants.findIndex((row) => row.group === group);
					if (i !== first)
						expected.set(String(i), [{ target: "import", id: String(first), kind: "exact", similarity: 1 }]);
				});
				expect(matches).toEqual(expected);
			}),
		);
	});

	it("prefers a shared source match over text and never exposes private or forgotten copies", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						status: fc.constantFrom("active", "excluded", "archived", "forgotten"),
						privateCopy: fc.boolean(),
						imported: fc.boolean(),
						sameId: fc.boolean(),
						sameText: fc.boolean(),
					}),
					{ maxLength: 12 },
				),
				(copies) => {
					const facts = copies.map(({ status, privateCopy, imported, sameId, sameText }, i) =>
						known(String(i), sameText ? "Café  migration!" : "Warehouse inventory", {
							status,
							applicationId: privateCopy ? "job" : null,
							source: { kind: imported ? "import" : "manual", id: sameId ? "file" : "other" },
						}),
					);
					const matches = findImportDuplicates([draft("file", "CAFE\tmigration")], facts).get("file") ?? [];
					const expected = copies.flatMap(({ status, privateCopy, imported, sameId, sameText }, i) => {
						const sameSource = imported && sameId;
						if (privateCopy || status === "forgotten" || !(sameSource || sameText)) return [];
						return [{ target: "knowledge", id: String(i), kind: sameSource ? "source" : "exact", similarity: 1 }];
					});
					expect(matches).toHaveLength(expected.length);
					expect(matches).toEqual(expect.arrayContaining(expected));
				},
			),
		);
	});

	it("finds exact and near matches using Curate's rules, excluding unrelated and application-only facts", () => {
		const rows = [
			draft("a", "PLATFORM ENGINEER!"),
			draft("b", "I built deployment tools and improved incident handoffs."),
		];
		const matches = findImportDuplicates(rows, [
			known("exact", "Platform engineer"),
			known("near", "I built deployment tools and improved incident handoffs for multiple teams."),
			known("unrelated", "I trained retail cashiers."),
			known("private", rows[1]?.text ?? "", { applicationId: "private-job" }),
		]);
		expect(matches.get("a")).toEqual([{ target: "knowledge", id: "exact", kind: "exact", similarity: 1 }]);
		expect(matches.get("b")).toEqual([expect.objectContaining({ target: "knowledge", id: "near", kind: "near" })]);
	});

	it("matches corrected sources and archived exact copies without exposing forgotten facts", () => {
		const matches = findImportDuplicates(
			[draft("source", "Old wording"), draft("retired", "Retired skill")],
			[
				known("corrected", "Corrected wording", { source: { kind: "import", id: "source" } }),
				known("archived", "Retired skill", { status: "archived" }),
				known("forgotten", "Old wording", { status: "forgotten" }),
			],
		);
		expect(matches.get("source")).toEqual([{ target: "knowledge", id: "corrected", kind: "source", similarity: 1 }]);
		expect(matches.get("retired")).toEqual([{ target: "knowledge", id: "archived", kind: "exact", similarity: 1 }]);
	});

	it("keeps the first file occurrence as a candidate and compares later copies with it", () => {
		const matches = findImportDuplicates(
			[
				draft("first", "I built deployment tools and improved incident handoffs."),
				draft("second", "I built deployment tools and improved incident handoffs!"),
				draft("third", "I built deployment tools and improved incident handoffs for multiple teams."),
			],
			[],
		);
		expect(matches.has("first")).toBe(false);
		expect(matches.get("second")).toEqual([{ target: "import", id: "first", kind: "exact", similarity: 1 }]);
		expect(matches.get("third")).toContainEqual(
			expect.objectContaining({ target: "import", id: "first", kind: "near" }),
		);
	});
});
