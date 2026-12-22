import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { runStartupChecks } from "./checks";

const settings = vi.hoisted(() => ({
	DATABASE_URL: "postgresql://unused",
	STORAGE_BACKEND: "s3",
	FLAG_DISABLE_API_RATE_LIMIT: false,
	FLAG_ALLOW_UNSAFE_AI_BASE_URL: false,
	FLAG_ALLOW_UNSAFE_OAUTH_REDIRECT_URI: false,
}));

vi.mock("@reactive-resume/env/server", () => ({ env: settings }));
vi.mock("@reactive-resume/db/migrate", () => ({ migrateDatabase: vi.fn() }));
vi.mock("./schema-check", () => ({ verifyMigratedSchema: vi.fn() }));
vi.mock("@reactive-resume/api/features/agent/runs", () => ({ reapStaleAgentRunsAtBoot: vi.fn() }));

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "info").mockImplementation(() => {});

beforeEach(() => warn.mockClear());
afterEach(() => vi.unstubAllEnvs());

const limitsOff =
	"FLAG_DISABLE_API_RATE_LIMIT is on: sign-in, API and AI limits are off. Turn it off on a public server.";

it.each([
	["production", true, [[limitsOff]]],
	["production", false, []],
	["development", true, []],
])("in %s with FLAG_DISABLE_API_RATE_LIMIT=%s, warns %j", async (nodeEnv, flag, warnings) => {
	vi.stubEnv("NODE_ENV", nodeEnv);
	settings.FLAG_DISABLE_API_RATE_LIMIT = flag;
	await runStartupChecks();
	expect(warn.mock.calls).toEqual(warnings);
});

const unsafeAi =
	"FLAG_ALLOW_UNSAFE_AI_BASE_URL is on: users can make this server call private addresses. Turn it off on a public server.";
const unsafeOAuth =
	"FLAG_ALLOW_UNSAFE_OAUTH_REDIRECT_URI is on: sign-in codes can be sent to unsafe addresses. Turn it off on a public server.";

it.each([
	["production", true, false, [[unsafeAi]]],
	["production", false, true, [[unsafeOAuth]]],
	["production", true, true, [[unsafeAi], [unsafeOAuth]]],
	["production", false, false, []],
	["development", true, true, []],
])("in %s with the unsafe AI flag %s and the unsafe OAuth flag %s, warns %j", async (nodeEnv, ai, oauth, warnings) => {
	vi.stubEnv("NODE_ENV", nodeEnv);
	settings.FLAG_DISABLE_API_RATE_LIMIT = false;
	settings.FLAG_ALLOW_UNSAFE_AI_BASE_URL = ai;
	settings.FLAG_ALLOW_UNSAFE_OAUTH_REDIRECT_URI = oauth;
	await runStartupChecks();
	expect(warn.mock.calls).toEqual(warnings);
});
