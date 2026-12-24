import type { StepResult } from "../runs/procedure";
import type { NoteOutputs } from "./note";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { ModelOverrides } from "@reactive-resume/schema/runs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { checkerReply, fixture, fixtureBase } from "../../test-build";

// The build's steps after the draft, run in the procedure's order with each step given the outputs it reads, as the
// runner gives them: a made-up writer and editor, the real renderer, and the copy's writes recorded.

const writer = vi.hoisted(() => ({
	next: [] as ((system: string) => unknown)[],
	systems: [] as string[],
	users: [] as string[],
	models: [] as string[],
}));
/** Every write to the copy, and the copy as setup made it when that isn't the fixture's base. */
const copy = vi.hoisted(() => ({ writes: [] as unknown[], made: null as unknown }));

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
					writer.models.push(input.model);
					const user = options.prompt.find((message) => message.role === "user")?.content[0];
					writer.users.push(user?.type === "text" ? user.text : "");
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
			data: copy.writes.at(-1) ?? copy.made ?? fixtureBase(),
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
const { baseTooLong, NO_FACTS } = await import("./errors");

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
	writer.users = [];
	writer.models = [];
	copy.writes = [];
	copy.made = null;
});

describe("the draft step, before it asks the writer", () => {
	const draftStep = resumePackage.steps.find((step) => step.key === "draft");
	const runDraft = (setup: ReturnType<typeof fixture>["setup"]) => {
		if (!draftStep) throw new Error("No draft step");
		return draftStep.run({
			lockRun: async () => async () => {},
			run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
			inputs: { setup },
			input: null,
			signal: new AbortController().signal,
		});
	};
	/** A build from the sample as a new account has it: laid out on three pages. */
	const fromSample = (pageTarget: number, merged = false) => {
		const base = structuredClone(sampleResumeData);
		base.picture.hidden = true;
		const { pages } = base.metadata.layout;
		if (merged)
			base.metadata.layout.pages = [
				{
					fullWidth: false,
					main: pages.flatMap((page) => page.main),
					sidebar: pages.flatMap((page) => page.sidebar),
				},
			];
		copy.made = base;
		return { ...fixture(0, base).setup, pageTarget, lengthFrom: "account" as const, baseName: "Set it to 9 pages" };
	};

	it("stops without facts, never asking the writer", async () => {
		const { setup } = fixture(3);
		await expect(runDraft({ ...setup, facts: [] })).rejects.toThrow(NO_FACTS);
		expect(NO_FACTS).toBe(
			"This build has no facts to write from. Add or import some in Career → Knowledge, or switch on the ones you have, then choose Start over.",
		);
		expect(writer.systems).toHaveLength(0);
		expect(copy.writes).toHaveLength(0);
	}, 60_000);

	it.each([1, 2])(
		"stops when the base can't reach a length of %i, never asking the writer",
		async (pageTarget) => {
			const failure = (await runDraft(fromSample(pageTarget)).catch((error: unknown) => error)) as Error;
			const message = baseTooLong({ pages: 3, target: pageTarget, from: "account", layoutPages: 3 });
			expect(message).toBe(
				`The resume this build starts from can't get shorter than 3 pages, and its length is set to ${pageTarget}. Set Resume length to 3 in Settings → Preferences, or shorten that resume, then choose Start over. Its layout has 3 pages: Design → Page → Pages and sections merges them.`,
			);
			expect(failure.message).toMatch(/ base resume "Set it to 9 pages"; length \(3 pages for a target of \d;/);
			expect(failure.message.startsWith(message)).toBe(true);
			expect(writer.systems).toHaveLength(0);
			expect(copy.writes).toHaveLength(0);
		},
		60_000,
	);

	it("leaves the layout out of the message when its pages aren't what's too many", async () => {
		await expect(runDraft({ ...fromSample(1, true), lengthFrom: "resume" })).rejects.toThrow(
			/^The resume this build starts from can't get shorter than 2 pages, and its length is set to 1\. Set Resume length to 2 in the base resume's Design → Page, or shorten that resume, then choose Start over\. base resume "/,
		);
		expect(writer.systems).toHaveLength(0);
	}, 60_000);

	it("counts the layout pages of the copy a rebuild reuses, which is what it renders", async () => {
		const setup = fromSample(1);
		setup.base = fromSample(1, true).base;
		copy.made = fromSample(1).base;
		await expect(runDraft(setup)).rejects.toThrow(" Its layout has 3 pages: ");
	}, 60_000);

	it("asks the writer once the length is the one the message named", async () => {
		await expect(runDraft(fromSample(3))).rejects.toThrow("The writer was asked more times than the test allows.");
		expect(writer.systems).toHaveLength(1);
	}, 60_000);

	it("tells the writer how much of the pages the parts it doesn't write take", async () => {
		const base = fixtureBase();
		base.metadata.template = "onyx";
		copy.made = base;
		await expect(runDraft(fixture(3, base).setup)).rejects.toThrow("The writer was asked");
		const { pagesTaken, pageTarget } = JSON.parse(writer.users[0] ?? "null");
		expect(pageTarget).toBe(2);
		// Without a bullet, a project or a skill, the sample's education, awards and the rest still take most of a page.
		expect(pagesTaken).toBeGreaterThan(0.3);
		expect(pagesTaken).toBeLessThan(1);
		expect(pagesTaken).toBe(Number(pagesTaken.toFixed(2)));
	}, 60_000);

	it("doesn't say so of two columns, where the longer one says nothing about the room in the other", async () => {
		await expect(runDraft(fixture(3).setup)).rejects.toThrow("The writer was asked");
		expect(JSON.parse(writer.users[0] ?? "null")).not.toHaveProperty("pagesTaken");
	}, 60_000);

	it("goes on to the writer when the check can't render the resume", async () => {
		const { setup } = fixture(3);
		copy.made = { metadata: { layout: null } };
		await expect(runDraft({ ...setup, pageTarget: 1 })).rejects.toThrow(
			"The writer was asked more times than the test allows.",
		);
		expect(writer.systems).toHaveLength(1);
		expect(JSON.parse(writer.users[0] ?? "null")).not.toHaveProperty("pagesTaken");
	}, 60_000);
});

describe("a run switched to another writer", () => {
	const connection = (id: string) => ({ id, label: `Connection ${id}`, model: `model-${id}` });
	const limited = () => {
		throw new APICallError({
			message: "Status 429",
			url: "https://provider.example.test/v1/chat",
			requestBodyValues: {},
			statusCode: 429,
			responseHeaders: { "retry-after": "60" },
			isRetryable: false,
		});
	};

	// Every connection is at its limit, so each step asks its whole list, in order, and then waits.
	it.each(["draft", "fit_draft", "editor", "fit_editor"])(
		"asks the chosen writer first at %s, then the ones the run started with",
		async (key) => {
			const { setup, draftStep } = fixture(key === "fit_draft" ? 5 : 3);
			setup.lineup = { ...setup.lineup, fallbacks: [connection("f1"), connection("c")] };
			const outputs = new Map<string, unknown>([["setup", setup]]);
			const runStep = async (step: string, modelOverrides: ModelOverrides | null) => {
				const definition = resumePackage.steps.find((entry) => entry.key === step);
				if (!definition) throw new Error(`No ${step} step`);
				return definition.run({
					lockRun: async () => async () => {},
					run: { id: "run-1", userId: "user-1", applicationId: "app-1", modelOverrides },
					inputs: inputsFrom(definition, outputs),
					input: null,
					signal: new AbortController().signal,
				});
			};
			if (key !== "draft") outputs.set("draft", draftStep);
			const before = ["fit_draft", "mechanical_draft", "editor"];
			for (const step of before.slice(0, { fit_editor: 3, editor: 2 }[key] ?? 0)) {
				writer.next = [editorReply({ visual: "fail", problems: ["page 2: a made-up problem"] })];
				const result = await runStep(step, null);
				if (!("output" in result)) throw new Error(`${step} paused`);
				outputs.set(step, result.output);
			}
			const asked = async (modelOverrides: ModelOverrides | null) => {
				writer.models = [];
				writer.next = [limited, limited, limited, limited];
				expect(await runStep(key, modelOverrides)).toEqual({
					pause: expect.objectContaining({ kind: "provider-limit" }),
				});
				return writer.models;
			};
			const lineup = structuredClone(setup.lineup);
			expect(await asked({ writer: connection("c") })).toEqual(["model-c", "model-w", "model-f1"]);
			expect(await asked({ writer: connection("x") })).toEqual(["model-x", "model-w", "model-f1", "model-c"]);
			expect(await asked(null)).toEqual(["model-w", "model-f1", "model-c"]);
			// A switched reviewer changes nothing for the writer, and setup's saved lineup never changes.
			expect(await asked({ reviewers: { A: connection("x") } })).toEqual(["model-w", "model-f1", "model-c"]);
			expect(setup.lineup).toEqual(lineup);
		},
		60_000,
	);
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

	it("tell the editor a short length is settled, keep it through its rewrite, and say so in the note", async () => {
		const { setup, draftStep, long } = fixture(3);
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
		const target = long[0];
		writer.next = [
			answer({ moves: [] }),
			answer({ moves: [] }),
			editorReply({
				rewrites: [{ bulletId: target?.id, text: `${target?.text} All made up.`, factIds: target?.factIds }],
				changed: true,
			}),
		];
		const outputs = new Map<string, unknown>([
			["setup", setup],
			["draft", draftStep],
		]);

		await runAfterDraft(outputs);

		// Two asks of fit_draft, then the editor: fit_editor starts from the settled length and asks nobody.
		expect(writer.systems).toHaveLength(3);
		const measured = JSON.parse(writer.users[2] ?? "{}") as { measure?: { pass: boolean; lengthAccepted: boolean } };
		expect(measured.measure).toMatchObject({ pass: false, lengthAccepted: true });
		expect(outputs.get("fit_editor")).toMatchObject({ lengthAccepted: true, tries: 0 });
		expect(composeTargetingNote(Object.fromEntries(outputs) as NoteOutputs)).toMatch(
			/^- \*\*Short of its length:\*\* 2 pages for a target of 2, the last page \d+% full\. /m,
		);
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
