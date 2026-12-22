import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { runStartupChecks } from "./checks";

const settings = vi.hoisted(() => ({
	DATABASE_URL: "postgresql://unused",
	STORAGE_BACKEND: "s3",
	FLAG_DISABLE_API_RATE_LIMIT: false,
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
