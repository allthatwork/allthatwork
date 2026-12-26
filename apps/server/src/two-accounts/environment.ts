import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { vi } from "vite-plus/test";

// Each test file loads this in `vi.hoisted`, before the app's modules read any of it: a schema of the suite's own, files
// in a temporary folder, and no address, key or service of a real server.
const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
const schema = `atw_two_accounts_${process.pid}_${Date.now()}`;
const url = new URL(databaseUrl || "postgresql://nobody@127.0.0.1:1/none");
url.searchParams.set("options", `-c search_path=${schema}`);
const files = mkdtempSync(`${tmpdir()}/two-accounts-`);
const SETTINGS =
	/^(?:FLAG|APPLE|GOOGLE|GITHUB|LINKEDIN|OAUTH|SMTP|S3|BLOB|AI|WEB|MCP|MOBILE|REDIS|DATABASE|FIRECRAWL|OLACV)_|^(?:BETTER_AUTH_API_KEY|CRON_SECRET|RUN_WORKERS)$/;
for (const name of Object.keys(process.env))
	if (SETTINGS.test(name) && !name.endsWith("_TEST_DATABASE_URL")) delete process.env[name];
Object.assign(process.env, {
	DATABASE_URL: url.href,
	APP_URL: "http://localhost:3000",
	AUTH_SECRET: "two-accounts-test-auth-secret-32-characters",
	ENCRYPTION_SECRET: "two-accounts-test-encryption-32-characters",
	FLAG_ALLOW_UNSAFE_AI_BASE_URL: "true",
	FLAG_DISABLE_API_RATE_LIMIT: "true",
	FLAG_ENABLE_GUEST_LOGIN: "true",
	WEB_SEARCH_BUILTIN: "false",
	CUSTOM_DOMAIN_TARGET: "domains.example.test",
	CUSTOM_DOMAIN_PROVIDER_SECRET: "two-accounts-test-domains-32-characters",
	STORAGE_BACKEND: "local",
	LOCAL_STORAGE_PATH: files,
});
export const setup = { databaseUrl, databaseHost: url.hostname, schema, files };

// No name is looked up and nothing outside this machine is reached.
vi.mock("node:dns/promises", async (original) => {
	const actual = await original<typeof import("node:dns/promises")>();
	const refuse = (name: string) =>
		Promise.reject(Object.assign(new Error(`${name} isn't looked up in this test`), { code: "ENOTFOUND" }));
	const names = { lookup: refuse, resolve4: refuse, resolve6: refuse, resolveCname: refuse, resolveTxt: refuse };
	return { ...actual, ...names, default: { ...actual, ...names } };
});

// A PDF's text is compressed and its fonts are downloaded. This one holds the resume as plain text instead, so Alice's
// marker is found in it.
vi.mock("@reactive-resume/pdf/server", async (original) => ({
	...(await original<typeof import("@reactive-resume/pdf/server")>()),
	createResumePdfFile: ({ filename, data }: { filename: string; data: unknown }) =>
		Promise.resolve(new File([`%PDF-1.4\n${JSON.stringify(data)}`], filename, { type: "application/pdf" })),
}));
