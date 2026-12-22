import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { aiLimitsSchema } from "@reactive-resume/schema/career";

const mocks = vi.hoisted(() => ({ draft: vi.fn(), generate: vi.fn(), limits: vi.fn() }));
vi.mock("../career/generate", () => ({ generateCareer: mocks.generate }));
vi.mock("../career/service", () => ({ careerService: { aiLimits: mocks.limits } }));
vi.mock("../cover-letters/draft", async (original) => ({
	...(await original<typeof import("../cover-letters/draft")>()),
	draftLetterBody: mocks.draft,
}));
vi.mock("../cover-letters/service", () => ({ coverLetterService: { create: async () => ({ id: "letter" }) } }));
vi.mock("../resume/service", () => ({ resumeService: { getById: async () => ({ id: "resume" }) } }));
vi.mock("./resume-review", () => ({
	reviewApplicationResume: async () => ({ resumeId: "resume", conversation: null, generationStatus: "complete" }),
}));
vi.mock("./service", () => ({
	applicationService: { getById: async () => ({ id: "a1", company: "Acme", role: "Engineer", coverLetterId: null }) },
}));

const { prepareApplication } = await import("./prepare");

const aborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
const prepare = (signal?: AbortSignal) =>
	prepareApplication({ userId: "u1", id: "a1", questions: ["Why us?"], locale: "en-US", signal });

beforeEach(() => {
	mocks.limits.mockResolvedValue(aiLimitsSchema.parse({}));
	mocks.generate
		.mockReset()
		.mockResolvedValue({ answer: { text: "Because.", factIds: [], aiOperationIds: [], note: null } });
	mocks.draft.mockReset();
});

describe("preparing an application", () => {
	it("asks for the wording pass and takes the letter it ends with", async () => {
		mocks.draft.mockResolvedValue(
			(async function* () {
				yield { aiOperationId: "op" };
				yield "I leveraged Go.";
				yield { rewrite: "I used Go." };
			})(),
		);
		expect((await prepare()).letter).toMatchObject({ text: "I used Go.", aiOperationIds: ["op"] });
		expect(mocks.draft.mock.calls[0]?.[0]).toMatchObject({ includeRewrite: true });
	});

	it("keeps finished drafts when its time limit is reached during their wording pass", async () => {
		mocks.limits.mockResolvedValue({ ...aiLimitsSchema.parse({}), actionTimeoutSeconds: 0.05 });
		// The letter's draft is whole when the limit comes, so the stream ends with it as it was.
		mocks.draft.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
			(async function* () {
				yield "I leveraged Go.";
				await aborted(signal);
			})(),
		);
		mocks.generate.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
			await aborted(signal);
			return { answer: { text: "I leveraged Go.", factIds: [], aiOperationIds: [], note: null } };
		});
		const result = await prepare();
		expect(result.letter?.text).toBe("I leveraged Go.");
		expect(result.answers[0]?.answer.answer).toBe("I leveraged Go.");
		expect(result.failed).toEqual([]);
	});

	it("says when this month's AI budget cut it, and keeps the drafts finished before that", async () => {
		const data = { resetAt: "2027-01-01T00:00:00.000Z", timeZone: "UTC" };
		mocks.draft.mockResolvedValue(
			(async function* () {
				yield "I used Go.";
			})(),
		);
		mocks.generate.mockRejectedValue(new ORPCError("AI_BUDGET_REACHED", { status: 429, data }));
		expect(await prepare()).toMatchObject({
			letter: { text: "I used Go." },
			answers: [],
			failed: ["question:1"],
			budget: data,
		});
		mocks.draft.mockRejectedValue(new Error("Something else"));
		mocks.generate.mockRejectedValue(new Error("Something else"));
		expect(await prepare()).toMatchObject({ failed: ["question:1", "letter"], budget: null });
	});

	it("still ends when the user stops, or when the time limit cuts a draft", async () => {
		const stop = new AbortController();
		mocks.draft.mockImplementation(async ({ signal }: { signal: AbortSignal }) =>
			(async function* () {
				yield "Half";
				await aborted(signal);
				if ((signal.reason as DOMException).name === "TimeoutError") throw signal.reason;
			})(),
		);
		const pending = prepare(stop.signal);
		await vi.waitFor(() => expect(mocks.draft).toHaveBeenCalled());
		stop.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		mocks.limits.mockResolvedValue({ ...aiLimitsSchema.parse({}), actionTimeoutSeconds: 0.05 });
		await expect(prepare()).rejects.toMatchObject({ name: "TimeoutError" });
	});
});
