import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import fc from "fast-check";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";

const rules = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
vi.mock("../ai-providers/service", () => ({ aiProvidersService: {} }));
vi.mock("./service", () => ({ getModel: vi.fn() }));
vi.mock("../career/service", () => ({
	careerService: { aiLimits: async () => aiLimitsSchema.parse({}), resumeRules: rules.read },
}));

const { fixWording } = await import("./fix-wording");

type Sent = { texts: { id: string; text: string; max: number }[]; posting: string };
type Reply = (sent: Sent, signal?: AbortSignal) => unknown;
const systems: string[] = [];
const calls: Sent[] = [];

/** The draft's model: `reply` gets what the pass sent, and gives the reply's text or its JSON. */
const modelThat = (reply: Reply) =>
	new MockLanguageModelV4({
		doGenerate: async ({ prompt, abortSignal }) => {
			const [system, user] = prompt;
			systems.push(system?.role === "system" ? system.content : "");
			const part = user?.role === "user" ? user.content[0] : undefined;
			const sent = JSON.parse(part?.type === "text" ? part.text : "null") as Sent;
			calls.push(sent);
			const value = await reply(sent, abortSignal);
			return {
				content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
				finishReason: { unified: "stop", raw: "stop" },
				usage: {
					inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
					outputTokens: { total: 1, text: 1, reasoning: 0 },
				},
				warnings: [],
			};
		},
	});
/** Fixes every text it's sent the same way. */
const rewriting =
	(fix: (text: string) => string): Reply =>
	({ texts }) => ({ texts: texts.map(({ id, text }) => ({ id, text: fix(text), left: "" })) });
const plainer = (text: string) => text.replaceAll("leveraged", "used").replaceAll("spearheaded", "led");
const hang: Reply = (_, signal) =>
	new Promise((_resolve, reject) =>
		signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true }),
	);

const application = { role: "Engineer", company: "Acme", jobDescription: "Run our queues.", requirements: [] };
const fix = (text: string, reply: Reply, values: Partial<Parameters<typeof fixWording>[0]> = {}) =>
	fixWording({
		text,
		application,
		model: modelThat(reply),
		userId: "user-1",
		signal: new AbortController().signal,
		...values,
	});

const stock = "I spearheaded 3 launches and leveraged Kafka to cut costs by 40%.";

beforeEach(() => {
	systems.length = 0;
	calls.length = 0;
	rules.read.mockReset().mockResolvedValue(resumeRulesSchema.parse({}));
});

describe("fixWording", () => {
	it("scores each paragraph by itself, fixes the flagged ones in one call and joins the text as it was", async () => {
		// Enough plain words that two stock words in the whole letter would score under the limit.
		const clean = "I kept the made-up importer running while the team moved to the new office. ".repeat(12).trim();
		const text = `${clean}\n\n${stock}\n \n\n${clean}\r\n\r\nWe leveraged Redis.\n`;
		expect(await fix(text, rewriting(plainer))).toBe(plainer(text));
		expect(calls).toHaveLength(1);
		expect(calls[0]?.texts.map(({ text: sent, max }) => [sent, max])).toEqual([
			[stock, stock.length],
			["We leveraged Redis.", "We leveraged Redis.".length],
		]);
	});

	it("asks no model for a clean text, or a low-scoring one in another language", async () => {
		for (const text of [
			"I ran the queues.\n\nI'd be glad to talk.",
			"Ich habe 3 Jahre lang Warteschlangen betreut und die Kosten um 40 % gesenkt.",
			"",
		])
			expect(await fix(text, hang)).toBe(text);
		expect(calls).toHaveLength(0);
	});

	it("tells the model what differs from resume lines: the language, line breaks and length", async () => {
		await fix(stock, rewriting(plainer));
		for (const rule of [
			"Keep the language each text is written in.",
			"Keep every line break, list marker",
			"no more words",
		])
			expect(systems[0]).toContain(rule);
	});

	it("keeps the posting's words, its role and company, and the user's approved wordings", async () => {
		const own = { ...application, company: "Robust Labs", jobDescription: null, requirements: ["Seamless rollouts"] };
		rules.read.mockResolvedValue(resumeRulesSchema.parse({ approvedWordings: ["leveraged buyouts"] }));
		const text = "Robust Labs needs seamless rollouts, and I modelled leveraged buyouts.";
		expect(await fix(text, hang, { application: own })).toBe(text);
		expect(calls).toHaveLength(0);
	});

	it.each<[string, string, string]>([
		["a number changed", stock, "I led 4 launches and used Kafka to cut costs by 40%."],
		["a name dropped", stock, "I led 3 launches and used queues to cut costs by 40%."],
		["longer text", "I leveraged Go.", "I used Go in a way that made sense to all of us."],
		["more words, though fewer characters", "I spearheaded it.", "I was up on it."],
		["a flattened list", "What I did:\n- leveraged Go\n- ran it", "What I did: - used Go - ran it"],
		["a paragraph split in two", "I leveraged Go. I ran it all.", "I used Go.\n\nI ran it all."],
		[
			"most of the paragraph dropped",
			"I leveraged Go to run the queues and rebuilt the importer for the team.",
			"I used Go",
		],
		[
			"a sentence dropped",
			"I leveraged Go to run all of our queues for the whole team. It ran well.",
			"I used Go to run all of our queues for the whole team.",
		],
		["the list markers dropped", "What I did:\n- leveraged Go\n- ran it", "What I did:\nused Go\nran it"],
		["bold dropped", "I **leveraged** Go for the team.", "I used Go for the team."],
		["nothing", stock, ""],
	])("keeps the draft when the fix has %s", async (_, text, reply) => {
		expect(
			await fix(
				text,
				rewriting(() => reply),
			),
		).toBe(text);
		expect(calls).toHaveLength(1);
	});

	it.each(["- ", "• ", "* ", "1. "])("keeps a list's lines and its %s markers in a fix", async (marker) => {
		const text = `What I did:\n${marker}leveraged Go\n${marker}ran it`;
		expect(await fix(text, rewriting(plainer))).toBe(plainer(text));
	});

	it.each<[string, Reply]>([
		[
			"the call throws",
			() => {
				throw new Error("Provider down");
			},
		],
		[
			"the provider is at its limit",
			() => {
				throw new APICallError({
					message: "Too many requests",
					url: "https://provider.example.test",
					requestBodyValues: {},
					statusCode: 429,
					isRetryable: true,
				});
			},
		],
		["the reply can't be read", () => "Sorry, I can't."],
		["the reply leaves the text out", () => ({ texts: [] })],
	])("keeps the draft after one try when %s", async (_, reply) => {
		expect(await fix(stock, reply)).toBe(stock);
		expect(calls).toHaveLength(1);
	});

	it("keeps the draft when the user's rules can't be read", async () => {
		rules.read.mockRejectedValue(new Error("Database down"));
		expect(await fix(stock, hang)).toBe(stock);
	});

	it("keeps the draft at a time limit, and stops when the user does", async () => {
		const stop = new AbortController();
		const limited = AbortSignal.any([stop.signal, AbortSignal.timeout(30)]);
		expect(await fix(stock, hang, { signal: limited })).toBe(stock);
		const stopped = fix(stock, hang, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]) });
		await vi.waitFor(() => expect(calls).toHaveLength(2));
		stop.abort();
		await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
	});

	it("changes nothing but the flagged words, whatever separates the paragraphs", async () => {
		const paragraph = fc.constantFrom(
			"I ran it.",
			"I leveraged Go.",
			stock,
			"- leveraged Go\n- ran it",
			" We leveraged Go.\n",
			"",
			"  ",
		);
		const gap = fc.constantFrom("\n\n", "\n\n\n", "\r\n\r\n", "\n \t\n", "\n\n  ");
		await fc.assert(
			fc.asyncProperty(fc.array(fc.tuple(paragraph, gap), { maxLength: 6 }), async (pieces) => {
				calls.length = 0;
				const text = pieces.flat().join("");
				expect(await fix(text, rewriting(plainer))).toBe(plainer(text));
				expect(calls).toHaveLength(plainer(text) === text ? 0 : 1);
			}),
			{ numRuns: 60 },
		);
	});
});
