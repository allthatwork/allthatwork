import { describe, expect, it } from "vite-plus/test";
import { factHistory, groupFacts } from "./fact-list";

describe("groupFacts", () => {
	it("lists each nonempty full path in locale order, keeps the facts' order inside, and puts No group last", () => {
		const facts = [
			{ id: "loose-1", group: null },
			{ id: "zeta", group: "Zeta" },
			{ id: "acme-infra", group: "experience/acme/infra" },
			{ id: "acme-2", group: "experience/acme" },
			{ id: "loose-2", group: null },
			{ id: "acme-1", group: "experience/acme" },
			{ id: "eclair", group: "Éclair" },
		];
		const sections = groupFacts(facts, "en-US");
		expect(sections.map((section) => section.path)).toEqual([
			"Éclair",
			"experience/acme",
			"experience/acme/infra",
			"Zeta",
			null,
		]);
		expect(sections[1]?.facts.map((fact) => fact.id)).toEqual(["acme-2", "acme-1"]);
		expect(sections[4]?.facts.map((fact) => fact.id)).toEqual(["loose-1", "loose-2"]);
	});

	it("has no section for an empty group or an empty No group", () => {
		expect(groupFacts([], "en-US")).toEqual([]);
		expect(groupFacts([{ group: "a" }], "en-US").map((section) => section.path)).toEqual(["a"]);
	});
});

describe("factHistory", () => {
	it("has no history for a fact never corrected", () => {
		expect(factHistory({ text: "Led eight engineers.", category: "experience", revisions: [] })).toEqual({
			original: "Led eight engineers.",
			versions: [],
		});
	});

	it("keeps the original for the source and dates each later wording from the correction that brought it in", () => {
		const history = factHistory({
			text: "Cut wait time to six minutes.",
			category: "accomplishment",
			revisions: [
				{ text: "Cut wait time to ten minutes.", at: "2026-11-25T10:00:00.000Z", category: "experience" },
				{ text: "Cut wait time to eight minutes.", at: "2026-12-08T10:00:00.000Z", category: "experience" },
			],
		});
		expect(history.original).toBe("Cut wait time to ten minutes.");
		expect(history.versions).toEqual([
			{
				text: "Cut wait time to six minutes.",
				at: "2026-12-08T10:00:00.000Z",
				category: "accomplishment",
				current: true,
			},
			{
				text: "Cut wait time to eight minutes.",
				at: "2026-11-25T10:00:00.000Z",
				category: "experience",
				current: false,
			},
		]);
		expect(history.versions.filter((version) => version.current)).toHaveLength(1);
	});

	it("shows one corrected version after a single correction", () => {
		const history = factHistory({
			text: "Now",
			category: "skill",
			revisions: [{ text: "Before", at: "2026-12-01T00:00:00.000Z" }],
		});
		expect(history.original).toBe("Before");
		expect(history.versions).toEqual([
			{ text: "Now", at: "2026-12-01T00:00:00.000Z", category: "skill", current: true },
		]);
	});
});
