import type { Procedure } from "./procedure";
import type { RunPause, RunStepStatus } from "@reactive-resume/schema/runs";
import { describe, expect, it } from "vite-plus/test";
import {
	currentOutputs,
	defineProcedure,
	fingerprint,
	inputsFrom,
	nextWork,
	readersToReset,
	runPauseOf,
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
	output: unknown;
	inputsHash: string | null;
};
const input: RunPause = { kind: "needs-input", needs: "a name", step: "x" };
const limit: RunPause = { kind: "provider-limit", until: "2026-12-17T13:00:00.000Z", step: "x" };
/** A build run to the end from the draft `text`, each step saved as the worker saves it. */
function completed(text: string): Row[] {
	const done = (key: string, output: unknown, given: Record<string, unknown>): Row => ({
		key,
		status: "done",
		attempts: 0,
		pauseReason: null,
		output,
		inputsHash: fingerprint(given),
	});
	const reviews = ["a", "b", "c"].map((letter) => done(`review-${letter}`, `${letter} of ${text}`, { draft: text }));
	return [
		done("draft", text, {}),
		...reviews,
		done("finish", "summary", Object.fromEntries(reviews.map((row) => [row.key, row.output]))),
	];
}
const rowOf = (rows: Row[], key: string) => {
	const row = rows.find((candidate) => candidate.key === key);
	if (!row) throw new Error(key);
	return row;
};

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

describe("currentOutputs: an output counts only while its step is done and what it read is current", () => {
	const finished = () => {
		const rows = completed("v1");
		return { rows, set: (key: string, patch: Partial<Row>) => Object.assign(rowOf(rows, key), patch) };
	};

	it("hands on every output of a run whose steps are all done from what they read", () => {
		const { rows } = finished();
		expect([...currentOutputs(build(), rows).keys()]).toEqual(["draft", "review-a", "review-b", "review-c", "finish"]);
	});

	it.each([
		["stale", { status: "stale" }],
		["failed after an earlier success", { status: "failed", attempts: 3 }],
		["paused for input after an earlier success", { status: "pending", pauseReason: input }],
		["paused for a provider limit after an earlier success", { status: "pending", pauseReason: limit }],
		["running after an earlier success", { status: "running", attempts: 1 }],
		["pending after a throw, after an earlier success", { status: "pending", attempts: 1 }],
	] as const)("a step that is %s exposes no output, and nothing that read it counts either", (_, patch) => {
		const { rows, set } = finished();
		set("draft", patch);
		const current = currentOutputs(build(), rows);
		expect(rowOf(rows, "draft").output).toBe("v1");
		expect([...current.keys()]).toEqual([]);
		expect(inputsFrom({ reads: ["draft"] }, current)).toEqual({ draft: null });
	});

	it("a group member in any of those states hands nothing on to the step after a group that went on", () => {
		const { rows, set } = finished();
		set("review-c", { status: "failed", attempts: 3 });
		const current = currentOutputs(build({ reviews: { needed: 2 } }), rows);
		expect(current.has("review-c")).toBe(false);
		expect(inputsFrom({ reads: ["review-a", "review-b", "review-c"] }, current)).toEqual({
			"review-a": "a of v1",
			"review-b": "b of v1",
			"review-c": null,
		});
		// The step after was given review-c's earlier review, which no longer counts: its own output doesn't either.
		expect(current.has("finish")).toBe(false);
	});

	it("a done step given outputs that have since changed exposes nothing", () => {
		const { rows, set } = finished();
		set("draft", { output: "v2", inputsHash: fingerprint({}) });
		const current = currentOutputs(build(), rows);
		expect([...current.keys()]).toEqual(["draft"]);
	});

	it("with no procedure, only being done counts", () => {
		const { rows, set } = finished();
		set("review-b", { status: "stale" });
		expect([...currentOutputs(undefined, rows).keys()]).toEqual(["draft", "review-a", "review-c", "finish"]);
	});
});

describe("readersToReset, after a step settles", () => {
	it("resets the step after a two-of-three group when one review fails on the new draft (the verdict's sequence)", () => {
		const procedure = build({ reviews: { needed: 2 } });
		const rows = completed("v1");
		// The draft changes, A and B review the new one, C fails on it.
		Object.assign(rowOf(rows, "draft"), { output: "v2" });
		for (const key of ["review-a", "review-b"])
			Object.assign(rowOf(rows, key), { output: `${key.at(-1)} of v2`, inputsHash: fingerprint({ draft: "v2" }) });
		Object.assign(rowOf(rows, "review-c"), { status: "failed", attempts: 3, inputsHash: fingerprint({ draft: "v2" }) });
		expect(readersToReset(procedure, rows, "review-c")).toEqual(["finish"]);
		// Run again, it's given only the current reviews.
		expect(inputsFrom({ reads: ["review-a", "review-b", "review-c"] }, currentOutputs(procedure, rows))).toEqual({
			"review-a": "a of v2",
			"review-b": "b of v2",
			"review-c": null,
		});
	});

	const cases = [
		["done", {}, true],
		["failed", { status: "failed", attempts: 3 }, true],
		["stale", { status: "stale" }, true],
		["running, left by a dead worker", { status: "running", attempts: 1 }, true],
		["pending after a throw", { status: "pending", attempts: 1 }, true],
		["paused for input", { status: "pending", pauseReason: input }, true],
		["paused for a provider limit", { status: "pending", pauseReason: limit }, true],
		["pending, never started", { status: "pending", inputsHash: null }, false],
	] as const;

	it.each(cases)(
		"resets a reader in a group that is %s when its source settles with a new output",
		(_, patch, reset) => {
			const rows = completed("v1");
			Object.assign(rowOf(rows, "review-b"), patch);
			Object.assign(rowOf(rows, "draft"), { output: "v2" });
			expect(readersToReset(build(), rows, "draft").includes("review-b")).toBe(reset);
		},
	);

	it.each(cases)("resets a single reader that is %s when its source settles with a new output", (_, patch, reset) => {
		const rows = completed("v1");
		Object.assign(rowOf(rows, "finish"), patch);
		Object.assign(rowOf(rows, "review-a"), { output: "a, again" });
		expect(readersToReset(build(), rows, "review-a")).toEqual(reset ? ["finish"] : []);
	});

	it.each(cases)("keeps a reader that is %s when its source settles with the same output", (_, patch) => {
		const rows = completed("v1");
		Object.assign(rowOf(rows, "finish"), patch);
		expect(readersToReset(build(), rows, "review-a")).toEqual([]);
	});

	it.each([
		["fails for good", { status: "failed", attempts: 3 }],
		["pauses for input", { status: "pending", pauseReason: input }],
		["pauses for a provider limit", { status: "pending", pauseReason: limit }],
	] as const)("resets the readers given a source's earlier output when the source %s", (_, patch) => {
		const rows = completed("v1");
		Object.assign(rowOf(rows, "review-a"), patch);
		expect(readersToReset(build(), rows, "review-a")).toEqual(["finish"]);
	});

	it("resets a reader given nothing when its source later is done, even with the source's older saved output", () => {
		const rows = completed("v1");
		// finish ran while review-c had failed, so it was given null for it.
		const given = { "review-a": "a of v1", "review-b": "b of v1", "review-c": null };
		Object.assign(rowOf(rows, "finish"), { inputsHash: fingerprint(given) });
		expect(readersToReset(build(), rows, "review-c")).toEqual(["finish"]);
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
