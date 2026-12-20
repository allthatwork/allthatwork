import { runReportWorker } from "@reactive-resume/api/features/dorel/reports";
import { enableResumeBuild } from "@reactive-resume/api/features/runs/resume-build";
import { runWorker } from "@reactive-resume/api/features/runs/worker";

/**
 * The step runner's worker, in its own loop beside the career scheduler's tick: a step can take many minutes, and the
 * tick must not wait for it. PostgreSQL leases coordinate runs across server instances.
 */
export function startRunWorker() {
	enableResumeBuild();
	const stop = new AbortController();
	const reports = runReportWorker(stop.signal);
	const loop = runWorker(stop.signal).catch(() => {
		console.error("[runs] The run worker stopped.");
	});

	return {
		/** Ends the loop after the current claim; a working step sees the abort and starts again on the next claim. */
		stop: async () => {
			stop.abort();
			await Promise.all([loop, reports]);
		},
	};
}
