import { describe, expect, it } from "vite-plus/test";
import { isTestFile, read, sourceFiles } from "./source";

/** `packages/db` can't import the helper, and the runs suites watch the lock on their own table. */
const exempt = ["packages/db/", "packages/api/src/features/runs/"];

export function ownLockWaits(path: string, source: string): string[] {
	if (!isTestFile(path) || exempt.some((folder) => path.startsWith(folder))) return [];
	return source
		.split("\n")
		.flatMap((line, index) =>
			line.includes("pg_stat_activity")
				? [
						`${path}:${index + 1} reads pg_stat_activity. Use waitForBlocked from test-database.ts, which waits long ` +
							"enough for a busy server, ignores other suites and fails when nothing blocks.",
					]
				: [],
		);
}

describe("tests wait for a blocked query with waitForBlocked", () => {
	it("catches the wait that failed the dev pipeline on 2026-12-20", () => {
		// packages/api/src/features/applications/trash.integration.test.ts at 9af986cda.
		const path = "packages/api/src/features/applications/trash.integration.test.ts";
		const source =
			"await admin.query(\n" +
			"\t\"SELECT count(*) FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'\",\n" +
			"\t[namespace],\n)";
		expect(ownLockWaits(path, source)).toEqual([
			expect.stringContaining(`${path}:2 reads pg_stat_activity. Use waitForBlocked from test-database.ts`),
		]);
		expect(ownLockWaits(path, "await waitForBlocked(admin, namespace, { count: 2 });")).toEqual([]);
		expect(ownLockWaits("packages/api/src/test-database.ts", source)).toEqual([]);
		expect(ownLockWaits("packages/api/src/features/runs/service.integration.test.ts", source)).toEqual([]);
	});

	it("holds in the apps and the packages", () => {
		const files = sourceFiles(["apps", "packages"], [".ts", ".tsx"]);
		const problems = files.flatMap((path) => ownLockWaits(path, read(path)));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
