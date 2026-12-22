import { describe, expect, it } from "vite-plus/test";
import { clearRealEnvironment, isIntegrationSuite } from "../test-env";
import { read } from "./source";

describe("tests don't read the shell's real environment", () => {
	it("drops database URLs and secrets but keeps what integration suites opt in with", () => {
		const env: Record<string, string | undefined> = {
			DATABASE_URL: "postgresql://real",
			ENCRYPTION_SECRET: "a-real-secret-of-at-least-32-characters",
			AI_API_KEY: "key",
			REDIS_URL: "redis://real",
			INTEGRATIONS_TEST_DATABASE_URL: "postgresql://test-database",
			REQUIRE_DB_TESTS: "1",
			FLAG_DISABLE_SIGNUPS: "true",
			PATH: "/usr/bin",
		};
		expect(clearRealEnvironment(env).sort()).toEqual(["AI_API_KEY", "DATABASE_URL", "ENCRYPTION_SECRET", "REDIS_URL"]);
		expect(env).toEqual({
			INTEGRATIONS_TEST_DATABASE_URL: "postgresql://test-database",
			REQUIRE_DB_TESTS: "1",
			FLAG_DISABLE_SIGNUPS: "true",
			PATH: "/usr/bin",
		});
	});

	it("leaves integration suites their environment", () => {
		expect(isIntegrationSuite("packages/api/src/features/career/jobs.integration.test.ts")).toBe(true);
		expect(isIntegrationSuite("packages/api/src/features/applications/ai.test.ts")).toBe(false);
	});

	it("runs before the shared setup in every package", () => {
		expect(read("vitest.shared.mts")).toContain("setupFiles: [testEnvFile, setupFile],");
		expect(process.env.ENCRYPTION_SECRET).toBeUndefined();
	});

	it("runs every package on UTC unless the shell picks a timezone", () => {
		expect(read("vitest.shared.mts")).toContain('process.env.TZ ??= "UTC";');
		expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(process.env.TZ);
	});
});
