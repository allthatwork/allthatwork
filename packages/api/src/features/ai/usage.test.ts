import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { generateText, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { AGENT_REPLY_ERRORS } from "@reactive-resume/ai/tools/agent-tool-contracts";
import { serverProviderId } from "../ai-providers/identity";

type Row = { id: string; costMicros?: number | null; inputTokens?: number | null; outputTokens?: number | null };

const env = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("@reactive-resume/utils/url-security.node", async (original) => ({
	...(await original<typeof import("@reactive-resume/utils/url-security.node")>()),
	fetchPatiently: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));
vi.mock("@reactive-resume/env/server", () => ({ env }));
const store = vi.hoisted(() => ({ rows: [] as Row[], failSaves: false }));
/** `ai_request` in memory: enough of the query builder for the transport's sum and insert, and the save that follows. */
vi.mock("@reactive-resume/db/client", async () => {
	const { PgDialect } = await import("drizzle-orm/pg-core");
	const spent = () => store.rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0);
	const db = {
		select: () => ({ from: () => ({ where: async () => [{ micros: spent(), timezone: "UTC" }] }) }),
		insert: () => ({ values: async (row: Row) => void store.rows.push({ ...row }) }),
		update: () => ({
			set: (values: Partial<Row>) => ({
				where: async (condition: SQL) => {
					if (store.failSaves) throw new Error("update ai_request … params: alice, private-value");
					const [id] = new PgDialect().sqlToQuery(condition).params;
					Object.assign(store.rows.find((row) => row.id === id) ?? {}, values);
				},
			}),
		}),
		transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
	};
	return { db };
});
vi.mock("../ai-providers/identity", async (original) => ({
	...(await original<typeof import("../ai-providers/identity")>()),
	assertProviderAvailable: async () => undefined,
}));
vi.mock("../documents/ownership", () => ({ lockUser: async () => undefined }));

const { getAgentModel, getModel } = await import("./service");
const { createAiUsage } = await import("./usage");
const { generateJson, generatePlainText } = await import("./application-generation");
const { replyErrorMessage } = await import("../agent/reply-errors");

/** $1 a million in and $5 out: the reserve of 20,000 and 4,000 tokens is 40,000 millionths. */
const RESERVE = 40_000;
const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
const REAL = 200;

type Reply = (body: { stream?: boolean; stream_options?: unknown }, signal?: AbortSignal | null) => Response | Error;
const sent = vi.fn<Reply>();
const chat = (message: unknown, reported?: unknown, finish = "stop") =>
	Response.json({
		id: "reply",
		created: 1,
		model: "made-up",
		choices: [{ index: 0, message: { role: "assistant", ...(message as object) }, finish_reason: finish }],
		...(reported ? { usage: reported } : {}),
	});
const chunk = (delta: unknown, rest: object = {}) =>
	`data: ${JSON.stringify({ id: "reply", created: 1, model: "made-up", choices: [{ index: 0, delta, finish_reason: null }], ...rest })}\n\n`;
const ending = (reported?: unknown) =>
	`data: ${JSON.stringify({ id: "reply", created: 1, model: "made-up", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(reported ? { usage: reported } : {}) })}\n\ndata: [DONE]\n\n`;
const events = (body: BodyInit) => new Response(body, { headers: { "content-type": "text/event-stream" } });

const model = (providerId = serverProviderId("alice"), get = getModel) =>
	get({
		provider: "openai-compatible",
		model: "made-up",
		apiKey: "made-up-key",
		baseURL: "https://ai.example.test/v1",
		usage: createAiUsage("alice", "assistant", { id: providerId, label: "Server AI" }),
	});
const ask = (options: Partial<Parameters<typeof generateText>[0]> = {}) =>
	generateText({ model: model(), prompt: "Hello", maxRetries: 0, ...options } as Parameters<typeof generateText>[0]);

beforeEach(() => {
	Object.assign(env, {
		FLAG_ALLOW_UNSAFE_AI_BASE_URL: true,
		AI_PROVIDER: "openai-compatible",
		AI_MODEL: "made-up",
		AI_MONTHLY_BUDGET_USD: 1,
		AI_INPUT_USD_PER_MILLION: 1,
		AI_OUTPUT_USD_PER_MILLION: 5,
	});
	store.rows = [];
	store.failSaves = false;
	sent.mockReset().mockImplementation(() => chat({ content: "Hi" }, usage));
	vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
		const reply = sent(JSON.parse(String(init.body)), init.signal);
		if (reply instanceof Error) throw reply;
		return reply;
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("what a request on the server's connection counts for", () => {
	it("is the reserve while it is on its way, then the tokens it reported", async () => {
		sent.mockImplementation(() => {
			expect(store.rows).toMatchObject([{ costMicros: RESERVE }]);
			return chat({ content: "Hi" }, usage);
		});
		await ask();
		expect(store.rows).toMatchObject([{ inputTokens: 100, outputTokens: 20, costMicros: REAL }]);
	});

	it.each([getModel, getAgentModel])("is what a streamed reply reported at its end (%o)", async (get) => {
		sent.mockImplementation((body) => {
			expect(body.stream_options).toEqual({ include_usage: true });
			return events(chunk({ content: "Hi" }) + ending(usage));
		});
		const reply = streamText({ model: model(undefined, get), prompt: "Hello", maxRetries: 0 });
		expect(await reply.text).toBe("Hi");
		expect(store.rows).toMatchObject([{ inputTokens: 100, outputTokens: 20, costMicros: REAL }]);
	});

	it("is nothing for a try the provider refused, and the real cost for the retry", async () => {
		sent.mockImplementationOnce(() => new Response("{}", { status: 503, headers: { "retry-after-ms": "1" } }));
		await ask({ maxRetries: 1 });
		expect(store.rows).toMatchObject([{ costMicros: 0 }, { costMicros: REAL }]);
	});

	it.each([
		["no usage", undefined],
		["empty usage", {}],
		["zeros", { prompt_tokens: 0, completion_tokens: 0 }],
	])("stays the reserve for a reply with %s", async (_name, reported) => {
		sent.mockImplementation(() => chat({ content: "Hi" }, reported));
		await ask();
		expect(store.rows[0]?.costMicros).toBe(RESERVE);
		expect(store.rows[0]?.inputTokens).toBeUndefined();
	});

	it("counts the reserve's output when a reply reports only its input", async () => {
		sent.mockImplementation(() => chat({ content: "Hi" }, { prompt_tokens: 100, completion_tokens: null }));
		await ask();
		expect(store.rows).toMatchObject([{ inputTokens: 100, costMicros: 100 + 4_000 * 5 }]);
	});

	it("stays the reserve for a connection that drops", async () => {
		sent.mockImplementation(() => new TypeError("fetch failed"));
		await expect(ask()).rejects.toThrow();
		expect(store.rows).toMatchObject([{ costMicros: RESERVE }]);
	});

	it("stays the reserve for a stream that is canceled", async () => {
		const stop = new AbortController();
		sent.mockImplementation((_body, signal) =>
			events(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(chunk({ content: "Hi" })));
						signal?.addEventListener("abort", () => controller.error(signal.reason));
					},
				}),
			),
		);
		const reply = streamText({ model: model(), prompt: "Hello", abortSignal: stop.signal, onError: () => {} });
		for await (const _text of reply.textStream) stop.abort();
		expect(store.rows).toMatchObject([{ costMicros: RESERVE }]);
	});

	it("doesn't fail the reply when it can't be saved, and logs nothing about the account", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		store.failSaves = true;
		expect((await ask()).text).toBe("Hi");
		expect(store.rows).toMatchObject([{ costMicros: RESERVE }]);
		expect(log).toHaveBeenCalledOnce();
		expect(JSON.stringify(log.mock.calls)).not.toMatch(/alice|private-value/);
	});
});

describe("once the budget is used up", () => {
	const refusal = {
		code: "AI_BUDGET_REACHED",
		status: 429,
		data: { resetAt: expect.stringMatching(/-01T00:00:00\.000Z$/) },
		message: expect.stringMatching(/^You've used this month's AI budget on this server\. It starts again on \w+ 1\.$/),
	};
	beforeEach(() => {
		store.rows = [{ id: "earlier", costMicros: 1_000_000 }];
	});

	it("sends nothing, writes no row and isn't retried", async () => {
		await expect(ask({ maxRetries: 3 })).rejects.toMatchObject(refusal);
		expect(sent).not.toHaveBeenCalled();
		expect(store.rows).toHaveLength(1);
	});

	it("tells a streamed reply the same", async () => {
		const errors: unknown[] = [];
		const reply = streamText({ model: model(), prompt: "Hello", onError: ({ error }) => void errors.push(error) });
		await reply.consumeStream();
		expect(errors).toMatchObject([refusal]);
		expect(sent).not.toHaveBeenCalled();
	});

	describe("between a try that failed and the next", () => {
		beforeEach(() => {
			store.rows = [];
			sent.mockImplementation(() => {
				store.rows.push({ id: "meanwhile", costMicros: 1_000_000 });
				return new Response("{}", { status: 503, headers: { "retry-after-ms": "1" } });
			});
		});

		it.each([
			["a structured answer", () => generateJson(model(), { prompt: "Hello" }, z.object({}), { maxRetries: 2 })],
			["a plain text", () => generatePlainText(model(), { prompt: "Hello" }, { maxRetries: 2 })],
			// The last try allowed, which the SDK reports as its retries running out.
			["the last try", () => generatePlainText(model(), { prompt: "Hello" }, { maxRetries: 1 })],
		])("says so for %s, and sends nothing more", async (_name, call) => {
			await expect(call()).rejects.toMatchObject(refusal);
			expect(sent).toHaveBeenCalledOnce();
		});

		it("says so in a conversation", async () => {
			const errors: unknown[] = [];
			const reply = streamText({ model: model(), prompt: "Hello", onError: ({ error }) => void errors.push(error) });
			await reply.consumeStream();
			expect(errors.map(replyErrorMessage)).toEqual([AGENT_REPLY_ERRORS.serverBudget]);
			expect(sent).toHaveBeenCalledOnce();
		});
	});

	it("lets the last millionth be spent, then stops the next tool step", async () => {
		store.rows = [{ id: "earlier", costMicros: 999_999 }];
		sent.mockImplementation(() =>
			chat(
				{ tool_calls: [{ id: "call", type: "function", function: { name: "read", arguments: "{}" } }] },
				usage,
				"tool_calls",
			),
		);
		await expect(
			ask({
				stopWhen: stepCountIs(5),
				tools: { read: tool({ inputSchema: z.object({}), execute: async () => "Read" }) },
			} as never),
		).rejects.toMatchObject(refusal);
		expect(sent).toHaveBeenCalledOnce();
	});

	it("never refuses a personal connection, which has tokens and no cost", async () => {
		await ask({ model: model("her-own-connection") });
		expect(store.rows[1]).toMatchObject({ inputTokens: 100, outputTokens: 20 });
		expect(store.rows[1]?.costMicros).toBeUndefined();
	});
});

it("without a budget only records tokens, and asks the provider for nothing new", async () => {
	env.AI_MONTHLY_BUDGET_USD = undefined;
	store.rows = [{ id: "earlier", costMicros: 9_000_000 }];
	sent.mockImplementation((body) => {
		expect(body.stream_options).toBeUndefined();
		return events(chunk({ content: "Hi" }) + ending(usage));
	});
	expect(await streamText({ model: model(), prompt: "Hello" }).text).toBe("Hi");
	expect(store.rows[1]).toMatchObject({ inputTokens: 100, outputTokens: 20 });
	expect(store.rows[1]?.costMicros).toBeUndefined();
});
