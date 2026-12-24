/**
 * End-to-end coverage for the provider connection test.
 *
 * Everything from the oRPC procedure down is the real thing: the router (including its auth
 * middleware and error mapping), the service, `testConnection`, the failure classifier, and the
 * AES-GCM credential encryption. Only the database and the outbound HTTP call are substituted —
 * the database with an in-memory row store, the provider with a stubbed `fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createRouterClient } from "@orpc/server";

const { dbMock, dbState } = vi.hoisted(() => {
	const state = { rows: [] as Record<string, unknown>[], requests: [] as Record<string, unknown>[] };

	const select = () => {
		let rows = state.rows;
		const chain = {
			from: (table: { id?: unknown }) => {
				rows = table.id === "user.id" ? [{ id: "user-1", email: "kaushik@example.test" }] : state.rows;
				return chain;
			},
			where: () => chain,
			for: async () => rows,
			orderBy: async () => rows,
			limit: async () => rows,
		};
		return chain;
	};

	const db = {
		select,
		transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
		execute: async () => undefined,
		insert: () => ({ values: async (values: Record<string, unknown>) => void state.requests.push(values) }),
		update: (table: { id?: unknown }) => ({
			set: (values: Record<string, unknown>) => ({
				where: () => {
					if (table.id !== "ai_provider.id") return Object.assign(Promise.resolve([]), { returning: async () => [] });
					const applied = state.rows.map((row) => Object.assign(row, values));
					return Object.assign(Promise.resolve(applied), { returning: async () => applied });
				},
			}),
		}),
	};

	return { dbMock: db, dbState: state };
});

vi.mock("@reactive-resume/db/client", () => ({ db: dbMock }));
vi.mock("@reactive-resume/db/schema", () => ({
	aiProvider: {
		id: "ai_provider.id",
		userId: "ai_provider.user_id",
		fastModel: "ai_provider.fast_model",
		capableModel: "ai_provider.capable_model",
		baseUrl: "ai_provider.base_url",
	},
	user: { id: "user.id" },
	aiRequest: {},
	careerSchedule: {
		id: "career_schedule.id",
		userId: "career_schedule.user_id",
		aiProviderId: "career_schedule.ai_provider_id",
	},
	careerJob: { id: "career_job.id" },
}));
vi.mock("drizzle-orm", () => ({
	and: (...conditions: unknown[]) => ({ conditions }),
	asc: (value: unknown) => ({ value }),
	desc: (value: unknown) => ({ value }),
	eq: (left: unknown, right: unknown) => ({ left, right }),
	isNull: (value: unknown) => ({ value }),
	ne: (left: unknown, right: unknown) => ({ left, right }),
	sql: () => ({}),
}));

// Real AES-GCM credential encryption runs; it only needs a secret.
vi.mock("@reactive-resume/utils/url-security.node", async (original) => ({
	...(await original<typeof import("@reactive-resume/utils/url-security.node")>()),
	fetchPatiently: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));
vi.mock("@reactive-resume/env/server", () => ({
	env: {
		APP_URL: "http://localhost:3000",
		AUTH_SECRET: "synthetic-test-auth-secret",
		ENCRYPTION_SECRET: "e2e-encryption-secret",
		FLAG_ALLOW_UNSAFE_AI_BASE_URL: true,
	},
}));

vi.mock("@reactive-resume/auth/config", () => ({
	auth: {
		api: {
			getSession: async () => ({ user: { id: "user-1", email: "kaushik@example.test" } }),
			verifyApiKey: async () => ({ valid: false, key: null }),
		},
	},
	verifyOAuthToken: async () => null,
}));

const { aiProvidersRouter } = await import("./router");
const { encryptCredential } = await import("../ai/credentials");

const client = createRouterClient(aiProvidersRouter, {
	context: { locale: "en-US" as const, reqHeaders: new Headers() },
});

function seedProvider(overrides: Record<string, unknown> = {}) {
	const credential = encryptCredential("sk-live-demo-key-1234");
	dbState.requests = [];

	dbState.rows = [
		{
			id: "provider-1",
			userId: "user-1",
			label: "My provider",
			provider: "openai",
			model: "gpt-4.1",
			fastModel: null,
			capableModel: null,
			baseUrl: "https://api.openai.test/v1",
			enabled: false,
			isDefault: false,
			testStatus: "untested",
			testError: null,
			lastTestedAt: null,
			lastUsedAt: null,
			createdAt: new Date("2026-08-01T00:00:00Z"),
			updatedAt: new Date("2026-08-01T00:00:00Z"),
			...credential,
			...overrides,
		},
	];
}

function stubProvider(status: number, body: unknown) {
	vi.stubGlobal(
		"fetch",
		vi.fn(
			() =>
				new Response(typeof body === "string" ? body : JSON.stringify(body), {
					status,
					headers: { "Content-Type": "application/json" },
				}),
		),
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("POST /ai-providers/{id}/test — end to end", () => {
	beforeEach(() => {
		seedProvider();
	});

	it("resolves — not rejects — when the provider rejects the key, and explains why", async () => {
		stubProvider(401, { error: { message: "Incorrect API key provided." } });

		// Before this change the procedure threw BAD_GATEWAY, so this call would reject.
		const response = await client.test({ id: "provider-1" });

		expect(response.testStatus).toBe("failure");
		expect(response.testError).toBe("OpenAI rejected the API key. Check the key and test again.");
		expect(response.enabled).toBe(false);
		expect(dbState.rows[0]?.testError).toBe("OpenAI rejected the API key. Check the key and test again.");
		expect(dbState.requests).toEqual([
			expect.objectContaining({
				userId: "user-1",
				providerId: "provider-1",
				action: "provider-test",
				provider: "openai",
				model: "gpt-4.1",
			}),
		]);
	});

	it("never leaks the decrypted API key into the persisted error", async () => {
		stubProvider(400, { error: { message: "Bad request for key sk-live-demo-key-1234" } });

		const response = await client.test({ id: "provider-1" });

		expect(response.testError).not.toContain("sk-live-demo-key-1234");
		expect(response.testError).toContain("***");
	});

	it("tests every configured task model before the connection becomes ready", async () => {
		seedProvider({ fastModel: "gpt-4.1-mini", capableModel: "gpt-4.1" });
		const testedModels: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model) testedModels.push(body.model);
				return new Response(
					JSON.stringify({
						id: "chatcmpl-test",
						object: "chat.completion",
						created: 0,
						model: body.model,
						choices: [{ index: 0, message: { role: "assistant", content: "1" }, finish_reason: "stop" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}),
		);

		const response = await client.test({ id: "provider-1" });

		expect(testedModels).toEqual(["gpt-4.1", "gpt-4.1-mini"]);
		expect(dbState.requests.map((request) => request.model)).toEqual(testedModels);
		expect(response.testStatus).toBe("success");
		expect(response.enabled).toBe(true);
	});

	it("keeps the connection off when a configured task model is unsupported", async () => {
		seedProvider({ fastModel: "not-a-real-model" });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "not-a-real-model")
					return new Response(JSON.stringify({ error: { message: "The model does not exist." } }), {
						status: 404,
						headers: { "Content-Type": "application/json" },
					});
				return new Response(
					JSON.stringify({
						id: "chatcmpl-test",
						object: "chat.completion",
						created: 0,
						model: body.model,
						choices: [{ index: 0, message: { role: "assistant", content: "1" }, finish_reason: "stop" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}),
		);

		const response = await client.test({ id: "provider-1" });

		expect(response.testStatus).toBe("failure");
		expect(response.enabled).toBe(false);
		expect(response.testError).toContain('"not-a-real-model"');
	});

	it("still rejects with BAD_REQUEST when the base URL is not permitted", async () => {
		// A blocked address must remain a configuration error, not a provider failure.
		seedProvider({ baseUrl: "ftp://api.openai.test/v1" });
		stubProvider(200, {});

		await expect(client.test({ id: "provider-1" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "That provider setup isn't valid. Check the base URL and try again.",
		});
	});
});

describe("a connection's reasoning setting", () => {
	beforeEach(() => {
		seedProvider({ provider: "openai-compatible", model: "local-model", enabled: true, testStatus: "success" });
	});

	it("is saved, needs a fresh test, and goes with the test request", async () => {
		const updated = await client.update({ id: "provider-1", reasoning: "none" });
		expect(updated).toMatchObject({ reasoning: "none", enabled: false, testStatus: "untested" });

		let sent: Record<string, unknown> = {};
		vi.stubGlobal(
			"fetch",
			vi.fn((_input: unknown, init?: { body?: unknown }) => {
				sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						id: "chatcmpl-test",
						object: "chat.completion",
						created: 1,
						model: "local-model",
						choices: [{ index: 0, message: { role: "assistant", content: "1" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			}),
		);
		const tested = await client.test({ id: "provider-1" });
		expect(tested).toMatchObject({ reasoning: "none", testStatus: "success", enabled: true });
		expect(sent).toMatchObject({ reasoning_effort: "none" });
	});

	it("keeps Model default untouched when other fields change", async () => {
		const updated = await client.update({ id: "provider-1", label: "Renamed" });
		expect(updated).toMatchObject({ reasoning: null, enabled: true, testStatus: "success" });
	});

	it("saves a context window set by hand without a fresh test", async () => {
		const updated = await client.update({ id: "provider-1", contextTokens: 131_072 });
		expect(updated).toMatchObject({ contextTokens: 131_072, enabled: true, testStatus: "success" });
		await expect(client.update({ id: "provider-1", contextTokens: null })).resolves.toMatchObject({
			contextTokens: null,
			enabled: true,
		});
		await expect(client.update({ id: "provider-1", contextTokens: 10 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("only allows Ultra where it can be sent as-is", async () => {
		await expect(client.update({ id: "provider-1", reasoning: "ultra" })).resolves.toMatchObject({
			reasoning: "ultra",
		});
		seedProvider({ provider: "openai" });
		await expect(client.update({ id: "provider-1", reasoning: "ultra" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});
});
