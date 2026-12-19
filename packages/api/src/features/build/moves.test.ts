import type { Draft } from "@reactive-resume/schema/build";
import { describe, expect, it } from "vite-plus/test";
import { applyEditorChanges, applyMoves, citedFacts, withUniqueBulletIds } from "./moves";

// A made-up draft: one experience item with a role, and one project.
const draft = (): Draft => ({
	headline: "Platform engineer",
	summary: "Runs made-up build farms.",
	experience: [
		{
			id: "e1",
			bullets: [{ id: "b1", text: "Ran the made-up build farm.", factIds: ["f1"] }],
			roles: [
				{
					id: "r1",
					bullets: [
						{ id: "b2", text: "Moved the fictional pipelines to queues.", factIds: ["f2"] },
						{ id: "b3", text: "Cut the imaginary build time in half.", factIds: ["f3", "f4"] },
					],
				},
			],
		},
	],
	projects: [{ id: "p1", bullets: [{ id: "b4", text: "Built a made-up scheduler.", factIds: ["f5"] }] }],
	skills: [],
});

describe("withUniqueBulletIds", () => {
	it("keeps the first id and numbers the later ones, changing no text, fact or place", () => {
		const repeated = draft();
		const [item] = repeated.experience;
		const [role] = item?.roles ?? [];
		if (!item || !role?.bullets[0]) throw new Error("fixture");
		role.bullets[0].id = "b1";
		const unique = withUniqueBulletIds(repeated);
		expect(unique.experience[0]?.bullets[0]?.id).toBe("b1");
		expect(unique.experience[0]?.roles[0]?.bullets.map((bullet) => bullet.id)).toEqual(["b1-2", "b3"]);
		expect(JSON.stringify(unique).replace("b1-2", "b1")).toBe(JSON.stringify(repeated));
	});
});

describe("applyMoves", () => {
	it("removes and adds whole bullets in order, the new ones with fresh ids, and leaves every kept bullet as it was", () => {
		const before = draft();
		const result = applyMoves(
			before,
			[
				{ remove: "b3" },
				{ add: { itemId: "e1", roleId: "r1", after: "b2", text: "Wrote the made-up runbook.", factIds: ["f9"] } },
				{
					add: {
						itemId: "p1",
						roleId: null,
						after: null,
						text: "Open-sourced the made-up scheduler.",
						factIds: ["f8"],
					},
				},
			],
			"fit-1",
		);
		expect(result.refusals).toEqual([]);
		expect(result.draft.experience[0]?.roles[0]?.bullets).toEqual([
			{ id: "b2", text: "Moved the fictional pipelines to queues.", factIds: ["f2"] },
			{ id: "fit-1", text: "Wrote the made-up runbook.", factIds: ["f9"] },
		]);
		expect(result.draft.projects[0]?.bullets.map((bullet) => bullet.id)).toEqual(["fit-1-2", "b4"]);
		expect(result.moves).toHaveLength(3);
		// The draft given is never changed.
		expect(before).toEqual(draft());
	});

	it.each([
		[
			"an edit inside a bullet",
			{ edit: { bulletId: "b1", text: "Ran the made-up farm." } },
			"A move removes one whole bullet",
		],
		["a move with extra fields", { remove: "b1", text: "Ran it." }, "A move removes one whole bullet"],
		["a headline change", { headline: "Engineer" }, "A move removes one whole bullet"],
		["a bullet the draft doesn't have", { remove: "b9" }, "doesn't have"],
		[
			"an item the draft doesn't show",
			{ add: { itemId: "e9", roleId: null, after: null, text: "Made up.", factIds: ["f9"] } },
			"an item or a role the draft shows",
		],
		[
			"an item's bullet put on a role it doesn't have",
			{ add: { itemId: "e1", roleId: "r9", after: null, text: "Made up.", factIds: ["f9"] } },
			"an item or a role the draft shows",
		],
		[
			"after a bullet of another list",
			{ add: { itemId: "e1", roleId: null, after: "b2", text: "Made up.", factIds: ["f9"] } },
			"isn't one",
		],
		[
			"a kept bullet written again with its fact",
			{ add: { itemId: "e1", roleId: null, after: "b1", text: "Ran the farm well.", factIds: ["f1"] } },
			"already on the page",
		],
	])("refuses %s, and applies none of the reply's moves", (_name, move, rule) => {
		const result = applyMoves(draft(), [{ remove: "b4" }, move], "fit-1");
		expect(result.refusals).toEqual([expect.objectContaining({ rule: expect.stringContaining(rule) })]);
		expect(result.draft).toEqual(draft());
		expect(result.moves).toEqual([]);
	});

	it("lets a bullet an earlier try removed come back only word for word", () => {
		const removedBefore = new Map([["f9", ["Wrote the made-up runbook."]]]);
		const add = (text: string) => ({ add: { itemId: "e1", roleId: null, after: "b1", text, factIds: ["f9"] } });
		const reworded = applyMoves(draft(), [add("Wrote the whole made-up runbook.")], "fit-2", removedBefore);
		expect(reworded.refusals).toEqual([
			expect.objectContaining({ rule: expect.stringContaining('"f9", the fact of a bullet removed earlier') }),
		]);
		expect(reworded.draft).toEqual(draft());
		const back = applyMoves(draft(), [add("Wrote the made-up runbook.")], "fit-2", removedBefore);
		expect(back.refusals).toEqual([]);
		expect(back.draft.experience[0]?.bullets.map((bullet) => bullet.text)).toContain("Wrote the made-up runbook.");
	});

	it("returns the bullets it removed, for a later try to know", () => {
		expect(applyMoves(draft(), [{ remove: "b3" }], "fit-1").removed).toEqual([
			{ id: "b3", text: "Cut the imaginary build time in half.", factIds: ["f3", "f4"] },
		]);
	});

	it("refuses rewriting a bullet by removing it and adding it back in other words", () => {
		const result = applyMoves(
			draft(),
			[
				{ remove: "b2" },
				{
					add: {
						itemId: "e1",
						roleId: "r1",
						after: null,
						text: "Moved the pipelines to made-up queues.",
						factIds: ["f2"],
					},
				},
			],
			"fit-1",
		);
		expect(result.refusals).toEqual([
			expect.objectContaining({ rule: expect.stringContaining('"f2" already on the page') }),
		]);
		expect(result.draft).toEqual(draft());
	});
});

describe("applyEditorChanges", () => {
	it("rewrites whole bullets by id, keeping their facts, and swaps one project in its place", () => {
		const result = applyEditorChanges(draft(), {
			rewrites: [{ bulletId: "b3", text: "Halved the imaginary build time.", factIds: ["f3", "f4", "f6"] }],
			swap: {
				out: "p1",
				in: {
					id: "p-new",
					name: "Made-up Tracker",
					bullets: [{ text: "Built the made-up tracker.", factIds: ["f7"] }],
				},
				why: "Fits better.",
			},
		});
		expect(result.refusals).toEqual([]);
		expect(result.draft.experience[0]?.roles[0]?.bullets[1]).toEqual({
			id: "b3",
			text: "Halved the imaginary build time.",
			factIds: ["f3", "f4", "f6"],
		});
		expect(result.draft.projects).toEqual([
			{
				id: "p-new",
				name: "Made-up Tracker",
				bullets: [{ id: "swap", text: "Built the made-up tracker.", factIds: ["f7"] }],
			},
		]);
		expect(result.draft.experience[0]?.bullets).toEqual(draft().experience[0]?.bullets);
		expect(result.swap).toMatchObject({ out: "p1", why: "Fits better." });
	});

	it.each([
		[
			"a rewrite that isn't a whole bullet",
			{ rewrites: [{ bulletId: "b1", text: "Ran it.", factIds: ["f1"], headline: "Boss" }] },
			"replaces one whole bullet",
		],
		["a rewrite of the summary", { rewrites: [{ summary: "Runs everything." }] }, "replaces one whole bullet"],
		[
			"a bullet the draft doesn't have",
			{ rewrites: [{ bulletId: "b9", text: "Made up.", factIds: ["f1"] }] },
			"doesn't have",
		],
		[
			"a bullet rewritten twice",
			{
				rewrites: [
					{ bulletId: "b1", text: "One.", factIds: ["f1"] },
					{ bulletId: "b1", text: "Two.", factIds: ["f1"] },
				],
			},
			"rewritten twice",
		],
		[
			"a rewrite that drops a fact",
			{ rewrites: [{ bulletId: "b3", text: "Cut the build time.", factIds: ["f3"] }] },
			'"f4" dropped',
		],
		[
			"two swaps",
			{
				rewrites: [],
				swap: [
					{ out: "p1", in: { id: "p2", bullets: [] } },
					{ out: "p1", in: { id: "p3", bullets: [] } },
				],
			},
			"A project swap is one object",
		],
		[
			"a swap out of a project not shown",
			{ rewrites: [], swap: { out: "p9", in: { id: "p2", bullets: [] } } },
			"doesn't show",
		],
		[
			"a swap in of a project already shown",
			{ rewrites: [], swap: { out: "p1", in: { id: "p1", bullets: [] } } },
			"already shows",
		],
	])("refuses %s, and applies nothing", (_name, raw, rule) => {
		const result = applyEditorChanges(draft(), { swap: null, ...raw });
		expect(result.refusals).toEqual(
			expect.arrayContaining([expect.objectContaining({ rule: expect.stringContaining(rule) })]),
		);
		expect(result.draft).toEqual(draft());
		expect(result.rewrites).toEqual([]);
	});
});

it("lists the facts the page states", () => {
	expect([...citedFacts(draft())]).toEqual(["f1", "f2", "f3", "f4", "f5"]);
});
