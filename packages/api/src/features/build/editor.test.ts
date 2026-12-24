import type { StepContext } from "../runs/procedure";
import type { EditorOutput } from "./editor";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { checker, checkerReply, fixture, unsupported } from "../../test-build";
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
					const check = checkerReply(input.model, options.prompt);
					if (check) return check as never;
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

// The pages are really drawn, unless a test says otherwise.
vi.mock("../resume/page-images", async (original) => {
	const actual = await original<typeof import("../resume/page-images")>();
	return { rasterizePages: vi.fn(actual.rasterizePages) };
});

const { rasterizePages } = await import("../resume/page-images");
const { composeTargetingNote } = await import("./note");
const { fittedData } = await import("./reviewed-data");
const { editor, EDITOR_BROKE_RULE, EDITOR_UNREADABLE, markedPages } = await import("./editor");
const { EDITOR_FINDINGS_MAX, PAGE_IMAGE_SCALE, PAGE_IMAGES_MAX } = await import("./limits");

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
	checker.next = [];
	checker.asked = [];
	writer.next = [];
	writer.prompts = [];
});

describe("the editor step", () => {
	it("sends the pages' text with each page break marked, the measure and the draft's bullets by id", async () => {
		writer.next = [reply()];
		await run();
		const [message] = asked();
		expect(message?.pages).toBe(markedPages(fit.pageText));
		expect(message?.pages).toMatch(/^=== Page 1 of 2 ===\n[\s\S]+\n\n=== Page 2 of 2 ===\n/);
		expect(message?.images).toBe(true);
		expect(message?.measure).toMatchObject({ pageCount: 2, pageTarget: 2, pass: true });
		// Checks saved before `unnamed` say nothing is missing.
		expect(message?.mechanical).toEqual({ unnamed: [], gaps: ["kafka"], lexicalMisses: [] });
		expect(JSON.stringify(message?.draft)).toContain(`"id":"${build.long[0]?.id}"`);
		expect(message?.requirements).toEqual([expect.objectContaining({ n: 0, requirement: "Combat systems" })]);
	});

	it("sends the posting's words the writer called present that aren't on the page", async () => {
		const unnamed = [{ term: "logging and alerting", missing: ["alerting"], wording: "logs" }];
		writer.next = [reply()];
		const step = context();
		await editor({ ...step, inputs: { ...step.inputs, mechanical_draft: { ...mechanicalOutput, unnamed } } });
		expect(asked()[0]?.mechanical).toEqual({ unnamed, gaps: ["kafka"], lexicalMisses: [] });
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

	it("goes on after a failed page check", async () => {
		writer.next = [reply({ visual: "fail", problems: ["page 2: the made-up awards sit alone"] })];
		expect(await run()).toMatchObject({
			visual: "fail",
			problems: ["page 2: the made-up awards sit alone"],
			changed: false,
		});
	});

	describe("the page images", () => {
		/** Each call's user parts: the message's `images`, then the media type of every file. */
		const sent = () =>
			writer.prompts.map((prompt, index) => {
				const user = (prompt as { role: string; content: { mediaType?: string }[] }[]).find(
					({ role }) => role === "user",
				);
				return [asked()[index]?.images, ...(user?.content.slice(1).map((part) => part.mediaType) ?? [])];
			});
		const seen = (values = {}) => reply({ seen: "images", ...values });
		const refusal = () => {
			throw new APICallError({
				message: "Made-up refusal.",
				url: "https://provider.example.test",
				requestBodyValues: {},
				statusCode: 400,
			});
		};
		const pageCheck = (output: EditorOutput) =>
			composeTargetingNote({ setup: build.setup, draft: build.draftStep, fit_draft: fit, editor: output })
				.split("\n")
				.find((line) => line.startsWith("**The pages were"));

		it("follow the message, one per page, and the note says they were seen", async () => {
			writer.next = [seen()];
			const output = await run();
			expect(sent()).toEqual([[true, "image/png", "image/png"]]);
			expect(vi.mocked(rasterizePages).mock.lastCall?.[1]).toMatchObject({
				scale: PAGE_IMAGE_SCALE,
				maxPages: PAGE_IMAGES_MAX,
			});
			expect(output).toMatchObject({ seen: "images", seenImages: true });
			expect(pageCheck(output)).toBe("**The pages were seen as images.** Result: pass.");
		});

		it("were read as text when the reply says so, though they were sent", async () => {
			writer.next = [seen({ seen: "text" })];
			expect(await run()).toMatchObject({ seen: "text", seenImages: true });
		});

		it("are left out when the connection refuses them: the step finishes and the note says the text was read", async () => {
			writer.next = [refusal, seen()];
			const output = await run();
			expect(sent()).toEqual([[true, "image/png", "image/png"], [false]]);
			expect(output).toMatchObject({ visual: "pass", seen: "text", seenImages: false });
			expect(pageCheck(output)).toBe("**The pages were read as text.** Result: pass.");
		});

		it("aren't sent when the draft renders to another PDF than the fit measured", async () => {
			writer.next = [seen()];
			const inputs = { ...context().inputs, fit_draft: { ...fit, sha256: "0".repeat(64) } };
			const { output } = (await editor({ ...context(), inputs })) as { output: EditorOutput };
			expect(sent()).toEqual([[false]]);
			expect(output.seen).toBe("text");
			expect(output).not.toHaveProperty("seenImages");
		});

		it.each([
			["can't be drawn", () => vi.mocked(rasterizePages).mockRejectedValueOnce(new Error("Made-up drawing error."))],
			["are more than the most sent", () => vi.mocked(rasterizePages).mockResolvedValueOnce([])],
		])("aren't sent when they %s", async (_name, given) => {
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			given();
			writer.next = [seen()];
			const output = await run();
			expect(sent()).toEqual([[false]]);
			expect(output.seen).toBe("text");
			expect(output).not.toHaveProperty("seenImages");
			log.mockRestore();
		});

		it("don't hold up a stopped run", async () => {
			const stop = new AbortController();
			vi.mocked(rasterizePages).mockImplementationOnce(async () => {
				stop.abort(new Error("Stopped."));
				throw new Error("Made-up drawing error.");
			});
			await expect(editor({ ...context(), signal: stop.signal })).rejects.toThrow("Stopped.");
			expect(writer.prompts).toEqual([]);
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

	it("prints the project swapped in where the old one was", async () => {
		const [first, second, third] = build.draft.projects;
		// Another order than the base resume's.
		const draft = { ...fit.draft, projects: [third, first, second].flatMap((item) => item ?? []) };
		const bullets = [{ text: "Built Harbor Tiles, a made-up level editor plugin.", factIds: ["f-harbor"] }];
		const swap = { out: first?.id, in: { id: "p-harbor", name: "Harbor Tiles", bullets }, why: "Closer." };
		writer.next = [reply({ swap })];
		const inputs = { ...context().inputs, fit_draft: { ...fit, draft } };
		const { output } = (await editor({ ...context(), inputs })) as { output: EditorOutput };
		const { items } = fittedData(build.setup, output.draft, build.base.metadata).sections.projects;
		const named = (id: string | undefined) => build.base.sections.projects.items.find((item) => item.id === id)?.name;
		expect(items.map((item) => [item.name, item.hidden])).toEqual([
			[named(third?.id), false],
			["Harbor Tiles", false],
			[named(second?.id), false],
			[named(first?.id), true],
		]);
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

describe("the editor step's support check", () => {
	const [first, second] = build.long;
	const [out] = build.draft.projects;
	const rewriteOf = (bullet = first, text = "Rebuilt a made-up asset pipeline.") => ({
		bulletId: bullet?.id,
		text,
		factIds: bullet?.factIds,
	});
	const swap = {
		out: out?.id,
		in: {
			id: "p-harbor",
			name: "Harbor Tiles",
			bullets: [
				{ text: "Built Harbor Tiles, a made-up level editor plugin.", factIds: ["f-harbor"] },
				{ text: "Harbor Tiles won a made-up award.", factIds: ["f-harbor"] },
			],
		},
		why: "Closer.",
	};
	const said = {
		projects: [{ name: "Harbor Tiles", onPage: true, why: "Level tools." }],
		requirements: [{ n: 0, onPage: "supported" }],
	};
	const texts = (output: EditorOutput) => output.draft.experience[0]?.bullets.map((bullet) => bullet.text);

	it("reads the rewrites and a swapped-in project's bullets with only the facts they cite", async () => {
		writer.next = [reply({ rewrites: [rewriteOf()], swap, ...said })];
		const output = await run();
		expect(checker.asked).toHaveLength(1);
		const [request] = checker.asked;
		expect(request?.message.sentences.map(({ id, kind }) => [id, kind])).toEqual([
			[first?.id, "bullet"],
			["swap", "bullet"],
			["swap-2", "bullet"],
		]);
		expect(request?.message.facts.map((fact) => fact.id)).toEqual([first?.factIds[0], "f-harbor"]);
		expect(output).toMatchObject({ changed: true, swap: { out: out?.id }, ...said });
		expect(output.support).toMatchObject({ checked: 3, dropped: [], error: null });
		// The checker's request isn't a source of the resume's text.
		expect(output.operationIds).toHaveLength(1);
	});

	it("drops an unsupported rewrite, keeping the earlier bullet and the other changes", async () => {
		checker.next = [unsupported({ [first?.id ?? ""]: "The fact names no team" })];
		writer.next = [reply({ rewrites: [rewriteOf(), rewriteOf(second, "Rebuilt a made-up cooker.")], ...said })];
		const output = await run();
		expect(texts(output)).toContain(first?.text);
		expect(texts(output)).toContain("Rebuilt a made-up cooker.");
		expect(output.rewrites.map((rewrite) => rewrite.bulletId)).toEqual([second?.id]);
		expect(output.support?.dropped).toEqual([
			{ text: "Rebuilt a made-up asset pipeline.", why: "The fact names no team" },
		]);
		// What the editor said of the page with the dropped rewrite on it no longer holds.
		expect(output.requirements).toEqual([]);
	});

	it("sends a rewrite with the text it replaces, and a swapped-in project's bullets without one", async () => {
		writer.next = [reply({ rewrites: [rewriteOf()], swap })];
		await run();
		const [sent, ...added] = checker.asked[0]?.message.sentences ?? [];
		expect(sent).toMatchObject({ id: first?.id, text: "Rebuilt a made-up asset pipeline.", was: first?.text });
		expect(added).toHaveLength(2);
		for (const bullet of added) expect(bullet).not.toHaveProperty("was");
	});

	it("doesn't take a bullet sent back as it reads for a rewrite, so no reading of it is ignored", async () => {
		const same = { ...rewriteOf(first, `${first?.text} `), factIds: [...(first?.factIds ?? []), "f-spare"] };
		writer.next = [reply({ rewrites: [same, rewriteOf(second, "Rebuilt a made-up cooker.")] })];
		const output = await run();
		expect(checker.asked[0]?.message.sentences).toMatchObject([{ id: second?.id }]);
		expect(output.rewrites.map((rewrite) => rewrite.bulletId)).toEqual([second?.id]);
		expect(output.support).toMatchObject({ checked: 1, dropped: [] });
	});

	it("changes nothing when its only rewrite is unsupported, so the later steps skip", async () => {
		checker.next = [unsupported({ [first?.id ?? ""]: "No" })];
		writer.next = [reply({ rewrites: [rewriteOf()], changed: true })];
		const output = await run();
		expect(output).toMatchObject({ changed: false, rewrites: [] });
		expect(output.draft).toEqual(fit.draft);
	});

	it("undoes the whole swap for one unsupported bullet, and keeps the rewrites", async () => {
		checker.next = [unsupported({ "swap-2": "No award is recorded" })];
		writer.next = [reply({ rewrites: [rewriteOf()], swap, ...said })];
		const output = await run();
		expect(output.draft.projects).toEqual(fit.draft.projects);
		expect(output).toMatchObject({ changed: true, swap: null, projects: [], requirements: [] });
		expect(output.rewrites).toHaveLength(1);
		expect(output.support?.dropped).toEqual([
			{ text: "Harbor Tiles won a made-up award.", why: "No award is recorded" },
		]);
	});

	it("keeps none of its changes when the gate refuses what is left", async () => {
		// The projects section is at its word cap, so the longer rewrite only fits with the shorter one.
		const { setup } = build;
		const rules = setup.resumeRules;
		const words = (text: string) => text.split(/\s+/).length;
		const total = fit.draft.projects.flatMap((item) => item.bullets).reduce((sum, item) => sum + words(item.text), 0);
		const target = fit.draft.projects[0]?.bullets[0];
		const other = fit.draft.projects[1]?.bullets[0];
		const names = build.base.sections.projects.items.reduce(
			(sum, item) => sum + words(`${item.name} ${item.period}`),
			0,
		);
		const longer = `${other?.text} It was a made-up project of a made-up team.`;
		const inputs = {
			...context().inputs,
			setup: { ...setup, resumeRules: { ...rules, wordCaps: [{ section: "projects", words: total + names }] } },
		};
		checker.next = [unsupported({ [target?.id ?? ""]: "No" })];
		writer.next = [reply({ rewrites: [rewriteOf(target, "Made it."), rewriteOf(other, longer)] })];
		const { output } = (await editor({ ...context(), inputs })) as { output: EditorOutput };
		expect(output).toMatchObject({ changed: false, rewrites: [], draft: fit.draft });
		expect(output.support?.dropped).toEqual([
			{ text: "Made it.", why: "No" },
			{ text: longer, why: expect.stringMatching(/^the claim gate refused .*: projects has \d+ words/) },
		]);
	});

	it("reads the words the AI-writing pass left, its fix to a bullet fit_draft added included", async () => {
		const draft = structuredClone(fit.draft);
		const added = "Mentored two made-up junior developers, a pivotal role.";
		draft.experience[0]?.bullets.push({ id: "fit-1", text: added, factIds: ["f-spare"] });
		const text = "Mentored two made-up junior developers.";
		checker.next = [unsupported({ "fit-1": "No" })];
		writer.next = [reply(), answer({ texts: [{ id: "fit-1", text, left: "" }] })];
		const step = { ...context(), inputs: { ...context().inputs, fit_draft: { ...fit, draft } } };
		const { output } = (await editor(step)) as { output: EditorOutput };
		expect(checker.asked[0]?.message.sentences).toMatchObject([{ id: "fit-1", text }]);
		expect(texts(output)).toContain(added);
		expect(output.changed).toBe(false);
	});

	it("keeps its changes when the check can't run, and says why", async () => {
		checker.next = [() => "?", () => "?"];
		writer.next = [reply({ rewrites: [rewriteOf()], ...said })];
		const output = await run();
		expect(output).toMatchObject({ changed: true, rewrites: [rewriteOf()], ...said });
		expect(output.support).toMatchObject({ checked: 0, unchecked: 1, error: "the checker's reply couldn't be read" });
	});

	it("asks no one when it changed nothing", async () => {
		writer.next = [reply()];
		expect(await run()).not.toHaveProperty("support");
		expect(checker.asked).toEqual([]);
	});
});
