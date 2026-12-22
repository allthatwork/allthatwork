import type { BriefReply } from "./brief";
import type { FactChange } from "./changes";
import { describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import fc from "fast-check";
import { interviewReviewSystemPrompt } from "@reactive-resume/ai/prompts";
import { StepFailed } from "../runs/procedure";
import { HEADLINE_WORDS } from "./limits";

vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
const { checkedBrief, earlierRounds } = await import("./brief");
const { emptyFieldsOf, shortHeadline } = await import("./finish");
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

describe("what only an earlier round said", () => {
	// The person said 90% and 20 teams, and the interviewer allows 8 seconds. No fact, resume or posting says so.
	const earlier = ["You said 90% faster across 20 teams.", "Ines allows 8 seconds at most.", "It was 55%."];
	const heard = (reply: Partial<BriefReply>) =>
		checkedBrief(
			{ headline: "Ready.", doubts: [], changes: [], gaps: [], talkingPoints: [], missingFacts: [], ...reply },
			{ sent, changes, resume: RESUME, earlier, elsewhere: ["A made-up team of 30."] },
		);

	it("never becomes a talking point, whatever facts it names", () => {
		const right = { text: "You cut build times by 55%.", factIds: ["speed"] };
		const points = [{ text: "You cut build times by 90%.", factIds: ["speed", "farm"] }, right];
		expect(heard({ talkingPoints: points }).talkingPoints).toEqual([right]);
	});

	it("empties a gap's answer, and stays in the text that names the claim or the limit", () => {
		const gap = { text: "You said 20 teams; Ines allows 8 seconds.", factIds: ["speed"] };
		expect(
			heard({
				gaps: [
					{ ...gap, status: "closed", answer: "I did it for 20 teams." },
					{ ...gap, status: "narrower", answer: "It was 12 teams." },
					{ ...gap, status: "open", answer: "I did it for 20 teams.", factIds: [] },
				],
			}).gaps,
		).toEqual([
			{ ...gap, status: "open", answer: "" },
			{ ...gap, status: "narrower", answer: "It was 12 teams." },
			{ ...gap, status: "open", answer: "", factIds: [] },
		]);
	});

	it("is recognized in words too, and the facts' own numbers may be spelled", () => {
		const point = (text: string, factIds: string[]) => ({ text, factIds });
		const checked = checkedBrief(
			{
				headline: "Lead with your twelve engineers.",
				doubts: ["Can failover take Eight seconds?"],
				changes: [],
				gaps: [],
				talkingPoints: [
					point("You led twelve engineers.", ["team"]),
					point("You led six engineers.", ["team"]),
					point("You led 6 engineers.", ["team"]),
				],
				missingFacts: [],
			},
			{
				sent: new Map([["team", "Led 6 made-up engineers."]]),
				changes: [],
				resume: RESUME.replace("12", "many"),
				earlier: ["You said 12 engineers, not 6.", "Ines allows eight seconds."],
			},
		);
		expect(checked).toMatchObject({ headline: "", doubts: [] });
		expect(checked.talkingPoints.map(({ text }) => text)).toEqual(["You led six engineers.", "You led 6 engineers."]);
	});

	it("never closes a gap with a claim that only an earlier round made", () => {
		const gap = { text: "You led 20 teams, which covers it.", answer: "Yes.", factIds: ["speed"] };
		expect(
			heard({
				gaps: [
					{ ...gap, status: "closed" },
					{ ...gap, status: "narrower" },
				],
			}).gaps,
		).toEqual([
			{ ...gap, status: "open", answer: "" },
			{ ...gap, status: "narrower" },
		]);
	});

	it("leaves the headline, the doubts, a change's reason and the facts to add", () => {
		const checked = heard({
			headline: "Lead with 90%.",
			doubts: ["Was it 20 teams?", "Is it 30 people?"],
			changes: [
				{ factId: "farm", reason: "You ran it for 20 teams.", quote: null },
				{ factId: "speed", reason: "It read 40% before.", quote: null },
			],
			missingFacts: ["You led 20 teams.", "The 40% on your resume."],
		});
		expect(checked).toMatchObject({
			headline: "",
			doubts: ["Is it 30 people?"],
			missingFacts: ["The 40% on your resume."],
		});
		expect(checked.changes.map((change) => change.reason)).toEqual(["", "It read 40% before.", ""]);
	});

	it("changes nothing when no earlier round is saved", () => {
		const reply = { headline: "Lead with 90%.", doubts: ["Was it 20 teams?"], missingFacts: ["You led 20 teams."] };
		expect(check(reply)).toMatchObject(reply);
	});
});

describe("the earlier rounds the brief reads", () => {
	const day = (n: number) => new Date(Date.UTC(2026, 10, n, 10));
	const rounds = [
		{ id: "first", at: day(5) },
		{ id: "second", at: day(10) },
		{ id: "this", at: day(20) },
		{ id: "last", at: day(25) },
	];
	const saved = (interviewId: string | null, created: number, factIds: string[] = []) => ({
		interviewId,
		createdAt: day(created),
		evidence: { factIds, storyIds: [] },
		data: {
			kind: "debrief" as const,
			round: `${interviewId} saved on ${created}`,
			question: "The question asked",
			answer: "The typed answer",
			landed: "mixed" as const,
			title: "The title",
			verdicts: [{ tag: "contradicted" as const, text: "You said 20 teams." }],
			nextRound: "Expect failover.",
			priority: "Practice it.",
			remember: "Ines allows 8 seconds.",
			plan: [{ day: "mon" as const, minutes: 5, task: "The task" }],
		},
	});
	const read = (debriefs: Parameters<typeof earlierRounds>[0]) =>
		earlierRounds(debriefs, {
			interview: { id: "this", at: day(20) },
			interviews: rounds,
			reachesAi: (id) => id !== "off",
		});

	it("sends what was found and advised, never the question, the answer or the plan", () => {
		expect(read([saved("first", 6)])).toEqual([
			{
				round: "first saved on 6",
				date: day(5).toISOString(),
				verdicts: [{ tag: "contradicted", text: "You said 20 teams." }],
				nextRound: "Expect failover.",
				priority: "Practice it.",
				remember: "Ines allows 8 seconds.",
			},
		]);
	});

	it.each([
		["this interview", saved("this", 6)],
		["a later one", saved("last", 6)],
		["one no longer on the application", saved("gone", 6)],
		["one debriefed after this interview", saved("first", 21)],
		["one that used a fact switched off since", saved("first", 6, ["on", "off"])],
	])("leaves out the debrief of %s", (_name, debrief) => {
		expect(read([debrief])).toEqual([]);
	});

	it("dates a debrief of no interview by the day it was saved", () => {
		expect(read([saved(null, 7)])[0]?.date).toBe(day(7).toISOString());
	});

	it("only ever sends the first three that qualify, whatever is saved", () => {
		const one = fc.record({
			interviewId: fc.constantFrom("first", "second", "this", "last", "gone", null),
			created: fc.integer({ min: 1, max: 28 }),
			factIds: fc.subarray(["on", "off"]),
		});
		fc.assert(
			fc.property(fc.array(one, { maxLength: 12 }), (entries) => {
				const debriefs = entries.map(({ interviewId, created, factIds }) => saved(interviewId, created, factIds));
				const earlier = entries.filter(
					({ interviewId, created, factIds }) =>
						["first", "second", null].includes(interviewId) && created < 20 && !factIds.includes("off"),
				);
				expect(read(debriefs).map((round) => round.round)).toEqual(
					earlier.slice(0, 3).map(({ interviewId, created }) => `${interviewId} saved on ${created}`),
				);
			}),
		);
	});
});

describe("the headline", () => {
	it("is asked for in the words it is cut to", () => {
		expect(interviewReviewSystemPrompt).toContain(`at most ${HEADLINE_WORDS} words`);
	});

	it("keeps a last word's own marks when it is cut", () => {
		const start = "One two three four five six seven eight nine ten eleven";
		expect(shortHeadline(`${start} 55% across the farm`)).toBe(`${start} 55%…`);
		expect(shortHeadline(`${start} C#, Go and more`)).toBe(`${start} C#…`);
	});

	it("is kept up to 12 words and cut after", () => {
		const twelve = "One two three four five six seven eight nine ten eleven twelve.";
		expect(shortHeadline(twelve)).toBe(twelve);
		expect(shortHeadline("One two three four five six seven eight nine ten eleven twelve, and more.")).toBe(
			"One two three four five six seven eight nine ten eleven twelve…",
		);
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
