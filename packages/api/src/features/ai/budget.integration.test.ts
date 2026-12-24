import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createRouterClient } from "@orpc/server";
import { generateText, streamText } from "ai";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
import { db, withDatabasePool } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { truncateCascade } from "../../test-database";
import { serverProviderId } from "../ai-providers/identity";
import { aiProvidersService } from "../ai-providers/service";
import { authRouter } from "../auth/router";
import { careerVoiceRouter } from "../career/voice";
import { nativeSearch } from "../web-access/native-search";
import { getModel } from "./service";
import { createAiUsage } from "./usage";

const settings = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("@reactive-resume/utils/url-security.node", async (original) => ({
	...(await original<typeof import("@reactive-resume/utils/url-security.node")>()),
	fetchPatiently: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return { env: new Proxy(actual.env, { get: (env, name) => ({ ...env, ...settings })[name as string] }) };
});

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
/** $1 a million in and $5 out: a reserve is 40,000 millionths of a dollar, and the stand-in's replies are 200. */
const RESERVE = 40_000;
const REAL = 200;

describe.skipIf(!databaseUrl)("the monthly budget on the server's connection", () => {
	const namespace = `ai_budget_${randomUUID().replaceAll("-", "")}`;
	const admin = new Pool({ connectionString: databaseUrl });
	let pool: Pool;
	let received: string[] = [];
	/** Requests wait here until it resolves, so many are on their way at once. */
	let gate: Promise<void> | null = null;
	let fail: number[] = [];
	let arrived = () => {};
	const server = createServer((req, res) => {
		req.resume().on("end", async () => {
			received.push(req.url ?? "");
			arrived();
			await gate;
			const failure = fail.shift();
			res.writeHead(failure ?? 200, { "content-type": "application/json", "retry-after-ms": "1" });
			if (failure) return res.end("{}");
			const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
			res.end(
				JSON.stringify(
					req.url?.endsWith("/audio/transcriptions")
						? { text: "I led a made-up migration." }
						: {
								id: "reply",
								created: 1,
								model: "made-up",
								choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }],
								usage,
							},
				),
			);
		});
	});
	const run = (operation: () => Promise<void>) => withDatabasePool(pool, operation);
	const modelOf = (userId: string, providerId = serverProviderId(userId)) =>
		getModel({
			provider: "openai-compatible",
			model: "made-up",
			apiKey: "made-up-key",
			baseURL: String(settings["AI_BASE_URL"]),
			usage: createAiUsage(userId, "assistant", { id: providerId, label: "Server AI" }),
		});
	const ask = (userId = "alice", options: { providerId?: string; maxRetries?: number } = {}) =>
		generateText({ model: modelOf(userId, options.providerId), prompt: "Hello", maxRetries: options.maxRetries ?? 0 });
	const signedIn = async () => {
		const [user] = await db.select().from(tables.user).where(eq(tables.user.id, "alice"));
		if (!user) throw new Error("No user");
		const permissions: ("read" | "write" | "delete")[] = ["read", "write", "delete"];
		return {
			locale: "en-US" as const,
			reqHeaders: new Headers(),
			authentication: { user, method: "apiKey" as const, permissions },
		};
	};
	/** A request sent earlier, already counted. */
	const spent = (costMicros: number, createdAt = new Date(), userId = "alice") =>
		db.insert(tables.aiRequest).values({
			userId,
			operationId: randomUUID(),
			action: "assistant",
			providerId: serverProviderId(userId),
			label: "Server AI",
			provider: "openai-compatible",
			model: "made-up",
			costMicros,
			createdAt,
		});
	const rows = async (userId = "alice") =>
		(
			await pool.query<{ cost: number | null; input: number | null; created_at: Date }>(
				"select cost_micros::int as cost, input_tokens as input, created_at from ai_request where user_id=$1 order by created_at, id",
				[userId],
			)
		).rows;
	const costs = async (userId = "alice") => (await rows(userId)).map((row) => row.cost);
	const percent = async (userId = "alice") => (await aiProvidersService.list({ userId }))[0]?.budget?.usedPercent;

	beforeAll(async () => {
		await admin.query(`create schema ${namespace}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${namespace} -c statement_timeout=10000`,
		});
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		for (const directory of (await readdir(migrations)).filter((name) => /^\d+_/.test(name)).sort())
			await pool.query(
				(await readFile(new URL(`${directory}/migration.sql`, migrations), "utf8")).replaceAll('"public".', ""),
			);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	}, 30_000);
	beforeEach(async () => {
		Object.assign(settings, {
			FLAG_ALLOW_UNSAFE_AI_BASE_URL: true,
			AI_PROVIDER: "openai-compatible",
			AI_MODEL: "made-up",
			AI_API_KEY: "made-up-key",
			AI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
			AI_MONTHLY_BUDGET_USD: 0.1,
			AI_INPUT_USD_PER_MILLION: 1,
			AI_OUTPUT_USD_PER_MILLION: 5,
		});
		received = [];
		gate = null;
		fail = [];
		await truncateCascade(pool, ["user"]);
		await run(async () => {
			await db.insert(tables.user).values(
				["alice", "bob"].map((id) => ({
					id,
					name: id,
					email: `${id}@example.test`,
					username: `${namespace}-${id}`,
					displayUsername: id,
					timezone: id === "alice" ? "Asia/Tokyo" : "UTC",
				})),
			);
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});
	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await pool?.end();
		await admin.query(`drop schema if exists ${namespace} cascade`);
		await admin.end();
	});

	it("lets no more than the budget allows through when 20 requests go at once near the limit", () =>
		run(async () => {
			// $0.10 with $0.05 used: two reserves of $0.04 start below it, and everything after them is refused.
			await spent(50_000);
			let open = () => {};
			gate = new Promise((resolve) => {
				open = resolve;
			});
			const refused: unknown[] = [];
			const asked = Array.from({ length: 20 }, () => ask().catch((error: unknown) => void refused.push(error)));
			await vi.waitFor(() => expect(refused).toHaveLength(18), { timeout: 10_000 });
			expect(received).toHaveLength(2);
			expect(await costs()).toEqual([50_000, RESERVE, RESERVE]);
			for (const error of refused) expect(error).toMatchObject({ code: "AI_BUDGET_REACHED", status: 429 });
			open();
			await Promise.all(asked);
			// Their real cost is far below the reserve, so there is room again.
			expect(await costs()).toEqual([50_000, REAL, REAL]);
			await ask();
			expect(received).toHaveLength(3);
		}));

	it("keeps each account's use its own", () =>
		run(async () => {
			await spent(100_000);
			await expect(ask("alice")).rejects.toMatchObject({ code: "AI_BUDGET_REACHED" });
			expect((await ask("bob")).text).toBe("Hi");
			expect([await percent("alice"), await percent("bob")]).toEqual([100, 0]);
		}));

	it("starts again on the first of the month in UTC, and says so in the account's timezone", () =>
		run(async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T23:59:59.000Z") });
			await spent(100_000, new Date("2026-12-01T00:00:00.000Z"));
			await expect(ask()).rejects.toMatchObject({
				message: "You've used this month's AI budget on this server. It starts again on January 1.",
				data: { resetAt: "2027-01-01T00:00:00.000Z", timeZone: "Asia/Tokyo" },
			});
			vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
			expect((await ask()).text).toBe("Hi");
			expect((await aiProvidersService.list({ userId: "alice" }))[0]?.budget).toEqual({
				usedPercent: 0,
				resetAt: new Date("2027-02-01T00:00:00.000Z"),
			});
		}));

	it("counts a request in the month it was sent, when its answer comes in the next", () =>
		run(async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T23:59:59.999Z") });
			let open = () => {};
			gate = new Promise((resolve) => {
				open = resolve;
			});
			// Not `vi.waitFor`, which moves the fake clock on while it waits.
			const arrival = new Promise<void>((resolve) => {
				arrived = resolve;
			});
			const reply = ask();
			await arrival;
			vi.setSystemTime(new Date("2027-01-01T00:00:05.000Z"));
			expect(await percent()).toBe(0);
			open();
			await reply;
			expect(await rows()).toMatchObject([{ cost: REAL, created_at: new Date("2026-12-31T23:59:59.999Z") }]);
			// December holds it: seen from there, a full month plus this request is over.
			await spent(100_000 - REAL, new Date("2026-12-15T00:00:00.000Z"));
			vi.setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
			expect(await percent()).toBe(100);
		}));

	it("counts nothing for tries the provider refused, and each try is checked again", () =>
		run(async () => {
			await spent(99_999);
			fail = [503, 503];
			expect((await ask("alice", { maxRetries: 2 })).text).toBe("Hi");
			expect(await costs()).toEqual([99_999, 0, 0, REAL]);
			await expect(ask("alice", { maxRetries: 2 })).rejects.toMatchObject({ code: "AI_BUDGET_REACHED" });
			expect(received).toHaveLength(3);
		}));

	it("keeps the reserve for voice, and refuses it like the rest", () =>
		run(async () => {
			Object.assign(settings, { AI_PROVIDER: "openai", AI_MODEL: "gpt-4o-mini-transcribe" });
			const client = createRouterClient(careerVoiceRouter, {
				context: await signedIn(),
			});
			const answer = () =>
				client.transcribe({
					providerId: serverProviderId("alice"),
					model: "gpt-4o-mini-transcribe",
					applicationId: null,
					audio: new File([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 255])], "answer.wav", { type: "audio/wav" }),
				});
			expect((await answer()).text).toBe("I led a made-up migration.");
			expect(await costs()).toEqual([RESERVE]);
			await spent(60_000);
			await expect(answer()).rejects.toMatchObject({ code: "AI_BUDGET_REACHED" });
			expect(received).toHaveLength(1);
		}));

	it("refuses a web search by the model like the rest", () =>
		run(async () => {
			await spent(100_000);
			const sent = vi.fn();
			vi.stubGlobal("fetch", sent);
			const connection = { id: serverProviderId("alice"), label: "Server AI" };
			await expect(
				nativeSearch({
					provider: "openai",
					model: "made-up",
					apiKey: "made-up-key",
					usage: createAiUsage("alice", "assistant", connection),
					query: "Made-up platform roles",
					signal: new AbortController().signal,
				}),
			).rejects.toMatchObject({ code: "AI_BUDGET_REACHED" });
			expect(sent).not.toHaveBeenCalled();
			expect(await costs()).toEqual([100_000]);
		}));

	it("refuses an action before it prepares anything", () =>
		run(async () => {
			await spent(100_000);
			await expect(
				aiProvidersService.authorize({ userId: "alice", id: serverProviderId("alice") }),
			).rejects.toMatchObject({ code: "AI_BUDGET_REACHED" });
		}));

	it("never refuses a personal connection, and gives it no cost or percentage", () =>
		run(async () => {
			Object.assign(settings, { AI_PROVIDER: undefined, AI_MODEL: undefined, AI_API_KEY: undefined });
			await spent(100_000);
			const { id } = await aiProvidersService.create({
				userId: "alice",
				label: "Her own",
				provider: "openai-compatible",
				model: "made-up",
				baseURL: String(settings["AI_BASE_URL"]),
				apiKey: "her-key",
			});
			await pool.query("update ai_providers set enabled=true,test_status='success' where id=$1", [id]);
			await aiProvidersService.authorize({ userId: "alice", id });
			expect((await ask("alice", { providerId: id })).text).toBe("Hi");
			expect(await rows()).toMatchObject([{ cost: 100_000 }, { cost: null, input: 100 }]);
			expect((await aiProvidersService.list({ userId: "alice" })).map((row) => row.budget)).toEqual([null]);
		}));

	it("without a budget records the tokens and nothing else", () =>
		run(async () => {
			settings["AI_MONTHLY_BUDGET_USD"] = undefined;
			await ask();
			expect(await rows()).toMatchObject([{ cost: null, input: 100 }]);
			expect((await aiProvidersService.list({ userId: "alice" }))[0]?.budget).toBeNull();
		}));

	it("exports the tokens and never the cost, which is the operator's", () =>
		run(async () => {
			await ask();
			const { career } = await createRouterClient(authRouter, {
				context: await signedIn(),
			}).exportData({});
			expect(career.aiRequests).toMatchObject([{ inputTokens: 100, outputTokens: 20 }]);
			expect(JSON.stringify(career.aiRequests)).not.toMatch(/cost/i);
		}));

	it("keeps the reserve when a streamed reply is stopped", () =>
		run(async () => {
			let open = () => {};
			gate = new Promise((resolve) => {
				open = resolve;
			});
			const stop = new AbortController();
			const reply = streamText({ model: modelOf("alice"), prompt: "Hello", abortSignal: stop.signal });
			const done = reply.consumeStream();
			await vi.waitFor(() => expect(received).toHaveLength(1));
			stop.abort();
			await done;
			open();
			expect(await costs()).toEqual([RESERVE]);
		}));
});
