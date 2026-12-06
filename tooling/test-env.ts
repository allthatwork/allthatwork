import { expect } from "vite-plus/test";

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

const integrationSuiteVariables = /_TEST_DATABASE_URL$/;
export const isIntegrationSuite = (path: string) => /\.integration\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);

export function clearRealEnvironment(env: Record<string, string | undefined>): string[] {
	const removed = Object.keys(env).filter(
		(name) => !integrationSuiteVariables.test(name) && realEnvironment.some((pattern) => pattern.test(name)),
	);
	for (const name of removed) delete env[name];
	return removed;
}

if (!isIntegrationSuite(expect.getState().testPath ?? "")) clearRealEnvironment(process.env);
