import { describe, expect, it } from "vite-plus/test";
import {
	actionContextChars,
	factPromptChars,
	findDuplicates,
	normalizeFactText,
	preferredFact,
	storyIssues,
	groupAncestors,
	inGroup,
	knowledgeBudget,
	nearestGroupSetting,
	promptStory,
	reachesAi,
	storyHolds,
	storyPromptChars,
	take,
} from "./knowledge";

const fact = (id: string, text: string, revisions: { text: string; at: string }[] = []) => ({
	id,
	text,
	category: "accomplishment",
	revisions,
});
const story = (id: string, factIds: string[], updatedAt = "2026-10-10T00:00:00.000Z") => ({
	id,
	updatedAt,
	data: {
		applicationId: null,
		title: "Incident reviews",
		situation: "A service failed.",
		task: "Restore it.",
		action: "Led the review.",
		result: "",
		reflection: "",
		factIds,
		tags: ["reliability"],
	},
});
const context = {
	actionPostingChars: 12_000,
	actionRequirementChars: 6000,
	actionNotesChars: 3000,
	actionSearchNotesChars: 3000,
	actionTargetingNotesChars: 6000,
	actionContactChars: 3000,
	actionResumeChars: 10_000,
	actionLetterChars: 6000,
};
const limits = { coachFacts: 30, coachStories: 8, actionFactChars: 100, actionStoryChars: 400, ...context };
const ACTION_CONTEXT_CHARS = 49_000;

describe("prompt shapes", () => {
	it("measures a fact and a story as an action writes them, without story fact ids", () => {
		const one = fact("f1", "I lead incident reviews.");
		expect(factPromptChars(one)).toBe(JSON.stringify({ id: "f1", text: one.text, category: "accomplishment" }).length);
		const written = JSON.stringify(promptStory(story("s1", ["f1"])));
		expect(written).not.toContain("factIds");
		expect(written).not.toContain("applicationId");
		expect(storyPromptChars(story("s1", ["f1"]))).toBe(written.length);
	});
});

describe("storyHolds", () => {
	const usable = new Map([
		["old", fact("old", "I run the rota.", [{ text: "I ran it.", at: "2026-10-01T00:00:00.000Z" }])],
		["new", fact("new", "I lead reviews.", [{ text: "I led them.", at: "2026-10-12T00:00:00.000Z" }])],
		["plain", fact("plain", "I mentor engineers.")],
	]);

	it("holds while every fact is usable and none was corrected after the story", () => {
		expect(storyHolds(story("s", ["old", "plain"]), usable)).toBe(true);
	});

	it("fails for a fact corrected after the story, one that isn't usable, or no facts at all", () => {
		expect(storyHolds(story("s", ["new"]), usable)).toBe(false);
		expect(storyHolds(story("s", ["plain", "gone"]), usable)).toBe(false);
		expect(storyHolds(story("s", []), usable)).toBe(false);
	});
});

describe("knowledgeBudget", () => {
	it("counts the rest of an action's context from the limits: 49,000 characters at the defaults", () => {
		expect(actionContextChars(context)).toBe(49_000);
		expect(actionContextChars({ ...context, actionTargetingNotesChars: 120_000 })).toBe(163_000);
		const raised = knowledgeBudget({
			facts: [],
			stories: [],
			limits: { ...limits, actionTargetingNotesChars: 120_000 },
			contextTokens: null,
		});
		expect(raised.tokens.budget).toBe(Math.ceil((100 + 400 + 163_000) / 4));
	});

	it("reports what fits, and what an action sends at most", () => {
		const budget = knowledgeBudget({
			facts: [fact("f1", "I lead incident reviews.")],
			stories: [],
			limits,
			contextTokens: 128_000,
		});
		expect(budget.overBudget).toBe(false);
		expect(budget.overContext).toBe(false);
		expect(budget.facts).toMatchObject({ count: 1, budget: 100 });
		expect(budget.tokens.budget).toBe(Math.ceil((100 + 400 + ACTION_CONTEXT_CHARS) / 4));
		expect(budget.tokens.used).toBe(Math.ceil((budget.facts.chars + ACTION_CONTEXT_CHARS) / 4));
	});

	it("flags Knowledge over the budget and budgets over the model's context window", () => {
		const facts = Array.from({ length: 5 }, (_, index) => fact(`f${index}`, "I lead incident reviews every week."));
		const budget = knowledgeBudget({ facts, stories: [], limits, contextTokens: 8000 });
		expect(budget.overBudget).toBe(true);
		expect(budget.tokens.used).toBe(Math.ceil((100 + ACTION_CONTEXT_CHARS) / 4));
		expect(budget.overContext).toBe(true);
		expect(knowledgeBudget({ facts, stories: [], limits, contextTokens: null }).overContext).toBe(false);
	});
});

describe("groups", () => {
	it("counts subgroups as part of a group, but not groups that only share a prefix", () => {
		expect(inGroup("experience/acme", "experience")).toBe(true);
		expect(inGroup("experience", "experience")).toBe(true);
		expect(inGroup("experienced", "experience")).toBe(false);
		expect(inGroup(null, "experience")).toBe(false);
	});

	it("lists a group's ancestors nearest first and applies the nearest setting", () => {
		expect(groupAncestors("a/b/c")).toEqual(["a/b/c", "a/b", "a"]);
		const settings = new Map([
			["a", "excluded"],
			["a/b/c", "active"],
		]);
		expect(nearestGroupSetting("a/b/c/d", settings)).toBe("active");
		expect(nearestGroupSetting("a/b", settings)).toBe("excluded");
		expect(nearestGroupSetting("z", settings)).toBeUndefined();
		expect(nearestGroupSetting(null, settings)).toBeUndefined();
	});
});

describe("reachesAi", () => {
	const on = { id: "on", status: "active", group: "experience/acme" };
	const off = { id: "off", status: "excluded", group: "clearance/ts" };
	const loose = { id: "loose", status: "active", group: null };

	it("follows each fact's switch without rules, and never sends forgotten or archived facts", () => {
		expect(reachesAi(on)).toBe(true);
		expect(reachesAi(off)).toBe(false);
		expect(reachesAi(loose)).toBe(true);
		expect(
			reachesAi(
				{ ...on, status: "forgotten" },
				{ privateGroups: [], overrides: [{ group: null, factId: "on", mode: "include" }] },
			),
		).toBe(false);
		expect(reachesAi({ ...on, status: "archived" })).toBe(false);
	});

	it("keeps private groups and their subgroups out, switched on or not", () => {
		const rules = { privateGroups: ["experience"], overrides: [] };
		expect(reachesAi(on, rules)).toBe(false);
		expect(reachesAi(loose, rules)).toBe(true);
	});

	it("lets an application include or exclude a group or a fact, the fact's own override first", () => {
		const rules = {
			privateGroups: ["clearance"],
			overrides: [
				{ group: "clearance", factId: null, mode: "include" as const },
				{ group: "experience", factId: null, mode: "exclude" as const },
				{ group: null, factId: "on", mode: "include" as const },
			],
		};
		expect(reachesAi(off, rules)).toBe(true);
		expect(reachesAi(on, rules)).toBe(true);
		expect(reachesAi({ id: "other", status: "active", group: "experience/globex" }, rules)).toBe(false);
	});

	it("uses the nearest group override", () => {
		const rules = {
			privateGroups: [],
			overrides: [
				{ group: "experience", factId: null, mode: "exclude" as const },
				{ group: "experience/acme", factId: null, mode: "include" as const },
			],
		};
		expect(reachesAi({ id: "x", status: "excluded", group: "experience/acme/ops" }, rules)).toBe(true);
		expect(reachesAi({ id: "y", status: "active", group: "experience/globex" }, rules)).toBe(false);
	});
});

describe("duplicates", () => {
	const row = (
		id: string,
		text: string,
		applicationId: string | null = null,
		status = "active",
		createdAt = "2026-10-01",
	) => ({
		id,
		text,
		applicationId,
		status,
		createdAt,
	});

	it("ignores case, accents, punctuation and spacing for exact copies", () => {
		expect(normalizeFactText("  Led the Café   migration!  ")).toBe(normalizeFactText("led the cafe migration"));
	});

	it("groups exact copies across shared and private scopes, but not between two applications", () => {
		const { exact } = findDuplicates([
			row("shared", "I led the Acme migration."),
			row("copy-a", "I led the Acme migration", "app-a"),
			row("copy-b", "i led the acme migration.", "app-b"),
			row("lone-a", "I mentor engineers.", "app-a"),
			row("lone-b", "I mentor engineers.", "app-b"),
			row("gone", "I led the Acme migration.", null, "archived"),
		]);
		expect(exact.map((cluster) => cluster.map((fact) => fact.id).sort())).toEqual([["copy-a", "copy-b", "shared"]]);
	});

	it("pairs facts that say nearly the same thing, but not ones that only share a few words", () => {
		const { near } = findDuplicates([
			row("a", "Led the migration of 40 services to Kubernetes at Acme in 2024"),
			row("b", "Led migration of 40 services to Kubernetes at Acme, 2024"),
			row("c", "Led the hiring of 4 engineers at Acme in 2024"),
			row("d", "Led the migration of 40 services to Kubernetes", "app-x"),
			row("e", "Led the migration of 40 services to Kubernetes at Acme in 2024 and cut costs by 30 percent"),
		]);
		const pairs = near.map((pair) =>
			pair.facts
				.map((fact) => fact.id)
				.sort()
				.join("+"),
		);
		expect(pairs).toContain("a+b");
		expect(pairs).toContain("a+e");
		expect(pairs).not.toContain("a+c");
		expect(
			near.find(
				(pair) =>
					pair.facts
						.map((fact) => fact.id)
						.sort()
						.join("+") === "a+e",
			)?.contained,
		).toBe(true);
		expect(
			near.find(
				(pair) =>
					pair.facts
						.map((fact) => fact.id)
						.sort()
						.join("+") === "a+b",
			)?.contained,
		).toBe(false);
		expect(near[0]?.similarity).toBeGreaterThanOrEqual(near.at(-1)?.similarity ?? 0);
	});

	it("keeps the shared, switched-on, oldest fact", () => {
		expect(
			preferredFact([
				row("private", "x", "app", "active", "2026-01-01"),
				row("off", "x", null, "excluded", "2026-01-01"),
				row("newer", "x", null, "active", "2026-06-01"),
				row("older", "x", null, "active", "2026-03-01"),
			])?.id,
		).toBe("older");
	});
});

describe("storyIssues", () => {
	const at = (day: string) => `2026-10-${day}T00:00:00.000Z`;
	const fact = (
		id: string,
		status = "active",
		revisions: { text: string; at: string }[] = [],
		group: string | null = null,
	) => ({
		id,
		text: `Now: ${id}`,
		status,
		group,
		revisions,
	});
	const facts = new Map([
		["ok", fact("ok")],
		["off", fact("off", "excluded")],
		["archived", fact("archived", "archived")],
		["private", fact("private", "active", [], "clearance")],
		[
			"corrected",
			fact("corrected", "active", [
				{ text: "First", at: at("05") },
				{ text: "Second", at: at("12") },
				{ text: "Third", at: at("14") },
			]),
		],
	]);
	const story = (factIds: string[]) => ({ updatedAt: at("10"), data: { factIds } });

	it("finds nothing wrong with a story the AI can use", () => {
		expect(storyIssues(story(["ok"]), facts)).toEqual([]);
	});

	it("names each fact that keeps a story out, and the text a corrected fact had when the story was saved", () => {
		expect(
			storyIssues(story(["ok", "off", "archived", "private", "gone", "corrected"]), facts, {
				privateGroups: ["clearance"],
				overrides: [],
			}),
		).toEqual([
			{ factId: "off", reason: "off" },
			{ factId: "archived", reason: "archived" },
			{ factId: "private", reason: "private" },
			{ factId: "gone", reason: "missing" },
			{ factId: "corrected", reason: "corrected", before: "Second", after: "Now: corrected" },
		]);
		expect(storyIssues(story([]), facts)).toEqual([{ factId: "", reason: "missing" }]);
	});
});

describe("take", () => {
	it("keeps the items that fit, in order, and skips one too large for what is left", () => {
		// Each letter is three JSON characters, the long one twelve.
		const items = ["a", "b", "x".repeat(10), "c", "d"];
		expect(take(items, 9)).toEqual(["a", "b", "c"]);
		expect(take(items, 24)).toEqual(items);
		expect(take(items, 2)).toEqual([]);
	});
});
