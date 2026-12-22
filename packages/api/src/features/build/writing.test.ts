import type { WritingText } from "./writing";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import fc from "fast-check";
import { buildWritingSystemPrompt } from "@reactive-resume/ai/prompts";
import { DRAFT_TEXT_MAX } from "@reactive-resume/schema/build";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";

const writer = vi.hoisted(() => ({
	next: [] as ((signal?: AbortSignal) => unknown)[],
	prompts: [] as unknown[],
	models: [] as string[],
}));
const store = vi.hoisted(() => ({ limits: {} as Record<string, number>, breakCheckOn: null as string | null }));

vi.mock("../ai-providers/service", () => ({
	aiProvidersService: {
		getRunnableById: vi.fn(async ({ id }: { id: string }) => ({
			id,
			label: `Connection ${id}`,
			provider: "openai",
			model: `model-${id}`,
			apiKey: "test-key",
			baseURL: "",
			reasoning: null,
			contextTokens: null,
		})),
	},
}));
vi.mock("../career/service", () => ({
	careerService: { aiLimits: vi.fn(async () => ({ ...aiLimitsSchema.parse({}), ...store.limits })) },
}));
// No test calls a provider: the writer is a mock model that answers what the test queued.
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: { model: string }) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					writer.prompts.push(options.prompt);
					writer.models.push(input.model);
					const next = writer.next.shift();
					if (!next) throw new Error("The writer was asked more times than the test allows.");
					return (await next(options.abortSignal)) as never;
				},
			}),
	),
}));
vi.mock("@reactive-resume/ai/writing-check", async (original) => {
	const actual = await original<typeof import("@reactive-resume/ai/writing-check")>();
	return {
		...actual,
		checkWriting: (...args: Parameters<typeof actual.checkWriting>) => {
			if (store.breakCheckOn !== null && args[0].includes(store.breakCheckOn)) throw new Error("The check broke.");
			return actual.checkWriting(...args);
		},
	};
});

const { namesIn, scoreOnly, withFixes, writingPass, ...reasons } = await import("./writing");

const answer = (value: unknown) => () => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
});
const failing = (statusCode: number) => () => {
	throw new APICallError({
		message: `Status ${statusCode}: a made-up echo of the prompt`,
		url: "https://provider.example.test/v1/chat",
		requestBodyValues: {},
		statusCode,
		responseHeaders: {},
		isRetryable: statusCode >= 500,
	});
};
/** The writer's reply giving each text by id. */
const fixes = (texts: Record<string, string>, left = "") =>
	answer({ texts: Object.entries(texts).map(([id, text]) => ({ id, text, left })) });
const asked = () =>
	writer.prompts.map((prompt) => {
		const messages = prompt as { role: string; content: string | { type: string; text: string }[] }[];
		const user = messages.find((message) => message.role === "user")?.content;
		return JSON.parse((Array.isArray(user) && user[0]?.text) || "null") as Record<string, unknown>;
	});

const bullet = (id: string, text: string, values: Partial<WritingText> = {}): WritingText => ({
	id,
	text,
	max: DRAFT_TEXT_MAX.bullet,
	...values,
});
const run = (texts: WritingText[], rules: Record<string, unknown> = {}, values: Record<string, unknown> = {}) =>
	writingPass({
		texts,
		posting: "Fictional Arcade is hiring a gameplay engineer.",
		rules: resumeRulesSchema.parse(rules),
		writtenBy: { connection: { id: "w", label: "Connection w", model: "model-w" }, model: "model-w" },
		userId: "user-1",
		signal: new AbortController().signal,
		...values,
	});
/** One text, its fix, and what the pass made of it. */
async function tryFix(text: string, fix: string, rules?: Record<string, unknown>, values?: Partial<WritingText>) {
	writer.next = [fixes({ b1: fix })];
	const pass = await run([bullet("b1", text, values)], rules);
	expect(pass.error).toBeNull();
	const [result] = pass.texts;
	if (!result) throw new Error("No result");
	return result;
}

beforeEach(() => {
	writer.next = [];
	writer.prompts = [];
	writer.models = [];
	store.limits = {};
	store.breakCheckOn = null;
});

describe("writingPass", () => {
	it("calls no model when nothing is flagged, a single weak pattern included", async () => {
		const pass = await run([bullet("b1", "Built the importer."), bullet("b2", "Built the queue, ensuring it ran.")]);
		expect(writer.prompts).toHaveLength(0);
		expect(pass).toMatchObject({ error: null, operationIds: [], usage: {} });
		expect(pass.texts.map((text) => [text.id, text.flagged, text.changed, text.before.score])).toEqual([
			["b1", false, false, 0],
			["b2", false, false, 10],
		]);
	});

	it("makes its call through `write` when it's given, and none through the build's writer", async () => {
		const write = vi.fn(async (_prompt: { system: string; prompt: string }) =>
			JSON.stringify({ texts: [{ id: "b1", text: "Used the importer.", left: "" }] }),
		);
		const pass = await run([bullet("b1", "Leveraged the importer."), bullet("b2", "Built the queue.")], undefined, {
			writtenBy: undefined,
			write,
		});
		expect(write).toHaveBeenCalledTimes(1);
		expect(write.mock.calls[0]?.[0].system).toBe(buildWritingSystemPrompt);
		expect(JSON.parse(write.mock.calls[0]?.[0].prompt ?? "null").texts).toHaveLength(1);
		expect(writer.prompts).toHaveLength(0);
		expect(pass).toMatchObject({ error: null, operationIds: [], usage: {} });
		expect(pass.texts.map((text) => text.text)).toEqual(["Used the importer.", "Built the queue."]);
	});

	it("sends every flagged text in one call to the connection that wrote them, with what was found", async () => {
		writer.next = [fixes({ b1: "Used the importer.", b3: "Led the rollout, so builds stayed green." })];
		const pass = await run(
			[
				bullet("b1", "Leveraged the importer."),
				bullet("b2", "Built the queue."),
				bullet("b3", "Spearheaded the rollout, ensuring green builds."),
			],
			{ approvedWordings: ["the importer"], rejectedClaims: [{ match: "game director" }] },
		);
		expect(writer.models).toEqual(["model-w"]);
		expect(asked()[0]).toMatchObject({
			texts: [
				{ id: "b1", text: "Leveraged the importer.", patterns: [{ category: "stock word", phrase: "Leveraged" }] },
				{ id: "b3", max: DRAFT_TEXT_MAX.bullet, patterns: [{ phrase: "Spearheaded" }, { phrase: ", ensuring" }] },
			],
			posting: "Fictional Arcade is hiring a gameplay engineer.",
			rules: { approvedWordings: ["the importer"], rejectedClaims: [{ match: "game director" }] },
		});
		expect(pass.texts.map((text) => text.text)).toEqual([
			"Used the importer.",
			"Built the queue.",
			"Led the rollout, so builds stayed green.",
		]);
		expect(pass.texts[2]).toMatchObject({
			before: { score: 30, label: "some patterns" },
			after: { score: 0, label: "clean" },
			flagged: true,
			changed: true,
			left: null,
			refusal: null,
		});
		expect(pass).toMatchObject({ error: null, operationIds: [expect.any(String)], usage: { totalTokens: 15 } });
	});

	it("reads the whole posting for its own words, and sends the writer what fits the AI limit", async () => {
		store.limits = { buildPostingChars: 10 };
		const posting = `${"x".repeat(20)} robust`;
		await run([bullet("b1", "Built a robust queue.")], {}, { posting });
		expect(writer.prompts).toHaveLength(0);
		writer.next = [fixes({ b1: "Used a queue." })];
		await run([bullet("b1", "Leveraged a queue.")], {}, { posting });
		expect(asked()[0]?.posting).toBe("x".repeat(10));
	});

	it("flags an em dash or a placeholder below the score, and keeps a fix without it", async () => {
		expect(await tryFix("Built the queue \u2014 alone.", "Built the queue alone.")).toMatchObject({
			before: { score: 10 },
			after: { score: 0 },
			changed: true,
		});
	});

	it("records what the writer left and why, or that it sent nothing for a text", async () => {
		writer.next = [
			answer({
				texts: [
					{ id: "b1", text: "Sold Robust, a made-up tool.", left: "Robust is the product's name." },
					{ id: "b2", text: "Leveraged a robust queue.", left: null },
					{ id: "b4", text: "Used a robust queue.", left: "Robust stays." },
				],
			}),
		];
		const pass = await run([
			bullet("b1", "Sold Robust, a made-up tool."),
			bullet("b2", "Leveraged  a robust queue."),
			bullet("b3", "Leveraged a pipe."),
			bullet("b4", "Leveraged a robust queue."),
		]);
		expect(pass.texts.map(({ changed, left, refusal }) => [changed, left, refusal])).toEqual([
			[false, "Robust is the product's name.", null],
			[false, "the writer left it as it was", null],
			[false, "the writer sent no fix for it", null],
			[true, "Robust stays.", null],
		]);
	});
});

describe("a fix is kept only when it changed nothing but wording", () => {
	it("keeps the original when the fix changes 40% to about half, and records the refusal", async () => {
		const text = "Leveraged a cache that cut load times by 40%.";
		expect(await tryFix(text, "Used a cache that cut load times by about half.")).toMatchObject({
			text,
			changed: false,
			after: { score: 20 },
			refusal: "the fix changed a number",
		});
	});

	it.each([
		["a number lost", "Leveraged 3 queues.", "Used queues.", "the fix changed a number"],
		["a number added", "Leveraged queues.", "Used 3 queues.", "the fix changed a number"],
		[
			"a number said once instead of twice",
			"Leveraged 3 queues on 3 hosts.",
			"Used 3 queues.",
			"the fix changed a number",
		],
		[
			"a number in another script changed",
			"Leveraged \u0663 queues.",
			"Used \u0664 queues.",
			"the fix changed a number",
		],
		["a unit changed", "Leveraged 5TB of disk.", "Used 5GB of disk.", "the fix changed a name"],
		["a sign dropped", "Leveraged 15+ queues.", "Used 15 queues.", "the fix changed a name"],
		["a link lost", "Leveraged https://a.example.test/x here.", "Used it here.", "the fix changed a link"],
		["a link added", "Leveraged it.", "Used it, www.example.test here.", "the fix changed a link"],
		[
			"a bare link changed",
			"Leveraged example.test/ada here.",
			"Used example.test/bob here.",
			"the fix changed a name",
		],
		["a name lost", "Leveraged Unity.", "Used an engine.", "the fix changed a name"],
		["a name added", "Leveraged an engine.", "Used the Unity engine.", "the fix changed a name"],
		[
			"a name changed after an abbreviation",
			"Leveraged tools, e.g. Unity.",
			"Used tools, e.g. Unreal.",
			"the fix changed a name",
		],
		["a name's case changed", "Leveraged TypeScript.", "Used Typescript.", "the fix changed a name"],
		["a name starting the sentence", "AWS was leveraged.", "Azure was used.", "the fix changed a name"],
		["C++ made C#", "Leveraged C++ here.", "Used C# here.", "the fix changed a name"],
		["a hyphenated name changed", "Leveraged Scikit-learn here.", "Used Scikit-image here.", "the fix changed a name"],
		[
			"a word joined to a name changed",
			"Leveraged AWS-certified staff.",
			"Used AWS-trained staff.",
			"the fix changed a name",
		],
		["a name's hyphen dropped", "Leveraged T-Mobile's API.", "Used T Mobile's API.", "the fix changed a name"],
		["a name's parts swapped", "Leveraged it for Coca-Cola.", "Used it for Cola-Coca.", "the fix changed a name"],
		["a name after a title", "Leveraged Prof. Chen's lab.", "Used Prof. Park's lab.", "the fix changed a name"],
		[
			"a name after an unlisted title",
			"Leveraged Capt. Chen's lab.",
			"Used Capt. Park's lab.",
			"the fix changed a name",
		],
		[
			"a name after a name's dot",
			"Leveraged Warner Bros. Discovery.",
			"Used Warner Bros. Paramount.",
			"the fix changed a name",
		],
		[
			"a name after a name's mark",
			"Leveraged Yahoo! Finance data.",
			"Used Yahoo! Sports data.",
			"the fix changed a name",
		],
		["a magnitude changed", "Leveraged a $3 million budget.", "Used a $3 billion budget.", "the fix changed an amount"],
		[
			"a unit word changed",
			"Leveraged it to save 200 ms.",
			"Used it to save 200 seconds.",
			"the fix changed an amount",
		],
		["a spelled number changed", "Leveraged three queues.", "Used two queues.", "the fix changed an amount"],
		[
			"two numbers swapped",
			"Leveraged it from 40 to 20 jobs.",
			"Used it from 20 to 40 jobs.",
			"the fix changed a number",
		],
		["a month changed", "Leveraged it in March.", "Used it in April.", "the fix changed a name"],
		["an em dash", "Leveraged a queue.", "Used a queue \u2014 alone.", "the fix had an em dash"],
		["a placeholder", "Leveraged a queue.", "Used [a queue].", "the fix had a placeholder"],
		["nothing", "Leveraged a queue.", "  ", "the fix was empty"],
		["nothing that shows", "Leveraged a queue.", "\u200b", "the fix was empty"],
		["the same score", "Leveraged a queue.", "Utilized a queue.", "the fix read no better"],
		["a worse score", "Leveraged a queue.", "Utilized a robust queue.", "the fix read no better"],
	])("refuses %s", async (_name, text, fix, refusal) => {
		expect(await tryFix(text, fix)).toMatchObject({ text, changed: false, refusal, after: { score: 20 } });
	});

	it("protects a name that starts a sentence when the posting or another text shows it's one", async () => {
		const others = [bullet("b2", "Ran Kafka for the made-up queue.")];
		const posting = "You will Build tools with Redis. We build daily.";
		const fixOf = async (text: string, fix: string) => {
			writer.next = [fixes({ b1: fix })];
			return (await run([bullet("b1", text), ...others], {}, { posting })).texts[0];
		};
		const refusal = "the fix changed a name";
		expect(await fixOf("Kafka was leveraged here.", "Redis was used here.")).toMatchObject({ refusal });
		expect(await fixOf("Kafka was leveraged here.", "Queues were used here.")).toMatchObject({ refusal });
		expect(await fixOf("Leveraged a queue.", "Redis ran a queue.")).toMatchObject({ refusal });
		expect(await fixOf("Kafka was leveraged here.", "Used Kafka here.")).toMatchObject({ changed: true });
		// The posting writes "build" in lower case too, so "Build" in it isn't a name.
		expect(await fixOf("Leveraged a queue.", "Build a queue.")).toMatchObject({ changed: true });
	});

	it("refuses a fix longer than the field instead of cutting it to fit", async () => {
		const text = "Leveraged a queue.";
		const long = `Used ${"a queue and ".repeat(400)}more.`;
		expect(long.length).toBeGreaterThan(DRAFT_TEXT_MAX.summary);
		for (const max of Object.values(DRAFT_TEXT_MAX))
			expect(await tryFix(text, long, {}, { max })).toMatchObject({ text, refusal: "the fix was too long" });
		expect(await tryFix(text, "Used a queue.", {}, { max: 13 })).toMatchObject({ changed: true });
		expect(await tryFix(text, "Used a queue.", {}, { max: 12 })).toMatchObject({ refusal: "the fix was too long" });
	});

	it("refuses a fix that touches an approved wording the text held", async () => {
		const rules = { approvedWordings: ["ran the made-up farm", "kept it green"] };
		const text = "Leveraged tools and ran the made-up farm.";
		expect(await tryFix(text, "Used tools and ran a made-up farm.", rules)).toMatchObject({
			text,
			refusal: "the fix changed an approved wording",
		});
		expect(await tryFix(text, "Used tools and ran the made-up farm.", rules)).toMatchObject({ changed: true });
	});

	it("refuses a fix that puts back the words the edit replaced", async () => {
		expect(await tryFix("Leveraged a queue.", "Used a queue.", {}, { was: "Used a  queue." })).toMatchObject({
			changed: false,
			refusal: "the fix undid the edit",
		});
	});

	it("never keeps a fix that lost, gained or changed a protected word, and keeps one that only swapped the wording", async () => {
		// Each with what it can wrongly become.
		const swaps: Record<string, string> = {
			"40%": "50%",
			"1,200": "1,300",
			$3M: "$3B",
			"200ms": "250ms",
			Unity: "Unreal",
			GitHub: "GitLab",
			"CI/CD": "CI/CE",
			"Scikit-learn": "Scikit-image",
			"T-Mobile": "T Mobile",
			three: "two",
			million: "billion",
			"Node.js": "Deno.js",
			"C++": "C#",
			"https://a.example.test/x": "https://a.example.test/y",
		};
		const word = fc.constantFrom("tool", "queue", "with", "the", "built", "for");
		const guarded = fc.constantFrom(...Object.keys(swaps));
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.oneof(word, guarded), { maxLength: 8 }),
				guarded,
				fc.nat(8),
				fc.constantFrom("swap", "drop", "add", "keep"),
				async (rest, target, position, change) => {
					const at = Math.min(position, rest.length);
					const sentence = (verb: string, middle: string[]) =>
						`${[verb, ...rest.slice(0, at), ...middle, ...rest.slice(at)].join(" ")} daily.`;
					const middle = { swap: [swaps[target] ?? ""], drop: [], add: [target, target], keep: [target] }[change];
					const text = sentence("Leveraged", [target]);
					const fix = sentence("Used", middle);
					const result = await tryFix(text, fix);
					expect([result.changed, result.text]).toEqual(change === "keep" ? [true, fix] : [false, text]);
				},
			),
		);
	});
});

describe("namesIn", () => {
	it("finds words with a digit or an inner capital, and capitalized words that don't start a sentence", () => {
		expect(
			namesIn(
				"Built Unity-based tools for Cascade's team (AWS, iOS). Shipped CI/CD to S3 in March 2023, e.g. Harbor; .NET too. Then rested.",
			),
		).toEqual(["Unity-based", "Cascade", "AWS", "iOS", "CI/CD", "S3", "March", "2023", "e.g", "Harbor", ".NET"]);
	});

	it("starts a sentence after a lower-case word or on a new line, and not after a capitalized word", () => {
		expect(namesIn("Built tools. Then rested.\nShipped Unity\nLed it.")).toEqual(["Unity"]);
		expect(namesIn("Met Capt. Chen.")).toEqual(["Capt", "Chen"]);
	});
});

describe("a pass that can't run", () => {
	const texts = [bullet("b1", "Leveraged a queue."), bullet("b2", "Built a queue.")];
	const kept = ["Leveraged a queue.", "Built a queue."];

	it.each([
		["a reply that isn't JSON", "Here are your texts.", reasons.WRITING_UNREADABLE],
		["a reply in another shape", { fixes: [] }, reasons.WRITING_UNREADABLE],
		["a text of the wrong type", { texts: [{ id: "b1", text: 7 }] }, reasons.WRITING_UNREADABLE],
	])("keeps the originals on %s, and still records the call", async (_name, reply, error) => {
		writer.next = [answer(reply)];
		const pass = await run(texts);
		expect(pass.texts.map((text) => text.text)).toEqual(kept);
		expect(pass).toMatchObject({ error, operationIds: [expect.any(String)], usage: { totalTokens: 15 } });
	});

	it.each([
		["402", [failing(402)], reasons.WRITING_LIMITED],
		["429", [failing(429)], reasons.WRITING_LIMITED],
		["a refused key", [failing(401)], reasons.WRITING_CALL_FAILED],
		["a server error that lasts", [failing(500), failing(500)], reasons.WRITING_CALL_FAILED],
	])(
		"keeps the originals on %s, asks no other model and repeats nothing the provider said",
		async (_name, next, error) => {
			writer.next = [...next];
			const pass = await run(texts);
			expect(pass.texts.map((text) => text.text)).toEqual(kept);
			expect(pass).toMatchObject({ error, operationIds: [], usage: {} });
			expect(new Set(writer.models)).toEqual(new Set(["model-w"]));
		},
	);

	it("keeps the originals when the connection answers with another model, and still records the call", async () => {
		const other = { connection: { id: "w", label: "Connection w", model: "router" }, model: "model-other" };
		writer.next = [fixes({ b1: "Used a queue." })];
		const pass = await run(texts, {}, { writtenBy: other });
		expect(pass.texts.map((text) => text.text)).toEqual(kept);
		expect(pass).toMatchObject({ error: reasons.WRITING_OTHER_MODEL, operationIds: [expect.any(String)] });
	});

	it("keeps the originals on a timeout", async () => {
		store.limits = { buildCallTimeoutSeconds: 0.01 };
		const hang = (signal?: AbortSignal) =>
			new Promise((_resolve, reject) => {
				if (signal?.aborted) return reject(signal.reason);
				signal?.addEventListener("abort", () => reject(signal.reason));
			});
		writer.next = [hang, hang];
		const pass = await run(texts);
		expect(pass.texts.map((text) => text.text)).toEqual(kept);
		expect(pass.error).toBe(reasons.WRITING_TIMED_OUT);
	});

	it("keeps the originals when the check itself breaks, before the call or on a fix", async () => {
		store.breakCheckOn = "Leveraged";
		expect(await run(texts)).toMatchObject({ texts: [], error: reasons.WRITING_CHECK_FAILED });
		expect(scoreOnly(texts, { posting: "", rules: resumeRulesSchema.parse({}) })).toEqual({
			texts: [],
			error: reasons.WRITING_CHECK_FAILED,
		});
		expect(writer.prompts).toHaveLength(0);

		store.breakCheckOn = "Used";
		writer.next = [fixes({ b1: "Used a queue." })];
		const pass = await run(texts);
		expect(pass.texts.map((text) => text.text)).toEqual(kept);
		expect(pass).toMatchObject({ error: reasons.WRITING_CHECK_FAILED, operationIds: [expect.any(String)] });
	});

	it("throws an aborted signal on, whether the call failed, paused or answered", async () => {
		for (const result of [failing(500), failing(429), fixes({ b1: "Used a queue." })]) {
			const controller = new AbortController();
			writer.next = [
				() => {
					controller.abort(new Error("The worker lost the run."));
					return result();
				},
			];
			await expect(run(texts, {}, { signal: controller.signal })).rejects.toThrow();
		}
	});
});

describe("withFixes", () => {
	it("drops every fix of the step when the gate refuses one, and says so on each", async () => {
		writer.next = [fixes({ b1: "Used a queue.", b2: "Used a pipe." })];
		const texts = [bullet("b1", "Leveraged a queue."), bullet("b2", "Leveraged a pipe.")];
		const pass = await run(texts);
		expect(pass.texts.every((text) => text.changed)).toBe(true);
		const step = withFixes(pass, texts, "passed", (textOf) => ({
			result: textOf("b1", ""),
			refusals: [{ rule: "A made-up rule.", text: textOf("b2", "") }],
		}));
		expect(step.result).toBe("passed");
		expect(step.operationIds).toHaveLength(1);
		expect(step.writing?.texts).toEqual(
			texts.map(({ id, text }) =>
				expect.objectContaining({
					id,
					text,
					changed: false,
					after: { score: 20, label: "some patterns" },
					refusal: "the claim gate refused the step's fixes: A made-up rule.",
				}),
			),
		);
		expect(withFixes(pass, texts, "passed", () => ({ result: "fixed", refusals: [] })).result).toBe("fixed");
	});

	it("builds nothing when no fix was kept, and saves nothing when nothing was read", async () => {
		const step = withFixes(await run([]), [], "passed", () => {
			throw new Error("Nothing to build");
		});
		expect(step).toEqual({ result: "passed", operationIds: [], usage: {} });
	});
});

describe("scoreOnly", () => {
	it("scores and says why a flagged text stays, with no model call", () => {
		const rules = resumeRulesSchema.parse({});
		const { texts, error } = scoreOnly([bullet("b1", "Leveraged a queue."), bullet("b2", "Built a queue.")], {
			posting: "",
			rules,
		});
		expect(error).toBeNull();
		expect(texts).toMatchObject([
			{ flagged: true, changed: false, left: "added to fit the pages, so it was scored and not rewritten" },
			{ flagged: false, changed: false, left: null },
		]);
		expect(writer.prompts).toHaveLength(0);
	});
});
