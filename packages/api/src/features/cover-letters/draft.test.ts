import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fc from "fast-check";
import { letterCheckMarker } from "@reactive-resume/ai/prompts";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";

const service = vi.hoisted(() => ({
	limits: {} as Record<string, number>,
	getById: vi.fn(),
	getDefaultRunnable: vi.fn(),
	authorize: vi.fn(async () => undefined),
	getModel: vi.fn((_input: unknown) => ({ modelId: "mock" })),
	streamText: vi.fn(),
	generateText: vi.fn(),
	resumeRules: vi.fn(),
}));

vi.mock("../ai-providers/service", () => ({
	aiProvidersService: {
		getDefaultRunnable: service.getDefaultRunnable,
		authorize: service.authorize,
	},
}));
vi.mock("../career/service", async () => ({
	careerService: {
		aiLimits: async () => ({
			...(await import("@reactive-resume/schema/career")).aiLimitsSchema.parse({}),
			...service.limits,
		}),
		resumeRules: service.resumeRules,
	},
}));
vi.mock("../ai/service", () => ({ getModel: service.getModel }));
vi.mock("./service", () => ({ coverLetterService: { getById: service.getById } }));
vi.mock("../resume/service", () => ({ resumeService: { getById: service.getById } }));
vi.mock("../applications/service", () => ({
	applicationService: { getById: service.getById },
	assertApplicationVersion: vi.fn(),
}));
vi.mock("../documents/ownership", () => ({ assertDocumentVersion: vi.fn() }));
vi.mock("@reactive-resume/resume/markdown", () => ({ buildMarkdown: vi.fn(() => "resume markdown") }));
vi.mock("ai", async (original) => ({
	...(await original<typeof import("ai")>()),
	streamText: service.streamText,
	generateText: service.generateText,
}));

const { collectLetterDraft, draftLetterBody } = await import("./draft");

const streams = (...chunks: string[]) =>
	service.streamText.mockImplementation(() => ({
		stream: (async function* () {
			for (const text of chunks) yield { type: "text-delta", text };
			yield { type: "finish", finishReason: "stop" };
		})(),
	}));
const replies = (texts: Record<string, string>) =>
	service.generateText.mockResolvedValue({
		text: JSON.stringify({ texts: Object.entries(texts).map(([id, text]) => ({ id, text, left: "" })) }),
	});
/** Settles when its request is aborted, as the SDK does. */
const hangs = () =>
	service.generateText.mockImplementation(
		({ abortSignal }: { abortSignal: AbortSignal }) =>
			new Promise((_, reject) =>
				abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true }),
			),
	);

beforeEach(() => {
	vi.clearAllMocks();
	service.limits = {};
	service.generateText.mockReset().mockRejectedValue(new Error("No fix was expected."));
	service.resumeRules.mockResolvedValue(resumeRulesSchema.parse({}));
	service.getById.mockImplementation(async ({ id }: { id: string }) => {
		if (id === "letter")
			return {
				id: "letter",
				sourceResumeId: "resume",
				sourceApplicationId: null,
				style: { metadata: { page: { locale: "en-US" } } },
			};
		return { id: "resume", data: {} };
	});
	service.getDefaultRunnable.mockResolvedValue({
		id: "provider-1",
		label: "OpenAI",
		provider: "openai",
		model: "main-model",
		fastModel: "fast-model",
		capableModel: "capable-model",
		apiKey: "secret",
		baseURL: "",
	});
	service.streamText.mockReturnValue({ stream: (async function* () {})() });
});

describe("letter drafts", () => {
	it("keeps legacy text streams and emits an opted-in operation before any partial text", async () => {
		service.streamText.mockImplementation(() => ({
			stream: (async function* () {
				yield { type: "text-delta", text: "Partial draft" };
			})(),
		}));
		const old = await draftLetterBody({ id: "letter", userId: "user-1", variant: "draft" });
		expect(await Array.fromAsync(old)).toEqual(["Partial draft"]);
		const next = await draftLetterBody({ id: "letter", userId: "user-1", variant: "draft", includeProvenance: true });
		const usage = service.getModel.mock.calls.at(-1)?.[0] as unknown as { usage: { operationId: string } };
		expect((await next.next()).value).toEqual({ aiOperationId: usage.usage.operationId });
		expect((await next.next()).value).toBe("Partial draft");
	});
	it("uses the capable model while the main model stays the single-model default", async () => {
		const draft = await draftLetterBody({ id: "letter", userId: "user-1", variant: "draft" });
		await draft.next();

		expect(service.getModel).toHaveBeenCalledWith(expect.objectContaining({ model: "capable-model" }));
	});

	it("falls back to the main model when no capable model is set", async () => {
		service.getDefaultRunnable.mockResolvedValue({
			id: "provider-1",
			label: "OpenAI",
			provider: "openai",
			model: "main-model",
			fastModel: null,
			capableModel: null,
			apiKey: "secret",
			baseURL: "",
		});

		const draft = await draftLetterBody({ id: "letter", userId: "user-1", variant: "draft" });
		await draft.next();

		expect(service.getModel).toHaveBeenCalledWith(expect.objectContaining({ model: "main-model" }));
	});
});

describe("the wording pass over a finished letter", () => {
	const opening = "I'd like to join as an engineer.";
	const stock = "I spearheaded 3 launches and leveraged Kafka to cut costs by 40%.";
	const plain = "I led 3 launches and used Kafka to cut costs by 40%.";
	const closing = "I'd be glad to talk.";
	const letter = `${opening}\n\n${stock}\n\n${closing}`;
	const draft = (values: { includeRewrite?: boolean; signal?: AbortSignal } = {}) =>
		draftLetterBody({ id: "letter", userId: "user-1", variant: "draft", ...values });

	it("ends with the whole new body when it changed, asked of the draft's own model", async () => {
		streams(letter.slice(0, 40), letter.slice(40));
		replies({ p2: plain });
		const events = await Array.fromAsync(await draft({ includeRewrite: true }));
		expect(events).toEqual([
			letter.slice(0, 40),
			letter.slice(40),
			{ rewrite: `${opening}\n\n${plain}\n\n${closing}` },
		]);
		expect(service.generateText).toHaveBeenCalledTimes(1);
		// One model, made once: the fix is recorded under the draft's action and operation.
		expect(service.getModel).toHaveBeenCalledTimes(1);
		expect(service.generateText.mock.calls[0]?.[0].model).toBe(service.streamText.mock.calls[0]?.[0].model);
	});

	it("makes no second call and sends today's stream without includeRewrite", async () => {
		streams(letter);
		expect(await Array.fromAsync(await draft())).toEqual([letter]);
		expect(service.generateText).not.toHaveBeenCalled();
		expect(service.resumeRules).not.toHaveBeenCalled();
	});

	it("sends no last event for a clean letter, and asks no model", async () => {
		streams(opening, `\n\n${closing}`);
		expect(await Array.fromAsync(await draft({ includeRewrite: true }))).toEqual([opening, `\n\n${closing}`]);
		expect(service.generateText).not.toHaveBeenCalled();
	});

	it("keeps the draft, with no error, when the fix fails or the request's time limit is reached during it", async () => {
		streams(letter);
		service.generateText.mockRejectedValue(new Error("Provider down"));
		expect(await Array.fromAsync(await draft({ includeRewrite: true }))).toEqual([letter]);
		hangs();
		service.limits = { requestTimeoutSeconds: 0.05 };
		expect(await Array.fromAsync(await draft({ includeRewrite: true }))).toEqual([letter]);
		expect(service.generateText).toHaveBeenCalledTimes(2);
	});

	it("keeps the draft when the caller's own time limit is reached during the fix", async () => {
		streams(letter);
		hangs();
		const events = await Array.fromAsync(await draft({ includeRewrite: true, signal: AbortSignal.timeout(50) }));
		expect(events).toEqual([letter]);
	});

	it("ends quietly after the draft when the user stops during the fix", async () => {
		streams(letter);
		hangs();
		const controller = new AbortController();
		const stream = await draft({ includeRewrite: true, signal: controller.signal });
		expect((await stream.next()).value).toBe(letter);
		const last = stream.next();
		await vi.waitFor(() => expect(service.generateText).toHaveBeenCalled());
		controller.abort();
		expect(await last).toEqual({ done: true, value: undefined });
	});

	it("fails, rather than ending as if complete, when a time limit cuts the draft itself", async () => {
		service.streamText.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => ({
			stream: (async function* () {
				yield { type: "text-delta", text: "Half a let" };
				await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
			})(),
		}));
		const callers = await draft({ includeRewrite: true, signal: AbortSignal.timeout(50) });
		await expect(Array.fromAsync(callers)).rejects.toMatchObject({ name: "TimeoutError" });
		service.limits = { requestTimeoutSeconds: 0.05 };
		await expect(Array.fromAsync(await draft({ includeRewrite: true }))).rejects.toMatchObject({
			code: "GATEWAY_TIMEOUT",
		});
		expect(service.generateText).not.toHaveBeenCalled();
	});
});

describe("the note on what to check", () => {
	type Cut = "provider" | "connection" | "limit" | "output cap" | "early end";
	const body = "I'd like to join as an engineer.\n\nI'd be glad to talk.";
	const note = "The resume only lists Kafka. Check that you used it.";
	const reply = `${body}\n\n${letterCheckMarker} ${note}`;
	const draft = (values: Partial<Parameters<typeof draftLetterBody>[0]> = {}) =>
		draftLetterBody({ id: "letter", userId: "user-1", variant: "draft", ...values } as never);
	const cutAt = (at: number, by: Cut) =>
		service.streamText.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => ({
			stream: (async function* () {
				yield { type: "text-delta", text: reply.slice(0, at) };
				if (by === "provider") yield { type: "error", error: new Error("Provider down") };
				if (by === "connection") throw new TypeError("terminated");
				if (by === "output cap") yield { type: "finish", finishReason: "length" };
				if (by === "limit")
					await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
			})(),
		}));

	/** The connection closes without an error, and without saying the reply is finished. */
	const endsEarly = (...parts: string[]) =>
		service.streamText.mockImplementation(() => ({
			stream: (async function* () {
				for (const text of parts) yield { type: "text-delta", text };
			})(),
		}));

	it("never lets the marker or the note into the letter, however the reply is split or cut", async () => {
		// Pieces that look like the marker's beginning, and spaces that could be the ones before it.
		const piece = fc.oneof(
			fc.constantFrom("<", "<<", "CHECK>>>", " ", "\n\n", "\n- ", "\n**", "---", "é", "👍"),
			fc.string({ maxLength: 12 }),
		);
		const texts = fc
			.array(piece, { maxLength: 12 })
			.map((pieces) => `Dear reader${pieces.join("")}.`)
			.filter((text) => !text.includes("<<<"));
		await fc.assert(
			fc.asyncProperty(
				texts,
				fc.constantFrom("", " ", "\n", "\n\n", " \n\n "),
				fc.string({ maxLength: 60 }).map((text) => `Check ${text.replaceAll("<", "")}.`),
				fc.array(fc.nat(200), { maxLength: 12 }),
				fc.option(fc.nat(200), { nil: undefined }),
				async (letter, gap, said, splits, cut) => {
					const whole = `${letter}${gap}${letterCheckMarker} ${said}`;
					const sent = whole.slice(0, cut);
					const points = [0, ...splits.map((at) => at % (sent.length + 1)).sort((a, b) => a - b), sent.length];
					const parts = points.slice(1).map((end, index) => sent.slice(points[index], end));
					if (cut === undefined) streams(...parts);
					else endsEarly(...parts);
					const events = await Array.fromAsync(await draft({ includeNote: true }));
					const text = events.filter((event) => typeof event === "string").join("");
					if (sent.length >= letter.length) expect(text).toBe(letter);
					else expect(letter.startsWith(text)).toBe(true);
					const notes = events.filter((event) => typeof event !== "string");
					expect(notes).toEqual(cut === undefined ? [{ note: said }] : []);

					const older = await Array.fromAsync(await draft());
					expect(older.every((event) => typeof event === "string")).toBe(true);
					expect(older.join("")).toBe(text);
				},
			),
			{ numRuns: 300 },
		);
	});

	it("sends an older client the body only", async () => {
		streams(
			...Array.from({ length: Math.ceil(reply.length / 7) }, (_, index) => reply.slice(index * 7, index * 7 + 7)),
		);
		const events = await Array.fromAsync(await draft());
		expect(events.every((event) => typeof event === "string")).toBe(true);
		expect(events.join("")).toBe(body);
		expect(JSON.stringify(service.streamText.mock.calls)).not.toContain("The check line's language");
	});

	it("asks for the note in the user's language, the letter staying in its own", async () => {
		streams(reply);
		await Array.fromAsync(await draft({ includeNote: true, noteLocale: "ro-RO" }));
		const asked = JSON.stringify(service.streamText.mock.calls);
		expect(asked).toContain("Write in en-US.");
		expect(asked).toContain("Write the check line, if any, in ro-RO.");
	});

	it("gives the wording pass the body alone, and sends the note last", async () => {
		const stock = "I spearheaded 3 launches and leveraged Kafka to cut costs by 40%.";
		const plain = "I led 3 launches and used Kafka to cut costs by 40%.";
		streams(`${stock}\n\n${letterCheckMarker} ${note}`);
		replies({ p0: plain });
		const events = await Array.fromAsync(await draft({ includeRewrite: true, includeNote: true }));
		expect(events).toEqual([stock, { rewrite: plain }, { note }]);
		const asked = JSON.stringify(service.generateText.mock.calls);
		expect(asked).not.toContain(note);
		expect(asked).not.toContain(letterCheckMarker);
	});

	it("changes nothing for a reply without one", async () => {
		streams(body);
		expect(await Array.fromAsync(await draft({ includeRewrite: true, includeNote: true }))).toEqual([body]);
		streams(`${body}\n\n${letterCheckMarker} `);
		expect((await Array.fromAsync(await draft({ includeNote: true }))).join("|")).toBe(body);
	});

	it.each<Cut>(["provider", "connection", "limit", "output cap", "early end"])(
		"keeps the whole letter, without its note, when the %s cuts the note",
		async (by) => {
			service.limits = { requestTimeoutSeconds: 0.05 };
			cutAt(reply.length - 10, by);
			expect(await Array.fromAsync(await draft({ includeRewrite: true, includeNote: true }))).toEqual([body]);
		},
	);

	it.each<Cut>(["provider", "connection", "limit"])(
		"still fails when the %s cuts the reply before the marker is clear, showing none of it",
		async (by) => {
			service.limits = { requestTimeoutSeconds: 0.05 };
			cutAt(reply.indexOf(letterCheckMarker) + 2, by);
			const events: unknown[] = [];
			await expect(
				(async () => {
					for await (const event of await draft({ includeNote: true })) events.push(event);
				})(),
			).rejects.toMatchObject({ code: by === "limit" ? "GATEWAY_TIMEOUT" : "BAD_GATEWAY" });
			expect(events).toEqual([body]);
		},
	);

	it.each([
		`<<<CHECK_START>>> ${note} <<<CHECK_END>>>`,
		`<<<Check>>> ${note}`,
		`<<<CHECK>> ${note}`,
		`<<< CHECK >>> ${note}`,
		`<<<CHECK ${note}`,
		`<<<CHECK>>>: ${note}`,
		`**<<<CHECK>>>** ${note}`,
		`**<<<CHECK>>> ${note}**`,
		`- <<<CHECK>>> ${note}`,
		`---\n\n<<<CHECK>>> ${note}`,
		`\`<<<CHECK>>>\` ${note}`,
	])("still ends the letter when the model writes %j", async (line) => {
		streams(...`${body}\n\n${line}`);
		const events = await Array.fromAsync(await draft({ includeNote: true }));
		expect(events.filter((event) => typeof event === "string").join("")).toBe(body);
		expect(events.at(-1)).toEqual({ note });
	});

	it("is collected beside the text, never in it", async () => {
		streams(reply);
		expect(await collectLetterDraft(await draft({ includeNote: true }))).toEqual({
			text: body,
			note,
			aiOperationIds: [],
		});
		expect(await collectLetterDraft(await draft())).toEqual({ text: body, note: null, aiOperationIds: [] });
	});
});
