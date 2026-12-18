import type { Procedure } from "./procedure";
import type { RunStepStatus } from "@reactive-resume/schema/runs";
import { describe, expect, it } from "vite-plus/test";
import { defineProcedure, nextWork, sameOutput, staleAfter } from "./procedure";

const work = async () => ({ output: null });
const build = (groups?: Procedure["groups"]): Procedure =>
	defineProcedure({
		name: "build",
		steps: [
			{ key: "draft", run: work },
			{ key: "review-a", reads: ["draft"], group: "reviews", run: work },
			{ key: "review-b", reads: ["draft"], group: "reviews", run: work },
			{ key: "review-c", reads: ["draft"], group: "reviews", run: work },
			{ key: "finish", reads: ["review-a", "review-b", "review-c"], run: work },
		],
		...(groups ? { groups } : {}),
	});
const states = (statuses: Record<string, RunStepStatus>) =>
	Object.entries(statuses).map(([key, status]) => ({ key, status }));

describe("nextWork", () => {
	it("starts at the first step", () => {
		expect(nextWork(build(), states({}))).toEqual({ kind: "work", keys: ["draft"] });
	});

	it("works a group's unfinished steps together, skipping the done ones", () => {
		const steps = states({ draft: "done", "review-a": "done", "review-b": "pending", "review-c": "running" });
		expect(nextWork(build(), steps)).toEqual({ kind: "work", keys: ["review-b", "review-c"] });
	});

	it("works an earlier stale step before going on", () => {
		const steps = states({ draft: "stale", "review-a": "done", "review-b": "done", "review-c": "done" });
		expect(nextWork(build(), steps)).toEqual({ kind: "work", keys: ["draft"] });
	});

	it("fails at a group with fewer done steps than it needs, naming the failed ones", () => {
		const steps = states({ draft: "done", "review-a": "done", "review-b": "failed", "review-c": "done" });
		expect(nextWork(build(), steps)).toEqual({ kind: "failed", keys: ["review-b"] });
	});

	it("goes on past a group once enough of it is done (two of three)", () => {
		const steps = states({ draft: "done", "review-a": "done", "review-b": "failed", "review-c": "done" });
		expect(nextWork(build({ reviews: { needed: 2 } }), steps)).toEqual({ kind: "work", keys: ["finish"] });
	});

	it("tries a group's open steps before judging it", () => {
		const steps = states({ draft: "done", "review-a": "failed", "review-b": "failed", "review-c": "pending" });
		expect(nextWork(build({ reviews: { needed: 2 } }), steps)).toEqual({ kind: "work", keys: ["review-c"] });
	});

	it("fails at a single failed step and completes when every step is done", () => {
		expect(nextWork(build(), states({ draft: "failed" }))).toEqual({ kind: "failed", keys: ["draft"] });
		const all = states({ draft: "done", "review-a": "done", "review-b": "done", "review-c": "done", finish: "done" });
		expect(nextWork(build(), all)).toEqual({ kind: "complete" });
	});
});

describe("staleAfter", () => {
	const done = states({ draft: "running", "review-a": "done", "review-b": "done", "review-c": "pending" });

	it("marks the done steps that read a changed output", () => {
		expect(staleAfter(build(), done, "draft", { text: "v1" }, { text: "v2" })).toEqual(["review-a", "review-b"]);
	});

	it("marks nothing when the output didn't change, whatever its key order", () => {
		expect(staleAfter(build(), done, "draft", { a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toEqual([]);
	});

	it("marks only direct readers, never steps further down", () => {
		const steps = states({
			draft: "done",
			"review-a": "running",
			"review-b": "done",
			"review-c": "done",
			finish: "done",
		});
		expect(staleAfter(build(), steps, "review-a", "ok", "changed")).toEqual(["finish"]);
		expect(staleAfter(build(), steps, "draft", "old", "new")).toEqual(["review-b", "review-c"]);
	});
});

describe("sameOutput", () => {
	it("compares outputs as jsonb keeps them", () => {
		expect(sameOutput(null, undefined)).toBe(true);
		expect(sameOutput({ a: undefined, b: 1 }, { b: 1 })).toBe(true);
		expect(sameOutput([1, 2], [2, 1])).toBe(false);
	});
});

describe("defineProcedure", () => {
	it("refuses reads of later steps, reads inside a group, split groups and impossible group counts", () => {
		const step = (key: string, extra: object = {}) => ({ key, run: work, ...extra });
		expect(() => defineProcedure({ name: "p", steps: [step("a", { reads: ["b"] }), step("b")] })).toThrow(
			/not an earlier/,
		);
		expect(() =>
			defineProcedure({ name: "p", steps: [step("a", { group: "g" }), step("b", { group: "g", reads: ["a"] })] }),
		).toThrow(/own group/);
		expect(() =>
			defineProcedure({ name: "p", steps: [step("a", { group: "g" }), step("b"), step("c", { group: "g" })] }),
		).toThrow(/split/);
		expect(() =>
			defineProcedure({ name: "p", steps: [step("a", { group: "g" })], groups: { g: { needed: 2 } } }),
		).toThrow(/needs 2 of 1/);
		expect(() => defineProcedure({ name: "p", steps: [step("a"), step("a")] })).toThrow(/twice/);
	});
});
