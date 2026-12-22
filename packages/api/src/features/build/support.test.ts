import type { SetupOutput } from "./draft";
import type { WrittenBy } from "./model";
import type { SupportSentence } from "./support";
import type { ModelOverrides } from "@reactive-resume/schema/runs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { buildLineup } from "@reactive-resume/ai/build-models";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { fixture } from "../../test-build";

/** What each made-up connection answers on its calls, by connection id; the last answer repeats. */
const behave = vi.hoisted(() => new Map<string, ((options: { abortSignal?: AbortSignal }) => unknown)[]>());
const calls = vi.hoisted(() => [] as { id: string; prompt: unknown }[]);
const store = vi.hoisted(() => ({ timeout: 30 }));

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
	careerService: {
		aiLimits: vi.fn(async () => ({ ...aiLimitsSchema.parse({}), buildCallTimeoutSeconds: store.timeout })),
	},
}));
vi.mock("../ai/service", () => ({
	getModel: vi.fn((input: { model: string }) => {
		const id = input.model.replace("model-", "");
		return new MockLanguageModelV4({
			modelId: input.model,
			doGenerate: async (options) => {
				calls.push({ id, prompt: options.prompt });
				const queue = behave.get(id) ?? [];
				const next = queue.length > 1 ? queue.shift() : queue[0];
				if (!next) throw new Error(`No answer for ${id}`);
				return next(options) as never;
			},
		});
	}),
}));

const { supportCheck, SUPPORT_UNREADABLE } = await import("./support");
const { WRITING_CALL_FAILED, WRITING_LIMITED, WRITING_TIMED_OUT } = await import("./writing");

const answer = (value: unknown, modelId?: string) => () => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
	...(modelId ? { response: { modelId } } : {}),
});
const failing = (statusCode: number) => () => {
	throw new APICallError({
		message: `Status ${statusCode}`,
		url: "https://provider.example.test/v1/chat",
		requestBodyValues: {},
		statusCode,
		responseHeaders: {},
		isRetryable: statusCode >= 500,
	});
};

const connection = (id: string) => ({ id, label: `Connection ${id}`, model: `model-${id}` });
const by = (id: string, model = `model-${id}`): WrittenBy => ({ connection: connection(id), model, fellBackFrom: [] });
/** The lineup of a manual choice: `w` writes, `fallbacks` stand by, `reviewers` review. */
function lineup(reviewers: string[], fallbacks: string[] = []) {
	const made = buildLineup({
		connections: [...new Set(["w", ...reviewers, ...fallbacks])].map(connection),
		defaultId: "w",
		choice: { mode: "manual", writer: "w", reviewers, fallbacks },
	});
	if (!made) throw new Error("No lineup");
	return made;
}

const { setup } = fixture(0);
const facts = [
	{ id: "f1", text: "Built a prototype named Sand Table." },
	{ id: "f2", text: "Quasar was a made-up competitor's product." },
	{ id: "f3", text: "Mentored two made-up developers." },
];
const bullets: SupportSentence[] = [
	{ id: "b1", kind: "bullet", text: "Built the Sand Table prototype.", factIds: ["f1"] },
	{ id: "b2", kind: "bullet", text: "Shipped Quasar.", factIds: ["f2", "f1"] },
];
const row = (id: string, supported = true, why = "") => ({ id, supported, why });
const fine = { sentences: [row("b1"), row("b2")] };
const run = (
	values: {
		lineup?: SetupOutput["lineup"];
		sentences?: SupportSentence[];
		by?: WrittenBy;
		signal?: AbortSignal;
		modelOverrides?: ModelOverrides;
	} = {},
) =>
	supportCheck({
		sentences: values.sentences ?? bullets,
		facts,
		setup: { ...setup, lineup: values.lineup ?? lineup(["r"]) },
		writtenBy: values.by ?? by("w"),
		run: { userId: "user-1", modelOverrides: values.modelOverrides ?? null },
		signal: values.signal ?? new AbortController().signal,
	});
const asked = () => calls.map((call) => call.id);
const message = (at = 0) => {
	const prompt = calls[at]?.prompt as { role: string; content: { text: string }[] }[];
	return JSON.parse(prompt.find((entry) => entry.role === "user")?.content[0]?.text ?? "null");
};

beforeEach(() => {
	behave.clear();
	calls.length = 0;
	store.timeout = 30;
});

describe("supportCheck", () => {
	it("asks the connection a reviewer was switched to, not the one at its limit", async () => {
		behave.set("n", [answer(fine)]);
		const checked = await run({ modelOverrides: { reviewers: { A: connection("n") } } });
		expect(checked).toMatchObject({ checkedBy: by("n"), independent: true, error: null });
		expect(asked()).toEqual(["n"]);
	});

	it("says which sentences the facts don't support and why, who read them and what it cost", async () => {
		behave.set("r", [answer({ sentences: [row("b1"), row("b2", false, "Quasar is a\n competitor's. ")] })]);
		expect(await run()).toEqual({
			unsupported: new Map([["b2", "Quasar is a competitor's"]]),
			checkedBy: by("r"),
			independent: true,
			error: null,
			usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
		});
		expect(asked()).toEqual(["r"]);
	});

	it("sends each cited fact once, the jobs with their dates and the day of the build, and no other fact", async () => {
		behave.set("r", [answer(fine)]);
		await run();
		const [job] = setup.base.sections.experience.items;
		expect(message()).toEqual({
			sentences: bullets,
			facts: facts.slice(0, 2),
			roles: [
				{ company: job?.company, title: job?.position, period: job?.period, dates: job?.dates ?? null, roles: [] },
			],
			today: "2026-12-18",
		});
	});

	it.each(["headline", "summary"] as const)("sends every fact when a %s is among the sentences", async (kind) => {
		behave.set("r", [answer({ sentences: [row("x")] })]);
		await run({ sentences: [{ id: "x", kind, text: "Engineer.", factIds: [] }] });
		expect(message().facts).toEqual(facts);
	});

	it.each([
		["the first reviewer on another model", lineup(["w", "r", "s"]), "w", ["r"]],
		["then the other reviewers in order, the ones on another model first", lineup(["w", "r", "s"]), "w", ["r", "s"]],
		["then the writer, once though it reviews too", lineup(["w", "r"]), "w", ["r", "w"]],
		["a stand-in writer's own reviewers", lineup(["f", "r"], ["f"]), "f", ["r", "f"]],
	])("asks %s", async (_name, chosen, writer, order) => {
		for (const id of order) behave.set(id, [id === order.at(-1) ? answer(fine) : failing(429)]);
		const check = await run({ lineup: chosen, by: by(writer) });
		expect(asked()).toEqual(order);
		expect(check).toMatchObject({ error: null, checkedBy: { model: `model-${order.at(-1)}` } });
		expect(check.independent).toBe(order.at(-1) !== writer);
	});

	it("has the only model check its own sentences, and says the check wasn't independent", async () => {
		behave.set("w", [answer(fine)]);
		expect(await run({ lineup: lineup(["w"]) })).toMatchObject({ error: null, independent: false });
		expect(asked()).toEqual(["w"]);
	});

	it("goes by the model that answered: a reviewer routed to the writer's model isn't independent", async () => {
		behave.set("r", [answer(fine, "vendor/MODEL-W")]);
		expect(await run()).toMatchObject({ error: null, independent: false });
	});

	it.each([
		["leaves out a sentence", { sentences: [row("b1")] }],
		["isn't JSON", "All good."],
		["isn't in the shape asked for", { sentences: [{ id: "b1" }, { id: "b2" }] }],
	])("asks once more when the reply %s, and counts both calls", async (_name, first) => {
		behave.set("r", [answer(first), answer(fine)]);
		expect(await run()).toMatchObject({ error: null, checkedBy: by("r"), usage: { totalTokens: 30 } });
		expect(asked()).toEqual(["r", "r"]);
	});

	it("counts as not run after two replies it can't use, and asks no third time", async () => {
		behave.set("r", [answer({ sentences: [row("b1", false, "No.")] })]);
		expect(await run()).toMatchObject({
			error: SUPPORT_UNREADABLE,
			unsupported: new Map(),
			checkedBy: null,
			usage: { totalTokens: 30 },
		});
		expect(asked()).toEqual(["r", "r"]);
	});

	it("takes a sentence read both ways as unsupported, and gives a reason when the reply gave none", async () => {
		behave.set("r", [answer({ sentences: [row("b1"), row("b1", false), row("b2")] })]);
		expect((await run()).unsupported).toEqual(new Map([["b1", "the check gave no reason"]]));
	});

	it("reads a reply that gives null for a reason", async () => {
		behave.set("r", [
			answer({
				sentences: [
					{ ...row("b1"), why: null },
					{ ...row("b2", false), why: null },
				],
			}),
		]);
		expect(await run()).toMatchObject({ error: null, unsupported: new Map([["b2", "the check gave no reason"]]) });
		expect(asked()).toEqual(["r"]);
	});

	it.each([
		["every connection is at its limit", 429, WRITING_LIMITED, ["r", "w"]],
		["the provider refuses the request", 401, WRITING_CALL_FAILED, ["r"]],
	])("says so and never throws when %s", async (_name, status, error, order) => {
		behave.set("r", [failing(status)]);
		behave.set("w", [failing(status)]);
		expect(await run()).toMatchObject({ error, unsupported: new Map(), checkedBy: null });
		expect(asked()).toEqual(order);
	});

	it("says it ran out of time when the checker doesn't answer in time", async () => {
		store.timeout = 0.02;
		behave.set("r", [
			({ abortSignal }) =>
				new Promise((_, reject) => abortSignal?.addEventListener("abort", () => reject(abortSignal.reason))),
		]);
		expect(await run()).toMatchObject({ error: WRITING_TIMED_OUT });
	});

	it("throws on when the build is stopped, during the call or right after it", async () => {
		for (const ends of [true, false]) {
			const stop = new AbortController();
			behave.set("r", [
				() => {
					stop.abort(new Error("Stopped."));
					if (ends) throw new Error("Cut off.");
					return answer(fine)();
				},
			]);
			await expect(run({ signal: stop.signal })).rejects.toThrow();
		}
	});

	it("calls no model when there is nothing to read", async () => {
		expect(await run({ sentences: [] })).toMatchObject({ error: null, checkedBy: null });
		expect(calls).toEqual([]);
	});
});
