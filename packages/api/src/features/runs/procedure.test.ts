import type { Procedure } from "./procedure";
import type { RunPause, RunStepStatus } from "@reactive-resume/schema/runs";
import { describe, expect, it } from "vite-plus/test";
import { defineProcedure, nextWork, runPauseOf, sameOutput, staleAfter, waitingPause } from "./procedure";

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
	Object.entries(statuses).map(([key, status]) => ({ key, status, attempts: 0, pauseReason: null as RunPause | null }));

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

describe("nextWork with paused steps", () => {
	const reviewed = states({ draft: "done", "review-a": "done", "review-b": "done", "review-c": "pending" });

	it("goes on past a group with enough done while a sibling still waits (two of three)", () => {
		const twoOfThree = build({ reviews: { needed: 2 } });
		expect(nextWork(twoOfThree, reviewed, new Set(["review-c"]))).toEqual({ kind: "work", keys: ["finish"] });
	});

	it("waits on a group's paused steps while fewer than needed are done, even beside a failed one", () => {
		expect(nextWork(build(), reviewed, new Set(["review-c"]))).toEqual({ kind: "waiting", keys: ["review-c"] });
		const short = states({ draft: "done", "review-a": "done", "review-b": "failed", "review-c": "pending" });
		expect(nextWork(build({ reviews: { needed: 2 } }), short, new Set(["review-c"]))).toEqual({
			kind: "waiting",
			keys: ["review-c"],
		});
	});

	it("waits on a single paused step, and works the open siblings of a waiting one", () => {
		expect(nextWork(build(), states({ draft: "pending" }), new Set(["draft"]))).toEqual({
			kind: "waiting",
			keys: ["draft"],
		});
		const mixed = states({ draft: "done", "review-a": "pending", "review-b": "pending", "review-c": "done" });
		expect(nextWork(build(), mixed, new Set(["review-a"]))).toEqual({ kind: "work", keys: ["review-b"] });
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

	it("marks only direct readers, never steps further down, and resets a reader its dead worker left running", () => {
		const steps = states({
			draft: "done",
			"review-a": "running",
			"review-b": "done",
			"review-c": "done",
			finish: "done",
		});
		expect(staleAfter(build(), steps, "review-a", "ok", "changed")).toEqual(["finish"]);
		expect(staleAfter(build(), steps, "draft", "old", "new")).toEqual(["review-a", "review-b", "review-c"]);
	});
});

describe("staleAfter, by the reader's status", () => {
	const input: RunPause = { kind: "needs-input", needs: "a name", step: "x" };
	const limit: RunPause = { kind: "provider-limit", until: "2026-12-17T13:00:00.000Z", step: "x" };
	// Every state a reader can be in when the output it read changes. Only a reader that never started is left alone.
	const cases = [
		["done", { status: "done" }, true],
		["failed", { status: "failed", attempts: 3 }, true],
		["stale", { status: "stale" }, true],
		["running, left by a dead worker", { status: "running", attempts: 1 }, true],
		["pending after a throw", { status: "pending", attempts: 1 }, true],
		["paused for input", { status: "pending", pauseReason: input }, true],
		["paused for a provider limit", { status: "pending", pauseReason: limit }, true],
		["pending, never started", { status: "pending" }, false],
	] as const;
	const withReader = (key: string, state: (typeof cases)[number][1]) => [
		...states({ draft: "done", "review-a": "done", "review-b": "done", "review-c": "done", finish: "done" }).filter(
			(step) => step.key !== key,
		),
		{ key, attempts: 0, pauseReason: null, ...state },
	];

	it.each(cases)("a reader in a group that is %s is reset when its input changes", (_, state, reset) => {
		const steps = withReader("review-b", state);
		expect(staleAfter(build(), steps, "draft", "old", "new").includes("review-b")).toBe(reset);
		expect(staleAfter(build(), steps, "draft", "same", "same")).toEqual([]);
	});

	it.each(cases)("a single reader that is %s is reset when its input changes", (_, state, reset) => {
		const steps = withReader("finish", state);
		expect(staleAfter(build(), steps, "review-a", "old", "new")).toEqual(reset ? ["finish"] : []);
		expect(staleAfter(build(), steps, "review-a", "same", "same")).toEqual([]);
	});
});

describe("pauses", () => {
	const now = new Date("2026-12-17T12:00:00.000Z");
	const input = { kind: "needs-input" as const, needs: "a name", step: "ask" };
	const later = { kind: "provider-limit" as const, until: "2026-12-17T13:00:00.000Z", step: "late" };
	const sooner = { kind: "provider-limit" as const, until: "2026-12-17T12:30:00.000Z", step: "soon" };
	const passed = { kind: "provider-limit" as const, until: "2026-12-17T11:00:00.000Z", step: "past" };

	it("holds a needs-input pause until it's cleared, and a provider limit until its time", () => {
		expect(waitingPause({ pauseReason: input }, now)).toEqual(input);
		expect(waitingPause({ pauseReason: later }, now)).toEqual(later);
		expect(waitingPause({ pauseReason: passed }, now)).toBeNull();
		expect(waitingPause({ pauseReason: null }, now)).toBeNull();
	});

	it("shows the run as waiting for input first, else on the limit that ends soonest", () => {
		expect(runPauseOf([later, input, sooner])?.pauseReason).toEqual(input);
		expect(runPauseOf([later, sooner])).toEqual({ pauseReason: sooner, runAfter: new Date(sooner.until) });
		expect(runPauseOf([])).toBeNull();
	});

	it("wakes the run at the soonest limit of any waiting step, even while another waits for input", () => {
		expect(runPauseOf([input, later])).toEqual({ pauseReason: input, runAfter: new Date(later.until) });
		// A sibling left waiting in a group that already went on still wakes the run when its limit ends.
		expect(runPauseOf([input], [input, sooner])).toEqual({ pauseReason: input, runAfter: new Date(sooner.until) });
		expect(runPauseOf([later], [later, sooner])).toEqual({ pauseReason: later, runAfter: new Date(sooner.until) });
		expect(runPauseOf([input])).toEqual({ pauseReason: input, runAfter: null });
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
