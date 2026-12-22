import type { StepContext } from "../runs/procedure";
import type { EditorOutput } from "./editor";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { MockLanguageModelV4 } from "ai/test";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { fixture } from "../../test-build";
import { measureRenderedResume } from "../resume/measure";
import { StepFailed } from "../runs/procedure";

const writer = vi.hoisted(() => ({ next: [] as (() => unknown)[], prompts: [] as unknown[] }));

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
vi.mock("../career/service", () => ({ careerService: { aiLimits: vi.fn(async () => aiLimitsSchema.parse({})) } }));
// No test calls a provider: the editor is a mock model that answers what the test queued.
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: { model: string }) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					writer.prompts.push(options.prompt);
					const next = writer.next.shift();
					if (!next) throw new Error("The editor was asked more times than the test allows.");
					return next() as never;
				},
			}),
	),
}));
// The editor reads its inputs only, and writes nothing: fit_editor writes what it changed.
vi.mock("@reactive-resume/db/client", () => ({
	db: new Proxy({}, { get: () => () => Promise.reject(new Error("The editor step read the database.")) }),
}));

const { editor, EDITOR_BROKE_RULE, EDITOR_UNREADABLE, markedPages } = await import("./editor");
const { EDITOR_FINDINGS_MAX } = await import("./limits");

const answer = (value: unknown) => () => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
});
const asked = () =>
	writer.prompts.map((prompt) => {
		const user = (prompt as { role: string; content: { type: string; text: string }[] }[]).find(
			(message) => message.role === "user",
		);
		return JSON.parse(user?.content[0]?.text ?? "null") as Record<string, unknown>;
	});

const build = fixture(3);
let fit: FitOutput;
beforeAll(async () => {
	const rendered = await measureRenderedResume({
		data: applyDraft(build.base, build.draft),
		targetPages: build.setup.pageTarget,
		minLastPageFill: build.setup.resumeRules.lastPageFill,
	});
	fit = {
		draft: build.draft,
		measure: rendered.measure,
		sha256: rendered.sha256,
		pageText: rendered.pageText,
		moves: [],
		tries: 0,
		editorProblems: [],
		operationIds: ["op-draft"],
		writtenBy: [],
		metadata: build.base.metadata,
	};
}, 60_000);

const mechanicalOutput = {
	ats: { error: "not run" },
	jobMatch: { error: "not run" },
	gaps: ["kafka"],
	lexicalMisses: [],
} as MechanicalOutput;
const context = (): StepContext => ({
	run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
	inputs: { setup: build.setup, draft: build.draftStep, fit_draft: fit, mechanical_draft: mechanicalOutput },
	input: null,
	signal: new AbortController().signal,
});
const reply = (values: Record<string, unknown> = {}) =>
	answer({
		visual: "pass",
		problems: [],
		seen: "text",
		findings: [],
		rewrites: [],
		swap: null,
		changed: false,
		...values,
	});
const run = async () => {
	const result = (await editor(context())) as { output: EditorOutput };
	return result.output;
};

beforeEach(() => {
	writer.next = [];
	writer.prompts = [];
});

describe("the editor step", () => {
	it("sends the pages as text with each page break marked, the measure and the draft's bullets by id", async () => {
		writer.next = [reply()];
		await run();
		const [message] = asked();
		expect(message?.pages).toBe(markedPages(fit.pageText));
		expect(message?.pages).toMatch(/^=== Page 1 of 2 ===\n[\s\S]+\n\n=== Page 2 of 2 ===\n/);
		expect(message?.images).toBe(false);
		expect(message?.measure).toMatchObject({ pageCount: 2, pageTarget: 2, pass: true });
		expect(message?.mechanical).toEqual({ gaps: ["kafka"], lexicalMisses: [] });
		expect(JSON.stringify(message?.draft)).toContain(`"id":"${build.long[0]?.id}"`);
		expect(message?.requirements).toEqual([expect.objectContaining({ n: 0, requirement: "Combat systems" })]);
	});

	it("applies a whole-bullet rewrite by id, keeping its facts, and records it", async () => {
		const target = build.long[0];
		const text =
			"Made-up result 0: rebuilt the fictional asset pipeline so every nightly build finished before the morning standup.";
		writer.next = [reply({ rewrites: [{ bulletId: target?.id, text, factIds: target?.factIds }], changed: true })];
		const output = await run();
		expect(output.changed).toBe(true);
		expect(output.rewrites).toEqual([{ bulletId: target?.id, text, factIds: target?.factIds }]);
		const bullets = output.draft.experience[0]?.bullets ?? [];
		expect(bullets.find((bullet) => bullet.id === target?.id)?.text).toBe(text);
		// Every other bullet keeps every word.
		expect(bullets.filter((bullet) => bullet.id !== target?.id)).toEqual(
			build.draft.experience[0]?.bullets.filter((bullet) => bullet.id !== target?.id),
		);
		expect(output.draft.headline).toBe(build.draft.headline);
		expect(output.draft.summary).toBe(build.draft.summary);
		expect(output.draft.skills).toEqual(build.draft.skills);
	});

	it("fails the run when a rewrite cites a fact it wasn't given", async () => {
		const target = build.long[0];
		writer.next = [
			reply({
				rewrites: [
					{
						bulletId: target?.id,
						text: "Rebuilt a made-up pipeline.",
						factIds: [...(target?.factIds ?? []), "f-unknown"],
					},
				],
			}),
		];
		const failure = await editor(context()).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(StepFailed);
		expect((failure as Error).message).toMatch(new RegExp(`^${EDITOR_BROKE_RULE} .*"f-unknown"`));
	});

	it.each([
		["a reply that isn't the JSON asked for", "The pages look fine to me."],
		["a reply without a page check", JSON.stringify({ rewrites: [] })],
		["a page check in another case", JSON.stringify({ visual: "Pass" })],
	])("throws, for the runner to ask again, on %s: no rule is broken", async (_name, text) => {
		writer.next = [answer(text)];
		const failure = await editor(context()).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(failure).not.toBeInstanceOf(StepFailed);
		expect((failure as Error).message).toMatch(new RegExp(`^${EDITOR_UNREADABLE.replace(".", "\\.")} `));
	});

	it.each([
		[
			"a rewrite that isn't a whole bullet",
			JSON.stringify({
				visual: "pass",
				rewrites: [{ bulletId: "b-1", text: "Made up.", factIds: ["f-1"], summary: "New summary." }],
			}),
		],
		[
			"a rewrite that drops a fact",
			JSON.stringify({ visual: "pass", rewrites: [{ bulletId: "b-1", text: "Made up.", factIds: [] }] }),
		],
		[
			"a rewrite with no text",
			JSON.stringify({ visual: "pass", rewrites: [{ bulletId: "b-1", text: " ", factIds: ["f-1"] }] }),
		],
		[
			"a rewrite with an em dash",
			JSON.stringify({
				visual: "pass",
				rewrites: [{ bulletId: "b-1", text: "Led it \u2014 well.", factIds: ["f-1"] }],
			}),
		],
		[
			"two project swaps",
			JSON.stringify({
				visual: "pass",
				swap: [
					{ out: "a", in: { id: "b", bullets: [] } },
					{ out: "c", in: { id: "d", bullets: [] } },
				],
			}),
		],
	])("fails the run on %s, saving nothing", async (_name, text) => {
		writer.next = [answer(text)];
		const failure = await editor(context()).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(StepFailed);
		expect((failure as Error).message.startsWith(EDITOR_BROKE_RULE)).toBe(true);
	});

	it("goes on when it read the pages as text, recording text whatever the reply says, and a failed page check too", async () => {
		writer.next = [reply({ visual: "fail", problems: ["page 2: the made-up awards sit alone"], seen: "images" })];
		const output = await run();
		expect(output).toMatchObject({
			visual: "fail",
			problems: ["page 2: the made-up awards sit alone"],
			seen: "text",
			changed: false,
		});
	});

	it("swaps one project for one written from facts", async () => {
		const [out] = build.draft.projects;
		writer.next = [
			reply({
				swap: {
					out: out?.id,
					in: {
						id: "p-harbor",
						name: "Harbor Tiles",
						bullets: [{ text: "Built Harbor Tiles, a made-up level editor plugin.", factIds: ["f-harbor"] }],
					},
					why: "Closer to the posting.",
				},
				projects: [{ name: "Harbor Tiles", onPage: true, why: "Level tools." }],
			}),
		];
		const output = await run();
		expect(output.swap).toMatchObject({ out: out?.id, in: { id: "p-harbor" } });
		expect(output.draft.projects[0]).toMatchObject({ id: "p-harbor", name: "Harbor Tiles" });
		expect(output.changed).toBe(true);
	});

	it("keeps the highest rated findings first, at most EDITOR_FINDINGS_MAX, and judges changed by the draft", async () => {
		const findings = [
			...Array.from({ length: EDITOR_FINDINGS_MAX }, (_, n) => ({
				rating: "low",
				bulletId: null,
				finding: `Low ${n}.`,
			})),
			{ rating: "high", bulletId: "b-1", finding: "Says a duty, not a result." },
			{ rating: "medium", bulletId: null, finding: "Vague." },
		];
		writer.next = [
			reply({
				findings,
				changed: true,
				requirements: [
					{ n: 0, onPage: "supported" },
					{ n: 9, onPage: "missing" },
				],
			}),
		];
		const output = await run();
		expect(output.findings).toHaveLength(EDITOR_FINDINGS_MAX);
		expect(output.findings.slice(0, 2).map((finding) => finding.rating)).toEqual(["high", "medium"]);
		expect(output.changed).toBe(false);
		expect(output.requirements).toEqual([{ n: 0, onPage: "supported" }]);
	});
});

describe("the editor step's AI-writing pass", () => {
	const fix = (texts: Record<string, string>) =>
		answer({ texts: Object.entries(texts).map(([id, text]) => ({ id, text, left: "" })) });
	const target = build.long[0];
	const stock = "Made-up result 0: leveraged a queue so nightly builds finished before the morning standup.";
	const plain = "Made-up result 0: used a queue so nightly builds finished before the morning standup.";
	const rewrites = [{ bulletId: target?.id, text: stock, factIds: target?.factIds }];
	/** `fit_draft`'s output with a bullet it added, which reads like AI. */
	const withAdded = (): FitOutput => {
		const draft = structuredClone(fit.draft);
		draft.experience[0]?.bullets.push({
			id: "fit-1",
			text: "Mentored two made-up junior developers, a pivotal role.",
			factIds: ["f-spare"],
		});
		return { ...fit, draft };
	};
	const step = async (fitted = fit) => {
		const result = (await editor({ ...context(), inputs: { ...context().inputs, fit_draft: fitted } })) as {
			output: EditorOutput;
			usage: unknown;
		};
		return result;
	};
	const bulletText = (output: EditorOutput, id: string | undefined) =>
		output.draft.experience[0]?.bullets.find((bullet) => bullet.id === id)?.text;

	it("fixes the rewrites, a swapped-in project's bullets and the bullets fit_draft added, in one call", async () => {
		const [out] = build.draft.projects;
		const swap = {
			out: out?.id,
			in: {
				id: "p-harbor",
				name: "Harbor Tiles",
				bullets: [
					{ text: "Built Harbor Tiles, a made-up level editor plugin.", factIds: ["f-harbor"] },
					{ text: "Harbor Tiles is a robust made-up plugin.", factIds: ["f-harbor"] },
				],
			},
			why: "Closer.",
		};
		writer.next = [
			reply({ rewrites, swap }),
			fix({
				[target?.id ?? ""]: plain,
				"swap-2": "Harbor Tiles is a made-up plugin.",
				"fit-1": "Mentored two made-up junior developers.",
			}),
		];
		const { output, usage } = await step(withAdded());
		expect(writer.prompts).toHaveLength(2);
		expect(asked()[1]?.texts).toMatchObject([{ id: target?.id }, { id: "swap-2" }, { id: "fit-1" }]);
		expect(bulletText(output, target?.id)).toBe(plain);
		expect(bulletText(output, "fit-1")).toBe("Mentored two made-up junior developers.");
		expect(output.draft.projects[0]?.bullets.map((bullet) => bullet.text)).toEqual([
			"Built Harbor Tiles, a made-up level editor plugin.",
			"Harbor Tiles is a made-up plugin.",
		]);
		expect(output.swap?.in.bullets[1]?.text).toBe("Harbor Tiles is a made-up plugin.");
		// The fix to the added bullet is one more rewrite, citing the bullet's own facts.
		expect(output.rewrites).toEqual([
			{ ...rewrites[0], text: plain },
			{ bulletId: "fit-1", text: "Mentored two made-up junior developers.", factIds: ["f-spare"] },
		]);
		expect(output.changed).toBe(true);
		expect(output.writing?.texts).toHaveLength(4);
		expect(output.operationIds).toHaveLength(2);
		expect(usage).toMatchObject({ totalTokens: 30 });
	});

	it("counts a fix to an added bullet as a change when the editor itself changed nothing", async () => {
		writer.next = [reply(), fix({ "fit-1": "Mentored two made-up junior developers." })];
		const { output } = await step(withAdded());
		expect(output).toMatchObject({ changed: true, rewrites: [{ bulletId: "fit-1" }] });
	});

	it("drops every fix and keeps the editor's own changes when the gate refuses them", async () => {
		// Markup is the gate's rule, not the pass's.
		writer.next = [
			reply({ rewrites }),
			fix({ [target?.id ?? ""]: `**${plain}**`, "fit-1": "Mentored two made-up junior developers." }),
		];
		const { output } = await step(withAdded());
		expect(bulletText(output, target?.id)).toBe(stock);
		expect(bulletText(output, "fit-1")).toBe("Mentored two made-up junior developers, a pivotal role.");
		expect(output.rewrites).toEqual(rewrites);
		expect(output.writing?.texts.map((text) => [text.changed, text.refusal?.split(":")[0]])).toEqual([
			[false, "the claim gate refused the step's fixes"],
			[false, "the claim gate refused the step's fixes"],
		]);
	});

	it("leaves the bullets the draft step wrote alone, and saves nothing when there was nothing to read", async () => {
		const draft = structuredClone(build.draft);
		const first = draft.experience[0]?.bullets[0];
		if (first) first.text = `Leveraged it. ${first.text}`;
		const inputs = { ...context().inputs, draft: { ...build.draftStep, draft }, fit_draft: { ...fit, draft } };
		writer.next = [reply()];
		const { output } = (await editor({ ...context(), inputs })) as { output: EditorOutput };
		expect(writer.prompts).toHaveLength(1);
		expect(output).not.toHaveProperty("writing");
	});

	it("keeps the editor's changes when the pass can't run", async () => {
		writer.next = [reply({ rewrites }), answer("Not JSON.")];
		const { output } = await step();
		expect(bulletText(output, target?.id)).toBe(stock);
		expect(output.writing?.error).toBe("the writer's reply couldn't be read");
	});
});
