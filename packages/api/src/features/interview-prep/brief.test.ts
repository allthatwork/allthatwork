import type { BriefReply } from "./brief";
import type { FactChange } from "./changes";
import { describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { StepFailed } from "../runs/procedure";

vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
const { checkedBrief } = await import("./brief");
const { emptyFieldsOf } = await import("./finish");
const { interviewPrep, REVIEWED_PDF_CHANGED } = await import("./procedure");
const { CallTimedOut } = await import("../build/model");
const { PDF_CHANGED } = await import("../build/errors");

const RESUME =
	"# Alice Example\n\n- Cut made-up build times by **40%** across\n  12 imaginary teams\n- Ran the fictional farm.";
const sent = new Map([
	["speed", "Cut made-up build times by 55% across 12 imaginary teams."],
	["farm", "Ran the fictional farm."],
	["other", "Speaks a made-up language."],
]);
const changes: (FactChange & { text: string })[] = [
	{
		factId: "speed",
		change: "changed",
		was: "Cut made-up build times by 40% across 12 imaginary teams.",
		text: "Cut made-up build times by 55% across 12 imaginary teams.",
	},
	{ factId: "farm", change: "added", text: "Ran the fictional farm." },
	{ factId: "unsent", change: "added", text: "Wrote a made-up parser." },
];
const check = (reply: Partial<BriefReply>) =>
	checkedBrief(
		{ headline: "Ready.", doubts: [], changes: [], gaps: [], talkingPoints: [], missingFacts: [], ...reply },
		{ sent, changes, resume: RESUME },
	);

describe("the brief, once code has checked it", () => {
	it("keeps the model's order, drops facts it was never sent or that didn't change, and adds what it left out", () => {
		const checked = check({
			changes: [
				{ factId: "farm", reason: "It is the job.", quote: null },
				{ factId: "made-up", reason: "Invented.", quote: null },
				{ factId: "other", reason: "Didn't change.", quote: null },
				{ factId: "farm", reason: "Again.", quote: null },
			],
		});
		expect(checked.changes).toEqual([
			{ factId: "farm", change: "added", reason: "It is the job.", quote: null },
			{ factId: "speed", change: "changed", reason: "", quote: null },
			{ factId: "unsent", change: "added", reason: "", quote: null },
		]);
	});

	it.each([
		["other case, spacing and no Markdown", "farm", "ran  the FICTIONAL\nfarm", true],
		["words the resume doesn't have", "farm", "ran the fictional factory", false],
		["nothing", "farm", "  ", false],
		["Markdown marks alone", "farm", "**", false],
		// The quote is on the page, but it is what the correction replaced.
		["the number the correction replaced", "speed", "Cut made-up build times by 40%", false],
		["words the old text had too", "speed", "12 imaginary teams", false],
	])("counts a change as on the resume by its quote: %s", (_name, factId, quote, carried) => {
		const [change] = check({ changes: [{ factId, reason: "", quote }] }).changes;
		expect(change?.quote).toBe(carried ? quote : null);
	});

	it.each([
		["the old wording", "Led the made-up team", "Supported the made-up team", "Led the made-up team", false],
		["all of the old wording and more", "Led the team", "Backed the team", "Led the team for two years", false],
		["today's wording", "Led the team", "Backed the team", "Backed the team", true],
		["today's wording, which adds to the old", "Led the team", "Led the team abroad", "Led the team abroad", true],
		["today's fact in the resume's own words", "Led the team", "Backed the team", "helped that team", true],
	])("reads a quote for a corrected fact with no number: %s", (_name, was, text, quote, carried) => {
		const [change] = checkedBrief(
			{
				headline: "Ready.",
				doubts: [],
				changes: [{ factId: "team", reason: "", quote }],
				gaps: [],
				talkingPoints: [],
				missingFacts: [],
			},
			{
				sent: new Map([["team", text]]),
				changes: [{ factId: "team", change: "changed", was, text }],
				resume: `# Alice Example\n\n- ${quote}`,
			},
		).changes;
		expect(change?.quote).toBe(carried ? quote : null);
	});

	it("looks for a change the model skipped in the fact's own words", () => {
		expect(check({}).changes).toEqual([
			{ factId: "speed", change: "changed", reason: "", quote: null },
			{ factId: "farm", change: "added", reason: "", quote: "Ran the fictional farm." },
			{ factId: "unsent", change: "added", reason: "", quote: null },
		]);
	});

	it("closes or narrows a gap only with a fact it was sent", () => {
		const gap = { text: "No farm work", answer: "I ran one." };
		expect(
			check({
				gaps: [
					{ ...gap, status: "closed", factIds: ["farm", "made-up"] },
					{ ...gap, status: "narrower", factIds: ["made-up"] },
					{ ...gap, status: "closed", factIds: [] },
					{ ...gap, status: "open", factIds: [], answer: "I haven't done it." },
				],
			}).gaps,
		).toEqual([
			{ ...gap, status: "closed", factIds: ["farm"] },
			{ ...gap, status: "open", factIds: [], answer: "" },
			{ ...gap, status: "open", factIds: [], answer: "" },
			{ ...gap, status: "open", factIds: [], answer: "I haven't done it." },
		]);
	});

	it("drops a talking point with no fact, or a number its facts don't state", () => {
		const points = [
			{ text: "You cut build times by 55%.", factIds: ["speed"] },
			{ text: "You cut build times by 40%.", factIds: ["speed"] },
			{ text: "You cut build times by 55%.", factIds: ["farm"] },
			{ text: "You ran a farm.", factIds: ["made-up"] },
			{ text: "You ran a farm for 12 teams.", factIds: ["farm", "speed"] },
		];
		expect(check({ talkingPoints: points }).talkingPoints).toEqual([points[0], points[4]]);
	});
});

describe("the empty fields", () => {
	const interview = {
		id: "i",
		type: "interview" as const,
		at: new Date("2026-12-30T10:00:00.000Z"),
		kind: "technical" as const,
		durationMinutes: 60,
		location: "",
		notes: "",
		participants: [],
		audience: "other" as const,
		timezone: "UTC",
	};
	it("come from the application", () => {
		const card = { sourceUrl: null, location: " ", salary: null, activity: [interview] };
		expect(emptyFieldsOf(card, "i")).toEqual(["posting-link", "location", "salary", "interviewers"]);
		const full = {
			sourceUrl: "https://jobs.example.test/1",
			location: "Berlin",
			salary: "100",
			activity: [{ ...interview, participants: [{ name: "Bo Example" }] }],
		} as unknown as typeof card;
		expect(emptyFieldsOf(full, "i")).toEqual([]);
	});
});

describe("why a review failed", () => {
	it("is worded for this run, not for a build", () => {
		const says = (error: unknown) => interviewPrep.stepError?.(error);
		expect(says(new StepFailed(PDF_CHANGED))).toBe(REVIEWED_PDF_CHANGED);
		expect(says(new Error("secret prompt"))).toBe("The review step failed. Retry the review.");
		expect(says(new CallTimedOut(30))).toMatch(/30-second time limit for a review step\./);
		expect(says(new StepFailed("Add an AI connection and test it, then retry the build."))).toBe(
			"Add an AI connection and test it, then retry the review.",
		);
		const call = new APICallError({ message: "secret", url: "https://x.example.test", requestBodyValues: {} });
		expect(says(call)).toBe("The AI request failed. Check your connection and retry the review.");
	});
});
