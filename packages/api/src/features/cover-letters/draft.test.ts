import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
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

const { draftLetterBody } = await import("./draft");

const streams = (...chunks: string[]) =>
	service.streamText.mockImplementation(() => ({
		stream: (async function* () {
			for (const text of chunks) yield { type: "text-delta", text };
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
