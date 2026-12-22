import type { ApplicationLane } from "@reactive-resume/schema/applications/lanes";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { APPLICATION_STATUSES, applicationClosedReasonSchema } from "@reactive-resume/schema/applications/data";
import { createDefaultApplicationLanes, MAX_APPLICATION_LANES } from "@reactive-resume/schema/applications/lanes";
import { stageRecord } from "./records";
import { planStages, stageFor } from "./stages";

const added = (id: string, category: string, fields: Record<string, unknown> = {}) =>
	stageRecord.parse({ id, category, label: id, color: "#112233", position: 0, ...fields });
const names = (lanes: ApplicationLane[]) =>
	lanes.map((lane) => `${lane.label ?? lane.category}${lane.retiredAt ? " (removed)" : ""}`);

/** Many accounts and exports: built-in stages in any order and look, added ones in use or removed, some alike. */
const look = {
	color: fc.constantFrom("#111111", "#222222"),
	position: fc.integer({ min: 0, max: 50 }),
};
const custom = (prefix: string) =>
	fc
		.array(
			fc.record({
				...look,
				category: fc.constantFrom(...APPLICATION_STATUSES),
				label: fc.constantFrom("Phone call", "phone CALL", "Ghosted", "Take-home", "Panel"),
				closedReason: fc.option(fc.constantFrom(...applicationClosedReasonSchema.options)),
				retiredAt: fc.option(fc.constant(new Date("2026-10-01T00:00:00.000Z")), { freq: 3 }),
			}),
			{ maxLength: 60 },
		)
		.map((stages) =>
			stages.map((stage, index) => ({
				...stage,
				id: `${prefix}-${index}`,
				systemKey: null,
				closedReason: stage.category === "closed" ? stage.closedReason : null,
			})),
		);
const builtIn = (prefix: string) =>
	fc
		.tuple(...APPLICATION_STATUSES.map(() => fc.record({ ...look, label: fc.option(fc.constant("Phone call")) })))
		.map((looks) =>
			createDefaultApplicationLanes().map((lane, index) => ({ ...lane, ...looks[index], id: `${prefix}-${lane.id}` })),
		);
const account = fc.tuple(builtIn("mine"), custom("mine")).map(([own, extra]) => {
	let inUse = own.length;
	return [...own, ...extra.filter((lane) => lane.retiredAt || ++inUse <= MAX_APPLICATION_LANES)];
});
const exported = fc
	.tuple(fc.subarray([...APPLICATION_STATUSES]), builtIn("old"), custom("old"))
	.map(([kept, own, extra]) =>
		[...own.filter((lane) => kept.includes(lane.category)), ...extra].map((lane) => stageRecord.parse(lane)),
	);
const mode = fc.constantFrom("append" as const, "replace" as const);
const inUse = (lanes: readonly ApplicationLane[]) => lanes.filter((lane) => !lane.retiredAt).length;
const inOrder = (lanes: readonly ApplicationLane[]) =>
	lanes.toSorted((a, b) => a.position - b.position || a.id.localeCompare(b.id));

describe("planStages", () => {
	it("keeps one built-in stage per status and at most 40 in use, whatever the export holds", () => {
		fc.assert(
			fc.property(account, exported, mode, (mine, stages, how) => {
				const { lanes, ids, added, exists, limited } = planStages(mine, stages, how);
				expect(lanes.flatMap((lane) => lane.systemKey ?? []).toSorted()).toEqual([...APPLICATION_STATUSES].toSorted());
				expect(inUse(lanes)).toBeLessThanOrEqual(MAX_APPLICATION_LANES);
				// Removed stages come in only while both together fit, so an import never makes a longer list than that.
				if (how === "replace") expect(lanes.length).toBeLessThanOrEqual(MAX_APPLICATION_LANES);
				expect(lanes.map((lane) => lane.position)).toEqual(lanes.map((_, index) => index));
				// Every added stage is either somewhere or over the limit, and only those in use count as new or already there.
				const custom = stages.filter((stage) => !stage.systemKey);
				expect(custom.filter((stage) => ids.has(stage.id)).length + limited).toBe(custom.length);
				expect(added + exists).toBe(custom.filter((stage) => !stage.retiredAt && ids.has(stage.id)).length);
				for (const [from, to] of ids)
					expect(lanes.find((lane) => lane.id === to)?.category).toBe(
						stages.find((stage) => stage.id === from)?.category,
					);
			}),
			{ numRuns: 200 },
		);
	});

	it("leaves every stage the account had as it was, in the same order, when adding", () => {
		fc.assert(
			fc.property(account, exported, (mine, stages) => {
				const { lanes } = planStages(mine, stages, "append");
				const kept = lanes.filter((lane) => mine.some((own) => own.id === lane.id));
				const look = ({ position: _position, ...lane }: ApplicationLane) => lane;
				expect(kept.map(look)).toEqual(inOrder(mine).map(look));
			}),
			{ numRuns: 200 },
		);
	});

	it("puts every application in a stage in use of its own status and outcome", () => {
		const application = fc.record({
			status: fc.constantFrom(...APPLICATION_STATUSES),
			closedReason: fc.option(fc.constantFrom(...applicationClosedReasonSchema.options)),
			pick: fc.nat(),
		});
		fc.assert(
			fc.property(account, exported, mode, fc.array(application, { maxLength: 20 }), (mine, stages, how, list) => {
				const { lanes, ids } = planStages(mine, stages, how);
				for (const { pick, ...item } of list) {
					const stage = stages[pick % (stages.length + 1)];
					const lane = lanes.find(({ id }) => id === stageFor(lanes, ids.get(stage?.id ?? "gone"), item));
					expect(lane).toMatchObject({ category: item.status, retiredAt: null });
					if (lane?.closedReason) expect(lane.closedReason).toBe(item.closedReason);
				}
			}),
			{ numRuns: 200 },
		);
	});

	it("adds missing stages after the last one in use of their category, in the export's order", () => {
		const mine = [
			...createDefaultApplicationLanes(),
			{ ...added("Phone call", "interview"), position: 6 },
			{ ...added("Old round", "interview", { retiredAt: "2026-10-01" }), position: 7 },
		];
		const { lanes } = planStages(
			mine,
			[added("Second interview", "interview", { position: 9 }), added("Panel", "interview", { position: 8 })],
			"append",
		);
		expect(names(lanes)).toEqual([
			"saved",
			"applied",
			"screening",
			"interview",
			"offer",
			"closed",
			"Phone call",
			"Panel",
			"Second interview",
			"Old round (removed)",
		]);
	});

	it("maps a stage to one with the same category and label, ignoring case, but one in use never to a removed one", () => {
		const mine = [
			...createDefaultApplicationLanes(),
			added("Second interview", "interview"),
			added("Panel", "interview", { retiredAt: "2026-10-01" }),
		];
		const plan = planStages(
			mine,
			[
				added("a", "interview", { label: "SECOND Interview" }),
				added("b", "offer", { label: "Second interview" }),
				added("c", "interview", { label: "Panel" }),
				added("d", "interview", { label: "second interview", retiredAt: "2026-10-01" }),
			],
			"append",
		);
		expect(plan.ids.get("a")).toBe("Second interview");
		expect(plan.ids.get("d")).toBe("Second interview");
		expect(plan.created).toEqual([plan.ids.get("b"), plan.ids.get("c")]);
		expect(plan).toMatchObject({ added: 2, exists: 1 });
	});

	it("gives the last free places to stages in use before removed ones, and counts the rest", () => {
		const many = Array.from({ length: 33 }, (_, index) => added(`Round ${index}`, "interview"));
		const plan = planStages(
			createDefaultApplicationLanes(),
			[
				added("Removed", "interview", { retiredAt: "2026-10-01" }),
				...many,
				added("Last", "interview", { position: 1 }),
				added("One too many", "interview", { position: 2 }),
			],
			"append",
		);
		expect(plan.lanes).toHaveLength(MAX_APPLICATION_LANES);
		expect(plan.limited).toBe(2);
		expect(plan.ids.has("Last")).toBe(true);
		expect(plan.ids.has("Removed")).toBe(false);
	});

	it("takes the export's names, colors and order when replacing, and drops the account's own stages", () => {
		const mine = [...createDefaultApplicationLanes(), added("Mine", "offer")];
		const [saved, applied, ...rest] = createDefaultApplicationLanes().map((lane) =>
			stageRecord.parse({ ...lane, id: `old-${lane.id}`, position: lane.position + 1 }),
		);
		if (!saved || !applied) throw new Error("No default stages");
		const plan = planStages(
			mine,
			[
				saved,
				{ ...applied, label: "Sent", color: "#123456", position: 0 },
				added("Take-home", "interview", { position: 1.5 }),
				...rest,
			],
			"replace",
		);
		expect(names(plan.lanes)).toEqual(["Sent", "saved", "Take-home", "screening", "interview", "offer", "closed"]);
		expect(plan.lanes[0]).toMatchObject({ id: "applied", color: "#123456", position: 0 });
		// An export without stages leaves the built-in ones as they are.
		expect(planStages(mine, [], "replace").lanes).toEqual(createDefaultApplicationLanes());
	});
});
