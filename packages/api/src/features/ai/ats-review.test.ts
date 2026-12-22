import { describe, expect, it, vi } from "vite-plus/test";
import { writingRulesPrompt } from "@reactive-resume/ai/prompts";
import { MAX_EXTRACTED_TEXT_CHARS, MAX_FINDINGS, MAX_PASSAGE_CHARS, MAX_PASSAGES } from "./limits";

const mocks = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("./generate-json", () => ({ generateJson: mocks.generate }));
vi.mock("./service", () => ({ getModel: () => ({}) }));

const { atsReviewInputSchema, atsReviewOutputSchema, reviewResumeText } = await import("./ats-review");

describe("rewrite suggestions", () => {
	const suggestions = Array.from({ length: 30 }, (_, index) => ({
		section: null,
		passageId: null,
		issue: `Issue ${index}`,
		rewrite: "Spearheaded and leveraged it.",
		impact: "low",
	}));
	const review = (maxSuggestions: number) => {
		mocks.generate.mockImplementation(async (_model, _prompt, parser: { parse: (value: unknown) => unknown }) =>
			parser.parse({ summary: "", suggestions, strengths: [], jdAlignment: null }),
		);
		return reviewResumeText({
			...atsReviewInputSchema.parse({ extractedText: "Resume" }),
			maxSuggestions,
			usage: { userId: "u", operationId: "o", action: "writing-review", providerId: "p", label: "L" },
			provider: "openai",
			model: "m",
			apiKey: "k",
			baseURL: "",
		});
	};

	it("keeps as many suggestions as the user's limit, and asks the model for that many", async () => {
		expect((await review(12)).suggestions).toHaveLength(12);
		expect(String(mocks.generate.mock.lastCall?.[1]?.prompt)).toContain("at most 12 suggestions");
		expect((await review(25)).suggestions).toHaveLength(25);
		expect(String(mocks.generate.mock.lastCall?.[1]?.prompt)).toContain("at most 25 suggestions");
	});

	it("makes one model call with the writing rules, and keeps the rewrites as the model wrote them", async () => {
		mocks.generate.mockClear();
		expect((await review(1)).suggestions[0]?.rewrite).toBe("Spearheaded and leveraged it.");
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(mocks.generate.mock.lastCall?.[1]?.system).toContain(writingRulesPrompt);
	});

	it("returns up to 30 through the API, the most the setting allows", () => {
		expect(atsReviewOutputSchema.parse({ summary: "", suggestions }).suggestions).toHaveLength(30);
	});
});

describe("atsReviewOutputSchema", () => {
	it("keeps the good entries when one is malformed", () => {
		const parsed = atsReviewOutputSchema.parse({
			summary: "Reads clearly.",
			suggestions: [
				{ section: null, issue: "Vague bullet.", rewrite: null, impact: "shouty" },
				{ section: null, issue: "", rewrite: null, impact: "low" },
			],
			strengths: ["Good", ""],
			jdAlignment: { verdict: "Close fit.", missingConcepts: ["kubernetes"], strengths: [] },
		});

		expect(parsed.suggestions).toHaveLength(1);
		expect(parsed.suggestions[0]?.impact).toBe("medium");
		expect(parsed.strengths).toEqual(["Good"]);
		expect(parsed.jdAlignment?.missingConcepts).toEqual(["kubernetes"]);
	});
});

describe("atsReviewInputSchema passages", () => {
	const input = (chars: number) => ({
		extractedText: "Resume",
		passages: [{ id: "p1", where: "Experience · bullet 1", text: "x".repeat(chars) }],
	});

	it("takes a 4,000-character passage whole and refuses a longer one", () => {
		expect(atsReviewInputSchema.parse(input(3000)).passages[0]?.text).toHaveLength(3000);
		expect(atsReviewInputSchema.safeParse(input(4000)).success).toBe(true);
		expect(atsReviewInputSchema.safeParse(input(4001)).success).toBe(false);
	});

	// The browser trims what it sends to these same limits (`reviewPassages` in the web app's writing review).
	it("takes exactly the shared passage limits", () => {
		const passages = (count: number, chars: number) => ({
			extractedText: "Resume",
			passages: Array.from({ length: count }, (_, index) => ({
				id: `p${index}`,
				where: "Experience",
				text: "x".repeat(chars),
			})),
		});
		expect(atsReviewInputSchema.safeParse(passages(MAX_PASSAGES, MAX_PASSAGE_CHARS)).success).toBe(true);
		expect(atsReviewInputSchema.safeParse(passages(MAX_PASSAGES + 1, 10)).success).toBe(false);
		expect(atsReviewInputSchema.safeParse(passages(1, MAX_PASSAGE_CHARS + 1)).success).toBe(false);
	});
});

describe("atsReviewInputSchema text and findings", () => {
	const findings = (count: number) =>
		Array.from({ length: count }, (_, index) => ({ code: `rule-${index}`, severity: "warning", message: "Fix it." }));

	it("takes 50,000 characters of resume text and 120 findings, and refuses more", () => {
		expect(atsReviewInputSchema.safeParse({ extractedText: "x".repeat(50_000), findings: findings(120) }).success).toBe(
			true,
		);
		expect(atsReviewInputSchema.safeParse({ extractedText: "x".repeat(50_001) }).success).toBe(false);
		expect(atsReviewInputSchema.safeParse({ extractedText: "Resume", findings: findings(121) }).success).toBe(false);
	});

	// The browser trims what it sends to these same limits (`reviewText` and `reviewFindings` in the web app's writing review).
	it("takes exactly the shared resume-text limit", () => {
		expect(atsReviewInputSchema.safeParse({ extractedText: "x".repeat(MAX_EXTRACTED_TEXT_CHARS) }).success).toBe(true);
		expect(atsReviewInputSchema.safeParse({ extractedText: "x".repeat(MAX_EXTRACTED_TEXT_CHARS + 1) }).success).toBe(
			false,
		);
	});

	it("takes exactly the shared findings limit", () => {
		expect(atsReviewInputSchema.safeParse({ extractedText: "Resume", findings: findings(MAX_FINDINGS) }).success).toBe(
			true,
		);
		expect(
			atsReviewInputSchema.safeParse({ extractedText: "Resume", findings: findings(MAX_FINDINGS + 1) }).success,
		).toBe(false);
	});
});
