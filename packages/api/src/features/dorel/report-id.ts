// One event per transition and attempt, even when a build pauses for the same input again.
export function buildReportId(run: { id: string; attempts: number }, transition: string) {
	return `build:${run.id}:${run.attempts}:${transition}`;
}
