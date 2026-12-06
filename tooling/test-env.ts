// All That Work: the first Vitest setup file (wired in vitest.shared.mts). A unit test must not reach a real database
// or service because the shell that ran it had a URL or secret exported: a unit test that passed in the pipeline failed
// on a Mac with ENCRYPTION_SECRET set, because the code under test then read saved credentials from the database.
import { expect } from "vite-plus/test";

/** Connections and secrets the shell may carry. vitest.setup.ts then seeds harmless DATABASE_URL and AUTH_SECRET. */
const realEnvironment = [
	/^DATABASE_/,
	/^POSTGRES_/,
	/^REDIS_URL$/,
	/^KV_/,
	/SECRET/,
	/PASSWORD/,
	/_PASS$/,
	/TOKEN/,
	/API_KEY/,
	/^SMTP_/,
	/^S3_/,
	/^BLOB_/,
	/^AI_/,
	/^WEB_ACCESS_/,
	/^WEB_SEARCH_SEARXNG_URL$/,
	/^FIRECRAWL_/,
	/^OAUTH_/,
	/_CLIENT_ID$/,
];

/**
 * Suites that opt in to the test database read their own variables (INTEGRATIONS_TEST_DATABASE_URL and the like), so
 * those stay. A suite named `*.integration.test.ts` keeps the whole environment: the pipeline and `pnpm test:db` give
 * it DATABASE_URL and upstream's CI secrets for the test database.
 */
const integrationSuiteVariables = /_TEST_DATABASE_URL$/;
export const isIntegrationSuite = (path: string) => /\.integration\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);

/** Deletes the real connections and secrets from `env` and returns their names. */
export function clearRealEnvironment(env: Record<string, string | undefined>): string[] {
	const removed = Object.keys(env).filter(
		(name) => !integrationSuiteVariables.test(name) && realEnvironment.some((pattern) => pattern.test(name)),
	);
	for (const name of removed) delete env[name];
	return removed;
}

if (!isIntegrationSuite(expect.getState().testPath ?? "")) clearRealEnvironment(process.env);
