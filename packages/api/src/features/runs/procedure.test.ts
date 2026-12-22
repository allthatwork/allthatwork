import type { Procedure } from "./procedure";
import type { RunPause, RunStepStatus } from "@reactive-resume/schema/runs";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import {
	currentOutputs,
	defineProcedure,
	inputsFrom,
	missingSteps,
	nextWork,
	runPauseOf,
	sameOutput,
	stepsToReset,
	toRunPause,
	waitingPause,
} from "./procedure";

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

type Row = {
	key: string;
	status: RunStepStatus;
	attempts: number;
	pauseReason: RunPause | null;
	input: unknown;
	startedAt: Date | null;
	output: unknown;
};
const input: RunPause = { kind: "needs-input", needs: "a name", step: "x" };
const limit: RunPause = { kind: "provider-limit", until: "2026-12-17T13:00:00.000Z", step: "x" };
const started = new Date("2026-12-17T12:00:00.000Z");
/** A build run to the end from the draft `text`, each step saved as the worker saves it. */
function completed(text: string): Row[] {
	const done = (key: string, output: unknown): Row => ({
		key,
		status: "done",
		attempts: 0,
		pauseReason: null,
		input: null,
		startedAt: started,
		output,
	});
	return [
		done("draft", text),
		...["a", "b", "c"].map((letter) => done(`review-${letter}`, `${letter} of ${text}`)),
		done("finish", "summary"),
	];
}
const rowOf = (rows: Row[], key: string) => {
	const row = rows.find((candidate) => candidate.key === key);
	if (!row) throw new Error(key);
	return row;
};
const never: Partial<Row> = {
	status: "pending",
	attempts: 0,
	pauseReason: null,
	input: null,
	startedAt: null,
	output: null,
};

describe("missingSteps", () => {
	const of = (...keys: string[]) => defineProcedure({ name: "p", steps: keys.map((key) => ({ key, run: work })) });
	const saved = (...rows: string[]) =>
		rows.map((row) => {
			const [key = "", status = "pending"] = row.split(":") as [string, RunStepStatus?];
			return { ...never, key, status, startedAt: status === "pending" ? null : started } as Row;
		});

	it("adds nothing to a run that has the same steps", () => {
		expect(missingSteps(of("a", "b", "c"), saved("a:done", "b", "c"))).toEqual([]);
	});

	it("gives the steps the run lacks when they come after the last one started", () => {
		expect(missingSteps(of("a", "new", "c", "end"), saved("a:done", "c"))).toEqual(["new", "end"]);
		expect(missingSteps(of("a", "new", "c"), saved("a:failed", "c"))).toEqual(["new"]);
		// Nothing has started: any place will do, the first included.
		expect(missingSteps(of("new", "a"), saved("a"))).toEqual(["new"]);
	});

	it("refuses a missing step before or among those that have started, whatever state they are in", () => {
		for (const status of ["running", "stale", "failed", "done"])
			expect(missingSteps(of("a", "new", "c"), saved("a:done", `c:${status}`)), status).toBeNull();
		// Reset to pending, but it had started.
		const reset = saved("a:done", "c").map((row) => (row.key === "c" ? { ...row, startedAt: started } : row));
		expect(missingSteps(of("a", "new", "c"), reset)).toBeNull();
	});

	it("refuses a saved step the procedure doesn't have, and another order", () => {
		expect(missingSteps(of("a", "c"), saved("a:done", "old", "c"))).toBeNull();
		expect(missingSteps(of("a", "new"), saved("a:done", "old"))).toBeNull();
		expect(missingSteps(of("a", "b", "c", "d"), saved("a", "c", "b"))).toBeNull();
	});

	it("goes on only when the saved steps are the procedure's with later, unstarted ones left out", () => {
		const keys = ["a", "b", "c", "d", "e"];
		const row = fc.record({
			key: fc.constantFrom(...keys, "gone"),
			status: fc.constantFrom<RunStepStatus>("pending", "running", "stale", "failed", "done"),
		});
		fc.assert(
			fc.property(fc.uniqueArray(row, { selector: ({ key }) => key }), (rows) => {
				const result = missingSteps(
					of(...keys),
					rows.map(({ key, status }) => saved(`${key}:${status}`)[0] as Row),
				);
				const order = rows.map(({ key }) => key).join("");
				const lacking = keys.filter((key) => !order.includes(key));
				const last = rows
					.filter(({ status }) => status !== "pending")
					.map(({ key }) => key)
					.sort()
					.at(-1);
				const fits = [...order].sort().join("") === order && !order.includes("gone");
				expect(result).toEqual(fits && lacking.every((key) => !last || key > last) ? lacking : null);
			}),
		);
	});
});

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

describe("currentOutputs: an output counts only while its step is done", () => {
	it("hands on the output of every done step", () => {
		expect([...currentOutputs(completed("v1")).keys()]).toEqual([
			"draft",
			"review-a",
			"review-b",
			"review-c",
			"finish",
		]);
	});

	it.each([
		["stale", { status: "stale" }],
		["failed after an earlier success", { status: "failed", attempts: 3 }],
		["paused for input after an earlier success", { status: "pending", pauseReason: input }],
		["paused for a provider limit after an earlier success", { status: "pending", pauseReason: limit }],
		["running after an earlier success", { status: "running", attempts: 1 }],
		["pending after a throw, after an earlier success", { status: "pending", attempts: 1 }],
	] as const)("a step that is %s hands on nothing, though its earlier output is still saved", (_, patch) => {
		const rows = completed("v1");
		Object.assign(rowOf(rows, "review-c"), patch);
		const current = currentOutputs(rows);
		expect(rowOf(rows, "review-c").output).toBe("c of v1");
		expect(current.has("review-c")).toBe(false);
		expect(inputsFrom({ reads: ["review-a", "review-b", "review-c"] }, current)).toEqual({
			"review-a": "a of v1",
			"review-b": "b of v1",
			"review-c": null,
		});
	});
});

describe("stepsToReset: a changed output resets every later step that started", () => {
	// Every state a later step can be in. Only one that never started is left alone.
	const cases = [
		["done", {}, true],
		["failed", { status: "failed", attempts: 3 }, true],
		["stale", { status: "stale" }, true],
		["running, left by a dead worker", { status: "running", attempts: 1 }, true],
		["pending after a throw", { status: "pending", attempts: 1 }, true],
		["paused for input", { status: "pending", pauseReason: input }, true],
		["paused for a provider limit", { status: "pending", pauseReason: limit }, true],
		["pending, just resumed with the user's input", { status: "pending", input: "approved" }, true],
		["pending, never started", never, false],
		["stale with no start time", { status: "stale", startedAt: null }, true],
	] as const;

	it.each(cases)("resets a later step that is %s", (_, patch, reset) => {
		const rows = completed("v1");
		Object.assign(rowOf(rows, "finish"), patch);
		expect(stepsToReset(build(), rows, "draft").includes("finish")).toBe(reset);
	});

	it("resets later steps whether or not they read the changed one", () => {
		// finish reads only the reviews, not the draft.
		expect(stepsToReset(build(), completed("v1"), "draft")).toEqual(["review-a", "review-b", "review-c", "finish"]);
	});

	it("leaves the changed step's own group and every earlier step alone", () => {
		expect(stepsToReset(build(), completed("v1"), "review-b")).toEqual(["finish"]);
		expect(stepsToReset(build(), completed("v1"), "finish")).toEqual([]);
	});

	it("a group's leftover member, done later, resets the steps after its group", () => {
		const rows = completed("v1");
		Object.assign(rowOf(rows, "review-c"), { status: "pending", pauseReason: limit, output: null });
		expect(stepsToReset(build({ reviews: { needed: 2 } }), rows, "review-c")).toEqual(["finish"]);
	});

	it("compares outputs as jsonb keeps them, so the same output resets nothing", () => {
		expect(sameOutput({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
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

describe("toRunPause", () => {
	it("keeps what a step said about a provider limit, and adds nothing when it said nothing", () => {
		const until = new Date("2026-12-18T12:00:00Z");
		expect(toRunPause({ kind: "provider-limit", until, detail: { limited: ["a"] } }, "draft")).toEqual({
			kind: "provider-limit",
			until: "2026-12-18T12:00:00.000Z",
			step: "draft",
			detail: { limited: ["a"] },
		});
		expect(toRunPause({ kind: "provider-limit", until }, "draft")).toEqual({
			kind: "provider-limit",
			until: "2026-12-18T12:00:00.000Z",
			step: "draft",
		});
	});
});
