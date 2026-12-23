import type { ApplicationForm, FormField } from "../boards/forms";
import type { AnswersOutput } from "./answers";
import type { SetupOutput } from "./draft";
import type { ModelOverrides } from "@reactive-resume/schema/runs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import fc from "fast-check";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { fixture } from "../../test-build";
import { BoardError } from "../boards/ats";

const writer = vi.hoisted(() => ({
	next: [] as ((signal?: AbortSignal) => unknown)[],
	asked: [] as { system: string; message: Record<string, unknown> }[],
	actions: [] as string[],
	models: [] as string[],
}));
const store = vi.hoisted(() => ({
	application: {} as Record<string, unknown>,
	limits: {} as Record<string, number>,
	read: undefined as undefined | ((url: string, signal: AbortSignal) => Promise<unknown>),
	urls: [] as string[],
}));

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
// Only the AI limits: reading anything else of the career, the application profile included, fails the test.
vi.mock("../career/service", () => ({
	careerService: { aiLimits: vi.fn(async () => ({ ...aiLimitsSchema.parse({}), ...store.limits })) },
}));
vi.mock("../boards/forms", async (original) => ({
	...(await original<typeof import("../boards/forms")>()),
	readApplicationForm: vi.fn(async (url: string, signal: AbortSignal) => {
		store.urls.push(url);
		return store.read?.(url, signal);
	}),
}));
vi.mock("@reactive-resume/db/client", () => ({
	db: { select: () => ({ from: () => ({ where: async () => [store.application] }) }) },
}));
// No test calls a provider: the writer is a mock model that answers what the test queued.
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: { model: string; usage: { action: string } }) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					writer.actions.push(input.usage.action);
					writer.models.push(input.model);
					const messages = options.prompt as { role: string; content: string | { text: string }[] }[];
					const said = (role: string) => {
						const content = messages.find((message) => message.role === role)?.content ?? "";
						return typeof content === "string" ? content : (content[0]?.text ?? "");
					};
					writer.asked.push({ system: said("system"), message: JSON.parse(said("user")) as Record<string, unknown> });
					const next = writer.next.shift();
					if (!next) throw new Error("The writer was asked more times than the test allows.");
					return (await next(options.abortSignal)) as never;
				},
			}),
	),
}));

const { answers, SUBMITTED } = await import("./answers");

const reply = (value: unknown) => () => ({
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
		isRetryable: false,
	});
};
type Drafted = { field: number; answer: string | string[]; factIds?: string[] };
const drafts = (drafted: Drafted[], left: { field: number; why: string }[] = []) =>
	reply({ answers: drafted.map((entry) => ({ factIds: [], ...entry })), left });

const field = (label: string, values: Partial<FormField> = {}): FormField => ({
	label,
	type: "short",
	required: true,
	options: [],
	section: "application",
	...values,
});
const essay = (label = "Tell us about a pipeline you built.") => field(label, { type: "long" });
const choice = (label = "Which engine do you use?", values: Partial<FormField> = {}) =>
	field(label, { type: "one", options: ["Unity", "Unreal Engine", "Another one"], ...values });
const formOf = (...fields: FormField[]): ApplicationForm => ({ ats: "greenhouse", fields });

const FACT = { id: "fact-1", text: "Cut the made-up nightly build from 90 to 12 minutes.", category: "accomplishment" };
const { setup: made } = fixture(0);
type Values = {
	setup?: Partial<SetupOutput>;
	fit_editor?: { pageText: string[] };
	fit_triage?: unknown;
	signal?: AbortSignal;
	modelOverrides?: ModelOverrides;
};
const step = ({ setup, signal, modelOverrides, ...inputs }: Values = {}) =>
	answers({
		lockRun: async () => async () => {},
		run: { id: "run-1", userId: "user-1", applicationId: "app-1", modelOverrides: modelOverrides ?? null },
		inputs: {
			setup: { ...made, facts: [{ ...FACT, group: null }], ...setup },
			fit_editor: { pageText: ["The edited resume. 7 made-up games."] },
			fit_triage: { skipped: "round 1's triage changed nothing" },
			...inputs,
		},
		input: null,
		signal: signal ?? new AbortController().signal,
	});
/** The step's output for a form and the writer's replies in order. */
async function run(form: ApplicationForm, replies: ((signal?: AbortSignal) => unknown)[], values?: Values) {
	store.read = async () => form;
	writer.next = replies;
	const result = await step(values);
	if (!("output" in result)) throw new Error("The step paused");
	expect(writer.next).toHaveLength(0);
	return result.output as AnswersOutput;
}
const pairs = (output: AnswersOutput) => output.answers.map(({ question, answer }) => [question, answer]);

beforeEach(() => {
	writer.next = [];
	writer.asked = [];
	writer.actions = [];
	writer.models = [];
	store.application = {
		status: "saved",
		activity: [],
		submittedAt: null,
		sentResumeVersionId: null,
		sentCoverLetterVersionId: null,
	};
	store.limits = {};
	store.read = undefined;
	store.urls = [];
});

describe("answers", () => {
	it("keeps an answer that fits a limit written with a thousands separator", async () => {
		const answer = "word ".repeat(280).trim();
		const output = await run(formOf(essay("Why us? (max 1,500 characters)")), [drafts([{ field: 1, answer }])]);
		expect(answer).toHaveLength(1399);
		expect(pairs(output)).toEqual([["Why us? (max 1,500 characters)", answer]]);
		expect(writer.asked[0]?.message.fields).toEqual([
			expect.objectContaining({ limit: { kind: "characters", max: 1500 } }),
		]);
	});

	it("drafts an essay and a choice, each with its question word for word, its facts and its request", async () => {
		const output = await run(formOf(field("First Name"), essay(), choice()), [
			drafts([
				{ field: 3, answer: "Unreal Engine" },
				{ field: 2, answer: "I cut the nightly build from 90 to 12 minutes.", factIds: ["fact-1"] },
			]),
		]);
		expect(output).toEqual({
			ats: "greenhouse",
			fields: 3,
			answers: [
				{
					id: expect.any(String),
					question: "Tell us about a pipeline you built.",
					answer: "I cut the nightly build from 90 to 12 minutes.",
					factIds: ["fact-1"],
					aiOperationIds: [expect.any(String)],
				},
				{
					id: expect.any(String),
					question: "Which engine do you use?",
					answer: "Unreal Engine",
					factIds: [],
					aiOperationIds: [expect.any(String)],
				},
			],
			left: [{ question: "First Name", why: "your contact details" }],
			writing: expect.objectContaining({ error: null }),
			writtenBy: [expect.objectContaining({ model: "model-w" })],
			reason: null,
		});
		// The workspace takes an answer only from a request recorded as one.
		expect(writer.actions).toEqual(["answer"]);
		expect(store.urls).toEqual([made.sourceUrl]);
	});

	describe("the message", () => {
		it("holds what the answers are written from, and nothing of the application profile", async () => {
			await run(
				formOf(essay("Why us? (max 50 words)"), choice()),
				[
					drafts([
						{ field: 1, answer: "The build farm." },
						{ field: 2, answer: "Unity" },
					]),
				],
				{
					setup: { card: { foundBy: "A made-up friend", source: "Made-up board", searchNotes: null, notes: "Ask." } },
				},
			);
			const { message } = writer.asked[0] ?? {};
			expect(message).toEqual({
				fields: [
					{
						field: 1,
						label: "Why us? (max 50 words)",
						type: "long",
						required: true,
						limit: { kind: "words", max: 50 },
					},
					{
						field: 2,
						label: "Which engine do you use?",
						type: "one",
						required: true,
						options: ["Unity", "Unreal Engine", "Another one"],
					},
				],
				resume: expect.stringContaining("The edited resume."),
				posting: { title: made.role, company: made.company, text: made.posting.text },
				facts: [FACT],
				stories: [],
				preferences: made.preferences,
				card: { foundBy: "A made-up friend", source: "Made-up board", notes: "Ask." },
				rules: { rejectedClaims: [], approvedWordings: [] },
			});
		});

		it("holds the resume as it was after triage when the fit ran again", async () => {
			await run(formOf(essay()), [drafts([], [{ field: 1, why: "No fact." }])], {
				fit_triage: { pageText: ["The revised resume."] },
			});
			expect(writer.asked[0]?.message.resume).toContain("The revised resume.");
			expect(writer.asked[0]?.message.resume).not.toContain("The edited resume.");
		});
	});

	describe("a field held back", () => {
		it("never reaches the writer, and the note says why", async () => {
			const held: [FormField, string][] = [
				[field("Full legal name"), "your contact details"],
				[field("Email Address"), "your contact details"],
				[field("Phone number (optional)", { required: false }), "your contact details"],
				[field("Resume/CV", { type: "file" }), "a file to upload"],
				[field("Gender", { type: "one", options: ["Woman", "Man"], section: "eeo" }), "voluntary self-identification"],
				[field("Cover Letter", { type: "long" }), "write the cover letter in this application"],
				[field("Cover Letter", { type: "file" }), "write the cover letter in this application"],
				[field("Cover Letter", { type: "file", required: false }), "the cover letter is optional"],
				[
					field("Country of birth of your engine", { type: "one", cut: true }),
					"its list of options couldn't be read in full",
				],
				[essay("W".repeat(2_001)), "the question is too long to save"],
			];
			const output = await run(formOf(...held.map(([entry]) => entry)), []);
			expect(output.left).toEqual(held.map(([{ label }, why]) => ({ question: label, why })));
			expect(output).toMatchObject({ answers: [], fields: held.length, reason: null });
			expect(writer.asked).toHaveLength(0);
		});

		it.each([
			[
				"your contact details",
				["Phone Number (with country code)", "Phone number including area code", "Confirm Email"],
			],
			[
				"your contact details",
				["Confirm your email address", "Best phone number to reach you", "Current phone number"],
			],
			[
				"your contact details",
				["Name (as it appears on your ID)", "Preferred Name / Nickname", "Name & email", "E-mail *"],
			],
			[
				"write the cover letter in this application",
				[
					"Cover Letter (max 300 words)",
					"Cover letter text",
					"Please share a cover letter",
					"Cover letter: up to 2,000 characters",
				],
			],
		])("is known in other words: %s", async (why, labels) => {
			const output = await run(formOf(...labels.map((label) => essay(label))), []);
			expect(output.left).toEqual(labels.map((question) => ({ question, why })));
		});

		it("is a question the form asks again, so the note counts no answer the Apply tab won't hold", async () => {
			const output = await run(formOf(essay("If yes, please explain"), essay("If yes,  please EXPLAIN ")), [
				drafts([{ field: 1, answer: "I did." }]),
			]);
			expect(output.answers).toHaveLength(1);
			expect(output.left).toEqual([
				{ question: "If yes,  please EXPLAIN ", why: expect.stringContaining("more than once") },
			]);
		});

		it("is only one that asks for the detail itself: a question about a name or a letter is answered", async () => {
			const asked = [
				essay("Name a project you are proud of."),
				essay("Name your best work"),
				essay("How do you use email with a remote team?"),
				essay("What would your cover letter say about our games?"),
			];
			await run(formOf(...asked), [
				drafts(
					[],
					[1, 2, 3, 4].map((number) => ({ field: number, why: "No fact." })),
				),
			]);
			expect(writer.asked[0]?.message.fields).toEqual(asked.map(({ label }) => expect.objectContaining({ label })));
		});

		it("stays left when the writer answers it anyway", async () => {
			const output = await run(formOf(field("Gender", { section: "eeo" }), choice()), [
				drafts([
					{ field: 1, answer: "Made up" },
					{ field: 2, answer: "Unity" },
				]),
			]);
			expect(pairs(output)).toEqual([["Which engine do you use?", "Unity"]]);
			expect(output.left).toEqual([{ question: "Gender", why: "voluntary self-identification" }]);
		});
	});

	describe("a refused answer", () => {
		const rules = resumeRulesSchema.parse({
			rejectedClaims: [{ match: "invented the engine", instead: "extended the engine" }],
		});
		const refusals: [string, FormField, Omit<Drafted, "field">, string][] = [
			["empty", essay(), { answer: "  " }, "it is empty"],
			["an option in other words", choice(), { answer: "unreal engine" }, "it isn't one of the offered options"],
			["no option chosen", choice(undefined, { type: "many" }), { answer: [] }, "it is empty"],
			[
				"one of several made up",
				choice(undefined, { type: "many" }),
				{ answer: ["Unity", "Godot"] },
				"offered options",
			],
			["two options where one fits", choice(), { answer: ["Unity", "Unreal Engine"] }, "more than one option"],
			["a fact that isn't there", essay(), { answer: "I did.", factIds: ["fact-9"] }, 'cites the fact "fact-9"'],
			["a rejected claim", essay(), { answer: "I invented the engine." }, "say instead: extended the engine"],
			["over the label's words", essay("Why? (max 3 words)"), { answer: "One two three four" }, "limit of 3 words"],
			[
				"over the label's characters",
				essay("Why? (max 10 characters)"),
				{ answer: "Eleven char" },
				"limit of 10 characters",
			],
			["over what the workspace holds", essay(), { answer: "word ".repeat(1_300) }, "it is over 6000 characters"],
			["a number of its own", essay(), { answer: "I cut it by 78 minutes.", factIds: ["fact-1"] }, "don't state: 78"],
			["a number of a fact it doesn't cite", essay(), { answer: "It took 90 minutes." }, "don't state: 90"],
			["the minimum base as a salary", field("Expected salary"), { answer: "$187,000" }, "no fact states the pay"],
			[
				"the minimum base in short, as a number the resume has",
				field("Desired pay"),
				{ answer: "$187k" },
				"no fact states the pay",
			],
			[
				"a pay range no fact is behind",
				choice("Expected compensation", { options: ["$150k to $200k", "More"] }),
				{ answer: "$150k to $200k" },
				"no fact states the pay",
			],
			["an em dash", essay(), { answer: "I built it \u2014 alone." }, "an em dash"],
			["a placeholder", essay(), { answer: "I built [project name]." }, "a placeholder"],
		];
		const setup = {
			resumeRules: rules,
			preferences: { ...made.preferences, minBase: { amount: 187_000, currency: "USD", period: "year" as const } },
		};

		it.each(refusals)("%s: goes back once with why, then is left for the user", async (_name, entry, bad, why) => {
			const good = choice("Which studio?", { options: ["North", "South"] });
			const output = await run(
				formOf(entry, good),
				[
					drafts([
						{ field: 1, ...bad },
						{ field: 2, answer: "North" },
					]),
					drafts([{ field: 1, ...bad }]),
				],
				{ setup, fit_editor: { pageText: ["Ran 187 made-up services."] } },
			);
			// Only the refused one goes back, with its answer and why.
			expect(writer.asked[1]?.message.fields).toEqual([expect.objectContaining({ field: 1, label: entry.label })]);
			expect(writer.asked[1]?.message.refused).toEqual([
				{ field: 1, answer: expect.any(String), why: expect.stringContaining(why) },
			]);
			expect(pairs(output)).toEqual([["Which studio?", "North"]]);
			expect(output.left).toEqual([{ question: entry.label, why: expect.stringContaining(why) }]);
			expect(output.left[0]?.why).toMatch(/^the build refused its answer: /);
			expect(output.writtenBy).toHaveLength(2);
		});

		it("is saved once the second ask puts it right", async () => {
			const output = await run(formOf(choice()), [
				drafts([{ field: 1, answer: "Unreal" }]),
				drafts([{ field: 1, answer: "Unreal Engine" }]),
			]);
			expect(pairs(output)).toEqual([["Which engine do you use?", "Unreal Engine"]]);
			expect(output.left).toEqual([]);
		});

		it("doesn't take the others with it when the second ask fails", async () => {
			for (const second of [failing(500), reply("Not JSON.")]) {
				const output = await run(formOf(choice(), essay()), [
					drafts([
						{ field: 1, answer: "Unity" },
						{ field: 2, answer: "I did it 5 times." },
					]),
					second,
				]);
				expect(pairs(output)).toEqual([["Which engine do you use?", "Unity"]]);
				expect(output).toMatchObject({ reason: null, left: [{ why: expect.stringContaining("don't state: 5") }] });
			}
		});
	});

	it("takes numbers from the facts cited, the resume, the question and the preferences", async () => {
		const output = await run(
			formOf(
				essay("Did you ship 3 games?"),
				essay("How many games?"),
				essay("How fast was it?"),
				field("What is your notice period?"),
			),
			[
				drafts([
					{ field: 1, answer: "Yes, all 3." },
					{ field: 2, answer: "It was 7." },
					{ field: 3, answer: "It took 12 minutes.", factIds: ["fact-1"] },
					{ field: 4, answer: "4 weeks" },
				]),
			],
			{ setup: { preferences: { ...made.preferences, noticeWeeks: 4 } } as Partial<SetupOutput> },
		);
		expect(output.answers).toHaveLength(4);
	});

	it("joins several choices one per line, and keeps the first ten facts of a longer list", async () => {
		const facts = Array.from({ length: 12 }, (_, n) => ({ ...FACT, id: `fact-${n}`, group: null }));
		const output = await run(
			formOf(choice(undefined, { type: "many" })),
			[drafts([{ field: 1, answer: ["Unity", "Unreal Engine", "Unity"], factIds: facts.map(({ id }) => id) }])],
			{ setup: { facts } },
		);
		expect(output.answers[0]).toMatchObject({
			answer: "Unity\nUnreal Engine",
			factIds: facts.slice(0, 10).map(({ id }) => id),
		});
	});

	it("saves no answer for a self-identification or file field, and no choice but the offered ones, whatever the writer says", async () => {
		const options = ["Yes", "No", "Not sure"];
		const anyField = fc.record({
			label: fc.constantFrom("Name", "Do you like games?", "Cover letter", "Describe a game", "Race"),
			type: fc.constantFrom<FormField["type"]>("short", "long", "one", "many", "file"),
			required: fc.boolean(),
			section: fc.constantFrom<FormField["section"]>("application", "location", "eeo"),
		});
		const said = fc.constantFrom("Yes", "yes", "No", "Maybe", "", "Yes\nNo");
		const anyAnswer = fc.record({
			field: fc.integer({ min: 0, max: 7 }),
			answer: fc.oneof(said, fc.array(said, { maxLength: 3 })),
		});
		await fc.assert(
			fc.asyncProperty(
				fc.array(anyField, { minLength: 1, maxLength: 6 }),
				fc.array(anyAnswer, { maxLength: 8 }),
				fc.array(anyAnswer, { maxLength: 8 }),
				async (rows, first, second) => {
					const fields = rows.map((row, index) => ({
						...row,
						label: `${row.label} ${"?".repeat(index + 1)}`,
						options: ["one", "many"].includes(row.type) ? options : [],
					}));
					store.read = async () => formOf(...fields);
					writer.next = [drafts(first), drafts(second)];
					const result = await step();
					const { answers: saved, left } = ("output" in result ? result.output : null) as AnswersOutput;
					for (const { question, answer } of saved) {
						const from = fields.find(({ label }) => label === question);
						expect(from?.section).not.toBe("eeo");
						expect(from?.type).not.toBe("file");
						const chosen = answer.split("\n");
						if (from?.options.length) expect(chosen.every((part) => options.includes(part))).toBe(true);
						if (from?.type === "one") expect(chosen).toHaveLength(1);
					}
					// Every field is either answered or left, never both and never lost.
					expect([...saved, ...left].map(({ question }) => question).sort()).toEqual(
						fields.map(({ label }) => label).sort(),
					);
				},
			),
			{ numRuns: 60 },
		);
	});

	describe("without a form", () => {
		const board = (reason: ConstructorParameters<typeof BoardError>[0]) => async () => {
			throw new BoardError(reason);
		};
		it.each<[string, null | undefined, () => Promise<ApplicationForm | null>]>([
			["the application has no link", null, async () => null],
			["this site's form can't be read", undefined, async () => null],
			["this site's form can't be read", undefined, board("malformed")],
			["this site's form can't be read", undefined, async () => formOf()],
			["the posting's form is gone", undefined, board("not-found")],
			["the site didn't answer", undefined, board("unreachable")],
		])("finishes without a model call and says %s", async (reason, sourceUrl, read) => {
			store.read = read;
			const result = await step(sourceUrl === null ? { setup: { sourceUrl } } : {});
			expect(result).toEqual({
				output: { ats: null, fields: 0, answers: [], left: [], writtenBy: [], reason },
			});
			expect(writer.asked).toHaveLength(0);
		});

		it("gives the site the account's board limit, and stops with the run", async () => {
			store.limits = { boardFetchTimeoutSeconds: 7 };
			const timeout = vi.spyOn(AbortSignal, "timeout");
			await run(formOf(field("Email")), []);
			expect(timeout).toHaveBeenCalledWith(7_000);
			timeout.mockRestore();
			const stop = new AbortController();
			store.read = async (_url, signal) => {
				stop.abort(new Error("Stopped"));
				signal.throwIfAborted();
			};
			await expect(step({ signal: stop.signal })).rejects.toThrow("Stopped");
		});
	});

	it("skips an application that was already submitted: no form read, no model called", async () => {
		store.application = { ...store.application, submittedAt: new Date() };
		expect(await step()).toEqual({ output: { skipped: SUBMITTED } });
		expect([store.urls, writer.asked]).toEqual([[], []]);
	});

	describe("the writer's reply", () => {
		it("that can't be read goes back once, then leaves the build without answers", async () => {
			const output = await run(formOf(field("Email"), choice()), [reply("Not JSON."), reply("Still not.")]);
			expect(writer.asked[1]?.message.refused).toEqual([{ why: expect.any(String), text: expect.any(String) }]);
			expect(output).toMatchObject({ fields: 2, answers: [], left: [], reason: "the answers could not be read" });
		});

		it("is used when only the second can be read", async () => {
			const output = await run(formOf(choice()), [reply("Not JSON."), drafts([{ field: 1, answer: "Unity" }])]);
			expect(pairs(output)).toEqual([["Which engine do you use?", "Unity"]]);
		});

		it("takes a question off the list when the second answers what the first left", async () => {
			const output = await run(formOf(choice(), essay()), [
				drafts([{ field: 1, answer: "Godot" }], [{ field: 2, why: "No fact says." }]),
				drafts([
					{ field: 1, answer: "Unity" },
					{ field: 2, answer: "I built the made-up nightly build." },
				]),
			]);
			expect(pairs(output)).toEqual([
				["Which engine do you use?", "Unity"],
				["Tell us about a pipeline you built.", "I built the made-up nightly build."],
			]);
			expect(output.left).toEqual([]);
		});

		it("keeps a question on the list when the second's answer to it can't be used", async () => {
			const output = await run(formOf(choice(), essay()), [
				drafts([{ field: 1, answer: "Godot" }], [{ field: 2, why: "No fact says." }]),
				drafts([
					{ field: 1, answer: "Unity" },
					{ field: 2, answer: "I built 41 made-up builds." },
				]),
			]);
			expect(pairs(output)).toEqual([["Which engine do you use?", "Unity"]]);
			expect(output.left).toEqual([{ question: "Tell us about a pipeline you built.", why: "No fact says." }]);
		});

		it("that never comes leaves the build without answers and says why, never in the provider's words", async () => {
			const output = await run(formOf(choice()), [failing(500)]);
			expect(output).toMatchObject({ answers: [], reason: expect.any(String) });
			expect(output.reason).not.toContain("made-up echo");
		});

		it("that fails without a status names the connection to check, not a retry of the finished build", async () => {
			const cut = () => {
				throw new APICallError({
					message: "a made-up echo of the prompt",
					url: "https://provider.example.test/v1/chat",
					requestBodyValues: {},
					isRetryable: false,
				});
			};
			expect((await run(formOf(choice()), [cut])).reason).toBe(
				"The AI request failed. Check this connection in Settings → AI.",
			);
			expect((await run(formOf(choice()), [failing(503)])).reason).toBe("Status 503");
		});

		it("goes to the writer the run was switched to first, then to the one it started with", async () => {
			store.read = async () => formOf(essay());
			writer.next = [failing(429), failing(429)];
			const modelOverrides = { writer: { id: "c", label: "Connection c", model: "model-c" } };
			expect(await step({ modelOverrides })).toEqual({ pause: expect.objectContaining({ kind: "provider-limit" }) });
			expect(writer.models).toEqual(["model-c", "model-w"]);
		});

		it("says the chosen connection is gone, without naming buttons a finished build doesn't have", async () => {
			const { aiProvidersService } = await import("../ai-providers/service");
			vi.mocked(aiProvidersService.getRunnableById).mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
			const modelOverrides = { writer: { id: "c", label: "Connection c", model: "model-c" } };
			const output = await run(formOf(essay()), [], { modelOverrides });
			expect(output).toMatchObject({
				answers: [],
				reason: "the AI connection chosen for this build is no longer available",
			});
			expect(writer.models).toEqual([]);
		});

		it("that hits every connection's limit pauses the step", async () => {
			store.read = async () => formOf(choice());
			writer.next = [failing(429)];
			expect(await step()).toEqual({ pause: expect.objectContaining({ kind: "provider-limit" }) });
		});

		it("that leaves a field out says so in the list", async () => {
			const output = await run(formOf(choice(), essay(), field("Will you relocate?")), [
				drafts([{ field: 1, answer: "Unity" }], [{ field: 3, why: "No fact says." }]),
			]);
			expect(output.left).toEqual([
				{ question: "Tell us about a pipeline you built.", why: "the writer sent no answer for it" },
				{ question: "Will you relocate?", why: "No fact says." },
			]);
		});
	});

	describe("the AI-writing pass", () => {
		const slop = "I leverage robust tooling to delve into the build. It took 12 minutes.";
		const fixed = "I use solid tooling to look into the build. It took 12 minutes.";
		const answered = drafts([{ field: 1, answer: slop, factIds: ["fact-1"] }]);
		/** The pass's reply giving the one long answer this text: the answer's id is in its request. */
		const fix = (text: string) => (): unknown => {
			const [sent]: { id: string }[] = (writer.asked.at(-1)?.message.texts ?? []) as { id: string }[];
			return reply({ texts: [{ id: sent?.id, text, left: "" }] })();
		};

		it("fixes a long answer, is recorded as an answer and names its request on it", async () => {
			const output = await run(formOf(essay()), [answered, fix(fixed)]);
			expect(pairs(output)).toEqual([["Tell us about a pipeline you built.", fixed]]);
			expect(writer.actions).toEqual(["answer", "answer"]);
			expect(output.answers[0]?.aiOperationIds).toHaveLength(2);
		});

		it("keeps the earlier text when the fix breaks a check of the answers", async () => {
			for (const [label, bad] of [
				["Tell us about a pipeline you built.", `${fixed} It has [a placeholder].`],
				["Describe it. (max 14 words)", `${fixed} It was a very good build in the end.`],
			] as const) {
				const output = await run(formOf(essay(label)), [answered, fix(bad)]);
				expect(output.answers[0]?.answer).toBe(slop);
				expect(output.writing?.texts[0]).toMatchObject({ changed: false, refusal: expect.any(String) });
			}
		});

		it("keeps the earlier text when the fix makes a rejected claim, which the pass itself doesn't look for", async () => {
			const resumeRules = resumeRulesSchema.parse({ rejectedClaims: [{ match: "solid tooling" }] });
			const output = await run(formOf(essay()), [answered, fix(fixed)], { setup: { resumeRules } });
			expect(output.answers[0]).toMatchObject({ answer: slop, aiOperationIds: [expect.any(String)] });
			expect(output.writing?.texts[0]?.refusal).toContain('the rejected claim "solid tooling"');
		});

		it("leaves short answers and choices alone", async () => {
			await run(formOf(field("What do you use?")), [answered]);
			expect(writer.asked).toHaveLength(1);
		});
	});
});
