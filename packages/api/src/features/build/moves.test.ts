import type { Refusal } from "@reactive-resume/resume/claim-gate";
import type { Draft, FitMove } from "@reactive-resume/schema/build";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { claimGate } from "@reactive-resume/resume/claim-gate";
import { fixture } from "../../test-build";
import { FIT_MOVES_MAX } from "./limits";
import { applyEditorChanges, applyMoves, citedFacts, draftView, withUniqueBulletIds } from "./moves";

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

/** A check every draft passes. */
const passes = () => [];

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

describe("draftView", () => {
	it("gives each entry's own link, and none for a project the base doesn't have", () => {
		const { base, draft } = fixture(0);
		const linked = structuredClone(base);
		const items = [...linked.sections.experience.items, ...linked.sections.projects.items];
		for (const item of items) item.website.url = `https://example.com/${item.id}`;
		const view = draftView(
			{ ...draft, projects: [...draft.projects, { id: "new", name: "New", bullets: [] }] },
			linked,
		);
		const link = (item: { id: string }) => `https://example.com/${item.id}`;
		expect(view.experience.map((item) => item.url)).toEqual(draft.experience.map(link));
		expect(view.projects.map((item) => item.url)).toEqual([...draft.projects.map(link), ""]);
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
			passes,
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
	])("refuses %s with its reason, and applies the reply's other move", (_name, move, rule) => {
		const alone = applyMoves(draft(), [{ remove: "b4" }], "fit-1", passes);
		for (const reply of [
			[{ remove: "b4" }, move],
			[move, { remove: "b4" }],
		]) {
			const result = applyMoves(draft(), reply, "fit-1", passes);
			expect(result.refusals).toEqual([expect.objectContaining({ rule: expect.stringContaining(rule) })]);
			expect(result.refusals[0]?.rule).not.toContain("was refused:");
			expect(result.draft).toEqual(alone.draft);
			expect(result.moves).toEqual([{ remove: "b4" }]);
			expect(result.removed).toEqual(alone.removed);
		}
	});

	it("lets a bullet an earlier try removed come back only word for word", () => {
		const removedBefore = new Map([["f9", ["Wrote the made-up runbook."]]]);
		const add = (text: string) => ({ add: { itemId: "e1", roleId: null, after: "b1", text, factIds: ["f9"] } });
		const reworded = applyMoves(draft(), [add("Wrote the whole made-up runbook.")], "fit-2", passes, removedBefore);
		expect(reworded.refusals).toEqual([
			expect.objectContaining({ rule: expect.stringContaining('"f9", the fact of a bullet removed earlier') }),
		]);
		expect(reworded.draft).toEqual(draft());
		const back = applyMoves(draft(), [add("Wrote the made-up runbook.")], "fit-2", passes, removedBefore);
		expect(back.refusals).toEqual([]);
		expect(back.draft.experience[0]?.bullets.map((bullet) => bullet.text)).toContain("Wrote the made-up runbook.");
	});

	it("returns the bullets it removed, for a later try to know", () => {
		expect(applyMoves(draft(), [{ remove: "b3" }], "fit-1", passes).removed).toEqual([
			{ id: "b3", text: "Cut the imaginary build time in half.", factIds: ["f3", "f4"] },
		]);
	});

	it("refuses a bullet removed and added back in other words, and keeps only its removal", () => {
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
			passes,
		);
		expect(result.refusals).toEqual([
			expect.objectContaining({ rule: expect.stringContaining('"f2" already on the page') }),
		]);
		expect(result.moves).toEqual([{ remove: "b2" }]);
		expect(citedFacts(result.draft)).toEqual(new Set(["f1", "f3", "f4", "f5"]));
	});

	/** A check that needs at least one bullet citing one of the facts, for each group of them. */
	const needs =
		(...groups: string[][]) =>
		(candidate: Draft): Refusal[] => {
			const cited = citedFacts(candidate);
			return groups
				.filter((group) => !group.some((id) => cited.has(id)))
				.map((group) => ({ rule: `Lost ${group.join(" and ")}.`, text: `Text of ${group[0]}` }));
		};
	const add = (text: string, factId: string, after: string | null = null) => ({
		add: { itemId: "p1", roleId: null, after, text, factIds: [factId] },
	});

	it("refuses only the removal that breaks a rule, naming the bullet to keep and the check's own reason", () => {
		const result = applyMoves(draft(), [{ remove: "b1" }, { remove: "b3" }, { remove: "b4" }], "fit-1", needs(["f3"]));
		expect(result.moves).toEqual([{ remove: "b1" }, { remove: "b4" }]);
		expect(result.removed.map((bullet) => bullet.id)).toEqual(["b1", "b4"]);
		expect(result.refusals).toEqual([
			{ rule: 'Keep "b3". Without it the page breaks this rule: Lost f3.', text: "Text of f3" },
		]);
	});

	it("gives a refused move one refusal per reason", () => {
		const result = applyMoves(draft(), [{ remove: "b3" }], "fit-1", needs(["f3"], ["f4"]));
		expect(result.refusals.map((refusal) => refusal.rule)).toEqual([
			'Keep "b3". Without it the page breaks this rule: Lost f3.',
			'Keep "b3". Without it the page breaks this rule: Lost f4.',
		]);
		expect(result.draft).toEqual(draft());
		expect(result.moves).toEqual([]);
	});

	it("refuses only the added bullet that breaks a rule, with the check's own reason", () => {
		const noBoasts = (candidate: Draft) =>
			candidate.projects.flatMap((item) =>
				item.bullets
					.filter((bullet) => bullet.text.includes("best"))
					.map((bullet) => ({ rule: "No boasts.", text: bullet.text })),
			);
		const result = applyMoves(
			draft(),
			[add("The best made-up tool.", "f8"), add("A made-up tool.", "f9")],
			"fit-1",
			noBoasts,
		);
		expect(result.moves).toEqual([add("A made-up tool.", "f9")]);
		expect(result.refusals).toEqual([
			{ rule: "This added bullet was refused: No boasts.", text: "The best made-up tool." },
		]);
	});

	it("keeps one of two removals that together take away what a rule needs", () => {
		const result = applyMoves(draft(), [{ remove: "b1" }, { remove: "b2" }], "fit-1", needs(["f1", "f2"]));
		expect(result.moves).toEqual([{ remove: "b1" }]);
		expect(result.refusals).toEqual([
			{ rule: 'Keep "b2". Without it the page breaks this rule: Lost f1 and f2.', text: "Text of f1" },
		]);
	});

	it("applies whole a reply whose moves only pass together", () => {
		// Neither removal passes alone: the page must state both facts or neither.
		const both = (candidate: Draft) => {
			const cited = citedFacts(candidate);
			return cited.has("f1") === cited.has("f2") ? [] : [{ rule: "Both or neither.", text: "" }];
		};
		const result = applyMoves(draft(), [{ remove: "b1" }, { remove: "b2" }], "fit-1", both);
		expect(result).toMatchObject({ refusals: [], moves: [{ remove: "b1" }, { remove: "b2" }] });
	});

	it("tries a refused move again once a later one it needs was kept", () => {
		const reply = [{ remove: "b1" }, { nonsense: true }, add("Took over the made-up farm.", "f9", "b4")];
		const result = applyMoves(draft(), reply, "fit-1", needs(["f1", "f9"]));
		expect(result.moves).toEqual([reply[2], reply[0]]);
		expect(result.refusals).toEqual([
			expect.objectContaining({ rule: expect.stringContaining("A move removes one whole bullet") }),
		]);
	});

	it("goes over the refused moves until a pass keeps none, however many passes that takes", () => {
		// b1 can go only once f8 is on the page, and there is room for f8 only once b3 is gone.
		const room = (candidate: Draft) =>
			citedFacts(candidate).size > 5
				? [...needs(["f1", "f8"])(candidate), { rule: "No room.", text: "" }]
				: needs(["f1", "f8"])(candidate);
		const reply = [{ remove: "b1" }, add("Built a made-up tool.", "f8"), { remove: "b3" }, null];
		const result = applyMoves(draft(), reply, "fit-1", room);
		expect(result.moves).toEqual([reply[2], reply[1], reply[0]]);
		expect(result.refusals).toHaveLength(1);
	});

	it("never gives an added bullet the id of one an earlier try removed", () => {
		const result = applyMoves(
			draft(),
			[add("Built a made-up tool.", "f8")],
			"fit-2",
			passes,
			new Map(),
			new Set(["fit-2"]),
		);
		expect(result.draft.projects[0]?.bullets[0]?.id).toBe("fit-2-2");
	});
});

describe("applyMoves with the claim gate, for any reply", () => {
	const { base, draft: written, setup, original, long, item } = fixture(3);
	const [first, second] = [original[0], original[1]];
	if (!first || !second) throw new Error("fixture");
	// Two bullets state the number a skill uses, one the summary's; both rules also have a claim no bullet may make.
	const facts = [
		...setup.facts.map((fact) =>
			[first.factIds[0], second.factIds[0]].includes(fact.id)
				? { ...fact, text: `${fact.text} Unreal Engine 5.3.` }
				: fact.id === long[0]?.factIds[0]
					? { ...fact, text: `${fact.text} Over 47 made-up levels.` }
					: fact,
		),
		{ id: "f-47", text: "Shipped 47 made-up levels." },
	];
	const start: Draft = {
		...written,
		summary: `${written.summary} Shipped 47 made-up levels.`,
		skills: [...written.skills, { name: "Unreal Engine 5.3", keywords: [] }],
	};
	const gate = (candidate: Draft) =>
		claimGate(candidate, {
			base,
			facts: [...facts, { id: "f-tool", text: "Unreal Engine 5.3 build tools." }],
			rules: {
				...setup.resumeRules,
				rejectedClaims: [{ match: "world-class", regex: false, why: "", instead: "" }],
			},
			title: setup.role,
			lane: "Gameplay",
		});
	const bullets = (of: Draft) =>
		[...of.experience, ...of.projects].flatMap((entry) => entry.bullets.map((bullet) => ({ ...bullet })));
	const ids = bullets(start).map((bullet) => bullet.id);
	const removal = fc.constantFrom(first.id, second.id, long[0]?.id ?? "", ...ids).map((id) => ({ remove: id }));
	const addition = fc
		.record({
			after: fc.constantFrom(null, first.id, "b-none"),
			text: fc.constantFrom(
				"Shipped 47 made-up levels.",
				"A world-class made-up tool.",
				"Served 900 players.",
				"Built it.",
			),
			factIds: fc.constantFrom(["f-47"], ["f-tool"], ["f-spare"], ["f-unknown"], first.factIds),
		})
		.map((values) => ({ add: { itemId: item.id, roleId: null, ...values } }));
	const misshaped = fc.constantFrom<unknown>(
		null,
		{ remove: "b-none" },
		{ edit: { bulletId: first.id, text: "Other words." } },
		{ remove: first.id, text: "Other words." },
	);
	const replies = fc.array(fc.oneof({ weight: 4, arbitrary: removal }, { weight: 3, arbitrary: addition }, misshaped), {
		maxLength: FIT_MOVES_MAX,
	});

	it("starts from a draft the gate passes", () => {
		expect(gate(start)).toEqual([]);
	});

	it("leaves a draft the gate passes, made of exactly the kept moves, with every bullet that stays as it was", () => {
		let partial = 0;
		fc.assert(
			fc.property(replies, (reply) => {
				const before = structuredClone(start);
				const result = applyMoves(start, reply, "fit-1", gate);
				expect(start).toEqual(before);
				expect(gate(result.draft)).toEqual([]);

				// Every move is kept or refused, and only moves of the reply are kept.
				const left = reply.map((move) => JSON.stringify(move));
				for (const move of result.moves) {
					const at = left.indexOf(JSON.stringify(move));
					expect(at).toBeGreaterThanOrEqual(0);
					left.splice(at, 1);
				}
				expect(result.refusals.length === 0).toBe(left.length === 0);
				expect(result.refusals.length).toBeGreaterThanOrEqual(left.length);
				if (left.length && result.moves.length) partial++;

				// The page is the bullets it began with, less the kept removals, plus the kept additions.
				const gone = result.moves.flatMap((move: FitMove) => ("remove" in move ? [move.remove] : []));
				const added = result.moves.flatMap((move: FitMove) => ("add" in move ? [move.add] : []));
				const after = bullets(result.draft);
				expect(after.filter((bullet) => ids.includes(bullet.id))).toEqual(
					bullets(start).filter((bullet) => !gone.includes(bullet.id)),
				);
				expect(result.removed.map((bullet) => bullet.id)).toEqual(gone);
				const fresh = after.filter((bullet) => !ids.includes(bullet.id));
				expect(fresh.map((bullet) => bullet.text).sort()).toEqual(added.map((move) => move.text).sort());
				expect(new Set(after.map((bullet) => bullet.id)).size).toBe(after.length);
				expect({ ...result.draft, experience: [], projects: [] }).toEqual({ ...start, experience: [], projects: [] });

				// Each refused removal names its bullet, which is still on the page.
				for (const { rule } of result.refusals) {
					const kept = /^Keep "([^"]+)"/.exec(rule)?.[1];
					if (kept) expect(after.map((bullet) => bullet.id)).toContain(kept);
				}
			}),
			{ numRuns: 150 },
		);
		// The rule under test is what happens when some moves fail: most replies above must have some of each.
		expect(partial).toBeGreaterThan(30);
	});

	it("applies whole, in order, every reply of removals the gate passes together", () => {
		fc.assert(
			fc.property(fc.uniqueArray(fc.constantFrom(...ids), { maxLength: FIT_MOVES_MAX }), (gone) => {
				const together = structuredClone(start);
				for (const entry of [...together.experience, ...together.projects])
					entry.bullets = entry.bullets.filter((bullet) => !gone.includes(bullet.id));
				const reply = gone.map((id) => ({ remove: id }));
				const result = applyMoves(start, reply, "fit-1", gate);
				if (gate(together).length) expect(result.refusals).not.toEqual([]);
				else expect(result).toMatchObject({ refusals: [], moves: reply, draft: together });
			}),
			{ numRuns: 100 },
		);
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
