import type { StepResult } from "../runs/procedure";
import type { NoteOutputs } from "./note";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { MockLanguageModelV4 } from "ai/test";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { checkerReply, fixture, fixtureBase } from "../../test-build";

// The build's steps after the draft, run in the procedure's order with each step given the outputs it reads, as the
// runner gives them: a made-up writer and editor, the real renderer, and the copy's writes recorded.

const writer = vi.hoisted(() => ({ next: [] as ((system: string) => unknown)[], systems: [] as string[] }));
const copy = vi.hoisted(() => ({ writes: [] as unknown[] }));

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
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: { model: string }) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					const check = checkerReply(input.model, options.prompt);
					if (check) return check as never;
					const system = (options.prompt.find((message) => message.role === "system")?.content ?? "") as string;
					writer.systems.push(system);
					const next = writer.next.shift();
					if (!next) throw new Error("The writer was asked more times than the test allows.");
					return next(system) as never;
				},
			}),
	),
}));
vi.mock("../resume/service", () => ({
	resumeService: {
		getById: vi.fn(async () => ({
			applicationId: "app-1",
			updatedAt: new Date(),
			aiOperationIds: [],
			data: copy.writes.at(-1) ?? fixtureBase(),
		})),
		update: vi.fn(async (input: { data: unknown }) => {
			copy.writes.push(input.data);
		}),
	},
}));
vi.mock("@reactive-resume/db/client", () => ({
	db: new Proxy({}, { get: () => () => Promise.reject(new Error("A step read the database.")) }),
}));

const { resumePackage } = await import("./procedure");
const { inputsFrom } = await import("../runs/procedure");
const { composeTargetingNote } = await import("./note");

const answer = (value: unknown) => () => ({
	content: [{ type: "text", text: JSON.stringify(value) }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
});

/**
 * Runs every step after the draft up to the review round in order, from setup's and the draft's outputs; the outputs
 * by key, and which ran. The review round saves its rows in the database: its real-database suite runs it.
 */
async function runAfterDraft(outputs: Map<string, unknown>) {
	const ran: string[] = [];
	const review = resumePackage.steps.findIndex((entry) => entry.key === "review_1");
	for (const step of resumePackage.steps.slice(0, review).filter((entry) => !outputs.has(entry.key))) {
		const result: StepResult = await step.run({
			lockRun: async () => async () => {},
			run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
			inputs: inputsFrom(step, outputs),
			input: null,
			signal: new AbortController().signal,
		});
		if (!("output" in result)) throw new Error(`${step.key} paused`);
		outputs.set(step.key, result.output);
		ran.push(step.key);
	}
	return ran;
}

const editorReply = (values: Record<string, unknown>) =>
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

beforeEach(() => {
	writer.next = [];
	writer.systems = [];
	copy.writes = [];
});

describe("the steps after the draft", () => {
	it("are the fits, the checks, the editor, round 1, triage, round 2 and the form's answers, each reading what it uses", () => {
		expect(resumePackage.steps.map((step) => [step.key, step.reads ?? []])).toEqual([
			["setup", []],
			["draft", ["setup"]],
			["fit_draft", ["setup", "draft"]],
			["mechanical_draft", ["setup", "fit_draft"]],
			["editor", ["setup", "draft", "fit_draft", "mechanical_draft"]],
			["fit_editor", ["setup", "draft", "fit_draft", "editor"]],
			["mechanical_editor", ["setup", "fit_editor"]],
			["review_1", ["setup", "draft", "fit_editor"]],
			["triage_1", ["setup", "draft", "fit_editor", "review_1"]],
			["fit_triage", ["setup", "draft", "fit_editor", "triage_1"]],
			["mechanical_triage", ["setup", "mechanical_editor", "triage_1", "fit_triage"]],
			["review_2", ["setup", "draft", "fit_editor", "review_1", "triage_1", "fit_triage"]],
			["answers", ["setup", "draft", "fit_editor", "triage_1", "fit_triage"]],
			["finish", resumePackage.steps.slice(0, -1).map((step) => step.key)],
		]);
	});

	it("write the editor's rewrite to the copy, fit and check it again, and put the editor pass in the note", async () => {
		const { setup, draftStep, long } = fixture(3);
		const target = long[0];
		const text =
			"Made-up result 0: rebuilt the fictional asset pipeline so the nightly build finished before the morning standup.";
		writer.next = [
			editorReply({
				rewrites: [{ bulletId: target?.id, text, factIds: target?.factIds }],
				findings: [{ rating: "high", bulletId: target?.id, finding: "Too long for what it says." }],
				changed: true,
			}),
		];
		const outputs = new Map<string, unknown>([
			["setup", setup],
			["draft", draftStep],
		]);

		const ran = await runAfterDraft(outputs);

		expect(ran).toEqual(["fit_draft", "mechanical_draft", "editor", "fit_editor", "mechanical_editor"]);
		// Only the editor asked a model: the draft fitted at once.
		expect(writer.systems).toHaveLength(1);
		expect(writer.systems[0]).toContain("You are the editor in a resume build.");
		// fit_editor wrote the rewrite to the copy and measured it again; mechanical_editor checked that copy.
		const written = copy.writes.at(-1) as ResumeData;
		expect(written.sections.experience.items[0]?.description).toContain(text);
		const fitEditor = outputs.get("fit_editor") as NonNullable<NoteOutputs["fit_editor"]>;
		expect(fitEditor).not.toBe(outputs.get("fit_draft"));
		expect(fitEditor.pageText.join("\n").replace(/\s+/g, " ")).toContain(text);
		expect(outputs.get("mechanical_editor")).toMatchObject({ gaps: expect.any(Array) });

		const note = composeTargetingNote(Object.fromEntries(outputs) as NoteOutputs);
		expect(note).toContain("## Mechanical checks");
		expect(note).toContain("## Page check");
		expect(note).toContain("## Editor pass");
		expect(note).toContain(`- "${target?.text}" now reads "${text}"`);
		expect(note).toContain(`| high | ${target?.text} | Too long for what it says. |`);
	}, 60_000);

	it("go on when the editor read the pages as text, and the note's page check says so", async () => {
		const { setup, draftStep } = fixture(3);
		writer.next = [editorReply({ seen: "text" })];
		const outputs = new Map<string, unknown>([
			["setup", setup],
			["draft", draftStep],
		]);

		const ran = await runAfterDraft(outputs);

		expect(ran).toHaveLength(5);
		// Nothing changed: fit_editor's output is fit_draft's, so nothing after it would go stale.
		expect(outputs.get("fit_editor")).toBe(outputs.get("fit_draft"));
		const note = composeTargetingNote(Object.fromEntries(outputs) as NoteOutputs);
		expect(note).toContain("**The pages were read as text.** Result: pass.");
		expect(note).toContain("The editor changed nothing.");
	}, 60_000);

	it("fit the editor's draft once more when its page check failed, before the review", async () => {
		const { setup, draftStep } = fixture(3);
		writer.next = [
			editorReply({ visual: "fail", problems: ["page 2: made-up awards alone at the foot"] }),
			answer({ moves: [] }),
		];
		const outputs = new Map<string, unknown>([
			["setup", setup],
			["draft", draftStep],
		]);

		await runAfterDraft(outputs);

		expect(writer.systems).toHaveLength(2);
		expect(writer.systems[1]).toContain("You fit a resume draft to its page target");
		expect(outputs.get("fit_editor")).toMatchObject({
			tries: 1,
			editorProblems: ["page 2: made-up awards alone at the foot"],
		});
		expect(composeTargetingNote(Object.fromEntries(outputs) as NoteOutputs)).toContain(
			"- page 2: made-up awards alone at the foot",
		);
	}, 60_000);

	it("stop at an editor rewrite the claim gate refuses: nothing after it runs, and the copy never holds it", async () => {
		const { setup, draftStep, long } = fixture(3);
		const target = long[0];
		const refused = "Rebuilt the made-up pipeline for 9000 studios.";
		writer.next = [
			editorReply({ rewrites: [{ bulletId: target?.id, text: refused, factIds: target?.factIds }], changed: true }),
		];
		const outputs = new Map<string, unknown>([
			["setup", setup],
			["draft", draftStep],
		]);

		await expect(runAfterDraft(outputs)).rejects.toThrow(
			/^The editor broke a rule: A number its facts don't state: 9000/,
		);
		expect([...outputs.keys()]).toEqual(["setup", "draft", "fit_draft", "mechanical_draft"]);
		expect(JSON.stringify(copy.writes)).not.toContain(refused);
	}, 60_000);
});
