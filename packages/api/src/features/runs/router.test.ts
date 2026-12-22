import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { call, createRouterClient } from "@orpc/server";
import { rateLimitConfig } from "@reactive-resume/utils/rate-limit";

// Only the service reads or changes a run, so a call that never reaches it leaves the run as it was.
const service = vi.hoisted(() => ({
	getRun: vi.fn(),
	forApplication: vi.fn(),
	resumeRun: vi.fn(),
	retryRun: vi.fn(),
	cancelRun: vi.fn(),
}));
const settings = vi.hoisted(() => ({ limitsOff: false }));
vi.mock("./service", () => ({ runsService: service }));
vi.mock("./resume-build", () => ({ runnableProcedures: () => ({}) }));
vi.mock("@reactive-resume/auth/config", () => ({ auth: { api: {} }, verifyOAuthToken: vi.fn() }));
vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
vi.mock("@reactive-resume/env/server", async (original) => {
	const { env } = await original<typeof import("@reactive-resume/env/server")>();
	return {
		env: {
			...env,
			REDIS_URL: undefined,
			get FLAG_DISABLE_API_RATE_LIMIT() {
				return settings.limitsOff;
			},
		},
	};
});

const now = new Date();
const listed = {
	id: "run",
	applicationId: "job",
	procedure: "stub-build",
	status: "failed",
	pauseReason: null,
	error: null,
	attempts: 1,
	createdAt: now,
	updatedAt: now,
};
const run = {
	...listed,
	display: {
		subject: null,
		startedAt: null,
		finishedAt: null,
		durationMs: null,
		stoppedAt: null,
		kept: [],
		failure: null,
		failureCode: null,
		failureValues: null,
		pause: null,
		switch: null,
		delivered: { resumeId: null, targetingNote: false },
	},
	steps: [],
};
const limit = rateLimitConfig.orpc.aiRequest.maxRequests;

const signedIn = (id: string) => ({
	locale: "en-US" as const,
	reqHeaders: new Headers(),
	authentication: {
		user: { id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
		method: "apiKey" as const,
		permissions: ["read" as const, "write" as const, "delete" as const],
	},
});

/** A production server's runs API, with fresh counters. */
async function startServer() {
	const { runsRouter } = await import("./router");
	return (id: string) => createRouterClient(runsRouter, { context: signedIn(id) });
}

beforeEach(async () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("AUTH_SECRET", "x".repeat(32)); // production refuses a shorter one
	vi.resetModules();
	vi.clearAllMocks();
	settings.limitsOff = false;
	service.getRun.mockResolvedValue(run);
	service.forApplication.mockResolvedValue([listed]);
	// Loading the whole router again can pass a test's five seconds on a busy machine, so it has its own time here.
	await import("./router");
}, 60_000);
afterEach(() => vi.unstubAllEnvs());

it.each([
	["resume", service.resumeRun],
	["retry", service.retryRun],
] as const)("refuses the 21st %s in a minute before it reaches the run", async (action, serviceCall) => {
	expect(limit).toBe(20);
	const as = await startServer();
	for (let i = 0; i < limit; i++) await as("alice")[action]({ id: "run" });
	await expect(as("alice")[action]({ id: "run" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", status: 429 });
	expect(serviceCall).toHaveBeenCalledTimes(limit);

	// The budget is the account's own.
	await as("bob")[action]({ id: "run" });
	expect(serviceCall).toHaveBeenCalledTimes(limit + 1);
});

it("counts resumes, retries and the account's other AI requests together", async () => {
	const as = await startServer();
	const { aiRequestRateLimit } = await import("../../middleware/rate-limit");
	const { protectedProcedure } = await import("../../context");
	const otherAi = protectedProcedure.use(aiRequestRateLimit).handler(() => "answer");
	const context = signedIn("alice");
	for (let i = 0; i < limit - 2; i++) await call(otherAi, undefined, { context });
	await as("alice").resume({ id: "run" });
	await as("alice").retry({ id: "run" });

	const refusal = { code: "TOO_MANY_REQUESTS", status: 429 };
	await expect(as("alice").resume({ id: "run" })).rejects.toMatchObject(refusal);
	await expect(as("alice").retry({ id: "run" })).rejects.toMatchObject(refusal);
	await expect(call(otherAi, undefined, { context })).rejects.toMatchObject(refusal);
	expect(service.resumeRun).toHaveBeenCalledTimes(1);
	expect(service.retryRun).toHaveBeenCalledTimes(1);
});

it("never limits canceling or reading runs, even once the AI budget is spent", async () => {
	const as = await startServer();
	for (let i = 0; i < limit; i++) await as("alice").retry({ id: "run" });
	await expect(as("alice").retry({ id: "run" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
	for (let i = 0; i <= limit; i++) {
		await as("alice").cancel({ id: "run" });
		await as("alice").get({ id: "run" });
		await as("alice").forApplication({ applicationId: "job" });
	}
	expect(service.cancelRun).toHaveBeenCalledTimes(limit + 1);
	expect(service.getRun).toHaveBeenCalledTimes(limit + 1);
	expect(service.forApplication).toHaveBeenCalledTimes(limit + 1);
});

it("lifts the limit with FLAG_DISABLE_API_RATE_LIMIT", async () => {
	// The flag is read as the router loads.
	settings.limitsOff = true;
	vi.resetModules();
	const as = await startServer();
	for (let i = 0; i <= limit; i++) await as("alice").resume({ id: "run" });
	expect(service.resumeRun).toHaveBeenCalledTimes(limit + 1);
}, 60_000);
