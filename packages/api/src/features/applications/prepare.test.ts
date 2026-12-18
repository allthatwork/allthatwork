import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";

// Prepare's own logic: which connection each draft runs on, and which connections the result names.
const mocks = vi.hoisted(() => ({
	review: vi.fn(),
	defaultRunnable: vi.fn(),
	draftLetter: vi.fn(),
	generate: vi.fn(),
}));
vi.mock("./resume-review", () => ({ reviewApplicationResume: mocks.review }));
vi.mock("../ai-providers/service", () => ({ aiProvidersService: { getDefaultRunnable: mocks.defaultRunnable } }));
vi.mock("../cover-letters/draft", () => ({ draftLetterBody: mocks.draftLetter }));
vi.mock("../career/generate", () => ({ generateCareer: mocks.generate }));
vi.mock("./service", () => ({
	applicationService: {
		getById: async () => ({ id: "job", company: "Acme", role: "Designer", coverLetterId: "letter" }),
	},
}));
vi.mock("../resume/service", () => ({
	resumeService: {
		getById: async () => ({ id: "copy", data: defaultResumeData, updatedAt: new Date(), isLocked: false }),
	},
}));
vi.mock("../cover-letters/service", () => ({
	coverLetterService: {
		getById: async () => ({
			id: "letter",
			revision: 1,
			content: "",
			sourceResumeId: "copy",
			sourceApplicationId: "job",
		}),
		create: vi.fn(),
	},
}));

const { prepareApplication } = await import("./prepare");

const review = { label: "Review gateway", model: "m2" };
const tailoring = (answered: boolean) => ({
	resumeId: "copy",
	generationStatus: answered ? "ready" : "interrupted",
	conversation: { thread: { id: "thread" }, messages: [] },
	turn: [
		{ id: "ask", role: "user", parts: [{ type: "text", text: "Tailor it." }] },
		...(answered ? [{ id: "reply", role: "assistant", parts: [{ type: "text", text: "Two edits." }] }] : []),
	],
	connection: review,
});
const prepare = (questions: string[] = ["Why us?"]) =>
	prepareApplication({ userId: "alex", id: "job", questions, locale: "en-US" });

beforeEach(() => {
	vi.clearAllMocks();
	mocks.review.mockResolvedValue(tailoring(true));
	mocks.defaultRunnable.mockResolvedValue({
		id: "default",
		label: "Default gateway",
		model: "m1",
		capableModel: "big",
	});
	mocks.draftLetter.mockImplementation(async () =>
		(async function* () {
			yield "Dear team,";
		})(),
	);
	mocks.generate.mockResolvedValue({ answer: { text: "Because.", factIds: [], aiOperationIds: [], note: null } });
});

describe("prepare", () => {
	it("runs the letter and the answers on one connection and names every connection that made a draft", async () => {
		const result = await prepare();
		expect(mocks.defaultRunnable).toHaveBeenCalledTimes(1);
		expect(mocks.draftLetter).toHaveBeenCalledWith(expect.objectContaining({ providerId: "default" }));
		expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ providerId: "default" }));
		// The letter ran on the capable model, the answers on the main one.
		expect(result.madeBy).toEqual([
			review,
			{ label: "Default gateway", model: "big" },
			{ label: "Default gateway", model: "m1" },
		]);
	});

	it("names a connection once when the review ran on the default too", async () => {
		mocks.review.mockResolvedValue({ ...tailoring(true), connection: { label: "Default gateway", model: "big" } });
		expect((await prepare([])).madeBy).toEqual([{ label: "Default gateway", model: "big" }]);
	});

	it("leaves out a connection whose drafts didn't come back", async () => {
		mocks.review.mockResolvedValue(tailoring(false));
		expect((await prepare()).madeBy).toEqual([
			{ label: "Default gateway", model: "big" },
			{ label: "Default gateway", model: "m1" },
		]);
		mocks.review.mockResolvedValue(tailoring(true));
		mocks.draftLetter.mockRejectedValue(new Error("down"));
		mocks.generate.mockRejectedValue(new Error("down"));
		const result = await prepare();
		expect(result.failed.toSorted()).toEqual(["letter", "question:1"]);
		expect(result.madeBy).toEqual([review]);
	});

	it("names where the requests went when no draft came back, so the line is never empty", async () => {
		mocks.review.mockResolvedValue(tailoring(false));
		mocks.draftLetter.mockRejectedValue(new Error("down"));
		expect((await prepare([])).madeBy).toEqual([review, { label: "Default gateway", model: "big" }]);
	});
});
