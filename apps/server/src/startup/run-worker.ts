import { runReportWorker } from "@reactive-resume/api/features/dorel/reports";
import { enableResumeBuild } from "@reactive-resume/api/features/runs/resume-build";
import { runWorker } from "@reactive-resume/api/features/runs/worker";
import { enableRoleSearch } from "@reactive-resume/api/features/search/procedure";
import { env } from "@reactive-resume/env/server";

/**
 * The step runner's workers, in their own loops beside the career scheduler's tick: a step can take many minutes, and
 * the tick must not wait for it. Each loop works one account's run at a time, so `RUN_WORKERS` accounts build at once.
 * PostgreSQL leases coordinate runs across loops and server instances.
 */
export function startRunWorker() {
	enableResumeBuild();
	enableRoleSearch();
	const stop = new AbortController();
	const reports = runReportWorker(stop.signal);
	const loops = Array.from({ length: env.RUN_WORKERS }, () =>
		runWorker(stop.signal).catch(() => {
			console.error("[runs] The run worker stopped.");
		}),
	);

	return {
		/** Ends every loop after its current claim; a working step sees the abort and starts again on the next claim. */
		stop: async () => {
			stop.abort();
			await Promise.all([...loops, reports]);
		},
	};
}
