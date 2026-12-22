import { afterEach, expect, it, vi } from "vite-plus/test";
import { resumeBuild, markResumeBuild } from "@reactive-resume/api/features/runs/resume-build";
import { enableRoleSearch, isRoleSearchAvailable } from "@reactive-resume/api/features/search/procedure";
import { startRunWorker } from "./run-worker";

const runReportWorker = vi.hoisted(() => vi.fn(async (_stop: AbortSignal) => {}));
vi.mock("@reactive-resume/api/features/dorel/reports", () => ({ runReportWorker }));
const runWorker = vi.hoisted(() => vi.fn<(stop: AbortSignal) => Promise<void>>());
vi.mock("@reactive-resume/api/features/runs/worker", () => ({ runWorker }));
const env = vi.hoisted(() => ({ RUN_WORKERS: 3 }));
vi.mock("@reactive-resume/env/server", () => ({ env }));

afterEach(() => {
	markResumeBuild(null);
	enableRoleSearch(false);
	runWorker.mockReset();
	runReportWorker.mockClear();
	vi.restoreAllMocks();
});

it.each([1, 3, 20])("starts %i loops and one report loop, and stop waits for every one of them", async (count) => {
	env.RUN_WORKERS = count;
	const loops = Array.from({ length: count }, () => Promise.withResolvers<void>());
	for (const loop of loops) runWorker.mockReturnValueOnce(loop.promise);
	const worker = startRunWorker();
	expect(runWorker).toHaveBeenCalledTimes(count);
	expect(runReportWorker).toHaveBeenCalledOnce();
	expect(resumeBuild()?.name).toBe("resume-package");
	expect(isRoleSearchAvailable()).toBe(true);
	const signals = new Set([...runWorker.mock.calls, ...runReportWorker.mock.calls].map(([signal]) => signal));
	expect(signals.size).toBe(1);
	const [signal] = signals;
	expect(signal?.aborted).toBe(false);

	const stopped = vi.fn();
	const drain = worker.stop().then(stopped);
	expect(signal?.aborted).toBe(true);
	for (const loop of loops) {
		await new Promise(setImmediate);
		expect(stopped).not.toHaveBeenCalled();
		loop.resolve();
	}
	await drain;
	expect(stopped).toHaveBeenCalledOnce();
});

it("logs a loop that fails without run details, and the other loops go on", async () => {
	env.RUN_WORKERS = 3;
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const others = Promise.withResolvers<void>();
	runWorker.mockReturnValue(others.promise).mockRejectedValueOnce(new Error("private step payload"));
	const worker = startRunWorker();
	await new Promise(setImmediate);
	expect(log.mock.calls).toEqual([["[runs] The run worker stopped."]]);
	expect(runWorker.mock.calls.map(([signal]) => signal.aborted)).toEqual([false, false, false]);

	const stopped = vi.fn();
	const drain = worker.stop().then(stopped);
	await new Promise(setImmediate);
	expect(stopped).not.toHaveBeenCalled();
	others.resolve();
	await drain;
	expect(log).toHaveBeenCalledOnce();
});
