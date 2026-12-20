import { afterEach, expect, it, vi } from "vite-plus/test";
import { resumeBuild, markResumeBuild } from "@reactive-resume/api/features/runs/resume-build";
import { startRunWorker } from "./run-worker";

const runReportWorker = vi.hoisted(() => vi.fn(async (_stop: AbortSignal) => {}));
vi.mock("@reactive-resume/api/features/dorel/reports", () => ({ runReportWorker }));
const runWorker = vi.hoisted(() => vi.fn<(stop: AbortSignal) => Promise<void>>());
vi.mock("@reactive-resume/api/features/runs/worker", () => ({ runWorker }));

afterEach(() => {
	markResumeBuild(null);
	runWorker.mockReset();
	runReportWorker.mockClear();
	vi.restoreAllMocks();
});

it("starts the loop at once and drains it on stop, after aborting its signal", async () => {
	const done = Promise.withResolvers<void>();
	let signal: AbortSignal | undefined;
	runWorker.mockImplementation((stop) => {
		signal = stop;
		return done.promise;
	});
	const worker = startRunWorker();
	expect(runWorker).toHaveBeenCalledOnce();
	expect(runReportWorker).toHaveBeenCalledWith(signal);
	expect(resumeBuild()?.name).toBe("resume-package");
	expect(signal?.aborted).toBe(false);

	const stopped = vi.fn();
	const drain = worker.stop().then(stopped);
	await Promise.resolve();
	expect(signal?.aborted).toBe(true);
	expect(stopped).not.toHaveBeenCalled();
	done.resolve();
	await drain;
	expect(stopped).toHaveBeenCalledOnce();
});

it("logs no run details when the loop itself fails", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	runWorker.mockRejectedValue(new Error("private step payload"));
	await startRunWorker().stop();
	expect(log).toHaveBeenCalledOnce();
	expect(JSON.stringify(log.mock.calls)).not.toContain("private step payload");
});
