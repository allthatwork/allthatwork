import { describe, expect, it } from "vite-plus/test";
import {
	answerFactRevision,
	answerFit,
	answerLimit,
	answerStoryRevision,
	answerRelevance,
	answerScopeAllows,
	normalizeAnswerText,
	reviewedAnswerEvidence,
	reviewedAnswerInputSchema,
} from "./application-answers";

describe("reviewed answer contracts", () => {
	it("ranks exact and similar questions locally, preserving Unicode", () => {
		expect(normalizeAnswerText("  Ａ Project\n Example  ")).toBe("a project example");
		expect(answerRelevance("Describe your best project", "Describe your best project")).toBe(2);
		expect(answerRelevance("Describe a recent project", "Describe your best project")).toBeGreaterThan(0.3);
		expect(answerRelevance("Unrelated", "Describe your best project")).toBe(0);
		expect(answerRelevance("日本語 経験", "経験")).toBeGreaterThan(0);
	});
	it("restricts application and employer scopes and requires review for universal reuse", () => {
		const target = { id: "second", company: " Harbor Labs " };
		expect(answerScopeAllows({ scope: "employer", employer: "HARBOR LABS", applicationId: null }, target)).toBe(true);
		expect(answerScopeAllows({ scope: "employer", employer: "Other", applicationId: null }, target)).toBe(false);
		expect(answerScopeAllows({ scope: "application", employer: "Harbor Labs", applicationId: "first" }, target)).toBe(
			false,
		);
		const input = {
			applicationId: "first",
			question: "Why?",
			answer: "My reason",
			source: "ai-assisted",
			scope: "reusable",
			factIds: [],
			storyIds: [],
			expectedEvidence: [],
			reviewed: true,
			noEmployerWording: false,
		};
		expect(reviewedAnswerInputSchema.safeParse(input).success).toBe(false);
		expect(reviewedAnswerInputSchema.safeParse({ ...input, noEmployerWording: true }).success).toBe(true);
		expect(reviewedAnswerInputSchema.safeParse({ ...input, noEmployerWording: true, reviewed: false }).success).toBe(
			false,
		);
	});
	it("pins selected identities and transitive story evidence without copying private evidence text", () => {
		const at = new Date("2026-10-31T00:00:00Z");
		const a = {
			id: "a",
			updatedAt: at,
			text: "Reviewed fact",
			category: "experience",
			status: "active",
			applicationId: null,
			source: { kind: "manual", id: "manual", quote: "Reviewed fact" },
		};
		const b = { ...a, id: "b" };
		const story = {
			id: "s",
			updatedAt: at,
			applicationId: null,
			data: {
				title: "Project",
				situation: "Situation",
				task: "Task",
				action: "Action",
				result: "",
				reflection: "",
				factIds: ["b"],
				tags: [],
			},
		};
		const refs = reviewedAnswerEvidence([b, a], [story], ["a", "a"], ["s"]);
		expect(refs).toEqual([
			{ kind: "fact", id: "a", revision: answerFactRevision(a) },
			{ kind: "fact", id: "b", revision: answerFactRevision(b) },
			{ kind: "story", id: "s", revision: answerStoryRevision(story) },
		]);
		expect(answerFactRevision({ ...a, text: "Corrected within the same millisecond" })).not.toBe(answerFactRevision(a));
		expect(answerStoryRevision({ ...story, data: { ...story.data, action: "Corrected action" } })).not.toBe(
			answerStoryRevision(story),
		);
	});
});

describe("answerLimit", () => {
	it("reads a word limit in the languages the app ships", () => {
		expect(answerLimit("Describe a reliable service. (150 words max)")).toEqual({ kind: "words", max: 150 });
		expect(answerLimit("¿Por qué quieres trabajar aquí? (máximo 80 palabras)")).toEqual({ kind: "words", max: 80 });
		expect(answerLimit("Beschreibe ein Projekt (max. 200 Wörter)")).toEqual({ kind: "words", max: 200 });
	});

	it("reads a character limit and ignores numbers that are not limits", () => {
		expect(answerLimit("Summarise your work in under 300 characters")).toEqual({ kind: "characters", max: 300 });
		expect(answerLimit("Summarise your work in 300 Zeichen")).toEqual({ kind: "characters", max: 300 });
		expect(answerLimit("Which year did you graduate?")).toBeNull();
		expect(answerLimit("How many applications have you sent in 150 days?")).toBeNull();
	});

	it("does not turn a floor into a maximum", () => {
		expect(answerLimit("Answer in at least 150 words")).toBeNull();
		expect(answerLimit("Minimum 200 words")).toBeNull();
		expect(answerLimit("Напишите не менее 100 слов")).toBeNull();
	});

	it.each(["Décrivez votre expérience en environ 100 mots", "Beschreibe deine Erfahrung in ungefähr 100 Wörtern"])(
		"does not treat an approximate length as a cap: %s",
		(question) => {
			expect(answerLimit(question)).toBeNull();
		},
	);

	it("prefers the stated character cap over a parenthetical word conversion", () => {
		expect(answerLimit("Summarise in 300 characters (about 50 words)")).toEqual({
			kind: "characters",
			max: 300,
		});
		expect(answerLimit("Maximum 200 words or 1200 characters")).toEqual({ kind: "characters", max: 1200 });
	});

	it("keeps an ordinary 'about' out of the cap clause and honors a later maximum", () => {
		expect(answerLimit("Tell us about yourself (150 words max)")).toEqual({ kind: "words", max: 150 });
		expect(answerLimit("At least 100 words, no more than 200 words")).toEqual({ kind: "words", max: 200 });
	});

	it("reads Russian and Arabic units", () => {
		expect(answerLimit("Напишите 100 слов")).toEqual({ kind: "words", max: 100 });
		expect(answerLimit("اكتب 100 كلمة")).toEqual({ kind: "words", max: 100 });
	});

	it.each([
		["max 1,500 characters", 1500],
		["max. 1.500 Zeichen", 1500],
		["1 500 caractères maximum", 1500],
		["1\u00a0500 caractères maximum", 1500],
		["1\u202f500 caractères maximum", 1500],
		["max. 1'500 Zeichen", 1500],
		["max. 1’500 Zeichen", 1500],
		["10,000 characters", 10_000],
		["1500 characters", 1500],
		["Q3 500 characters", 500],
		["By 12.10.2026 500 characters", 500],
	])("reads the whole number in %j", (question, max) => {
		expect(answerLimit(question)).toEqual({ kind: "characters", max });
	});

	it.each([
		["12000 characters", "past what a form holds, never its last digits"],
		["12,000 characters", "past what a form holds, grouped"],
		["1,234,567 characters", "past what a form holds, in three groups"],
		["1,50 characters", "a group of two digits"],
		["1,5000 characters", "a group of four digits"],
		["1,500.250 characters", "two kinds of separator"],
		["v2.500 characters", "a version"],
		["2.5 characters", "a decimal"],
		["at least 1,500 characters", "a floor"],
		["about 1,500 characters", "an approximation"],
	])("states no limit in %j: %s", (question) => {
		expect(answerLimit(question)).toBeNull();
	});

	it("takes the upper end of a range", () => {
		expect(answerLimit("Answer in 150-200 words")).toEqual({ kind: "words", max: 200 });
		expect(answerLimit("1,000-1,500 characters")).toEqual({ kind: "characters", max: 1500 });
	});

	it("reads a limit back as it was written, or none past 10,000, whatever groups its digits", () => {
		for (const max of [1, 80, 999, 1000, 1001, 1050, 9999, 10_000, 10_001, 12_000, 150_000, 1_002_000])
			for (const separator of ["", ",", ".", " ", "\u00a0", "\u202f", "'", "’"])
				for (const kind of ["words", "characters"] as const) {
					const written = String(max).replace(/\B(?=(?:\d{3})+$)/g, separator);
					const question = `Tell us why (max ${written} ${kind})`;
					expect(answerLimit(question), question).toEqual(max > 10_000 ? null : { kind, max });
				}
	});
});

describe("answerFit", () => {
	it("measures a text in the unit its question's limit uses", () => {
		expect(answerFit("Why? (max 3 words)", " one\ntwo  three ")).toEqual({
			kind: "words",
			max: 3,
			size: 3,
			over: false,
		});
		expect(answerFit("Why? (max 3 words)", "one two three four")).toMatchObject({ size: 4, over: true });
		expect(answerFit("Why? (max 5 characters)", "a b\nc")).toEqual({
			kind: "characters",
			max: 5,
			size: 5,
			over: false,
		});
	});

	it("counts an emoji as one character, and finds no fit without a limit", () => {
		expect(answerFit("Why? (max 2 characters)", "😀😀")).toMatchObject({ size: 2, over: false });
		expect(answerFit("Why?", "Because.")).toBeNull();
	});
});
