import type { Application } from "./types";
import { describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";

i18n.load("en", {});
i18n.activate("en");
import {
	daysInLane,
	deadlineDate,
	describeNextStep,
	describeNextStepBrief,
	describeNextStepLine,
	getNextStep,
	needsAttention,
	needsFollowUp,
	needsYou,
	stepTime,
} from "./next-step";

const NOW = new Date("2026-09-28T12:00:00Z");
const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000);

type Source = Parameters<typeof getNextStep>[0];

const application = (patch: Partial<Source> = {}): Source => ({
	status: "applied",
	activity: [{ id: "s1", type: "stage", stage: "applied", at: day(-3) }],
	followUpAt: null,
	followUpNote: null,
	appliedAt: day(-3),
	...patch,
});

const interview = (at: Date, id = "i1"): Application["activity"][number] => ({
	id,
	type: "interview",
	at,
	kind: "onsite",
	durationMinutes: 60,
	location: "",
	notes: "",
	participants: [],
	audience: "other",
	timezone: "UTC",
});

describe("getNextStep", () => {
	it("puts the earliest interview still to come first", () => {
		const step = getNextStep(
			application({
				status: "interview",
				followUpAt: day(1),
				activity: [interview(day(-2), "past"), interview(day(5), "later"), interview(day(2), "soon")],
			}),
			NOW,
		);
		expect(step).toMatchObject({ kind: "interview", interview: { id: "soon" } });
	});

	it("suggests a follow-up after ten days without a reply, and counts the wait before that", () => {
		expect(getNextStep(application(), NOW)).toEqual({ kind: "waiting", days: 3 });
		const quiet = application({ activity: [{ id: "s1", type: "stage", stage: "applied", at: day(-12) }] });
		expect(getNextStep(quiet, NOW)).toEqual({ kind: "no-reply", days: 12 });
	});

	it("uses the account's number of days, and never suggests a follow-up at 0", () => {
		const quiet = application({ activity: [{ id: "s1", type: "stage", stage: "applied", at: day(-12) }] });
		expect(getNextStep(quiet, NOW, "UTC", null, 14)).toEqual({ kind: "waiting", days: 12 });
		expect(getNextStep(quiet, NOW, "UTC", null, 5)).toEqual({ kind: "no-reply", days: 12 });
		expect(getNextStep(quiet, NOW, "UTC", null, 0)).toEqual({ kind: "waiting", days: 12 });
	});

	it.each([
		["interview", [interview(day(-2))], "Waiting for interview feedback"],
		["interview", [], "No interview scheduled"],
		["offer", [], "Decide on the offer"],
		["screening", [], "Waiting to hear back"],
	] as const)("tells a %s-stage application what it is actually waiting on", (status, interviews, title) => {
		const source = application({
			status,
			activity: [{ id: "s", type: "stage", stage: status, at: day(-4) }, ...interviews],
		});
		const text = describeNextStep(getNextStep(source, NOW), { status, closedReason: null }, "en-GB", "UTC");
		expect(text.title).toBe(title);
		expect(text.sub).toBe(
			status === "offer"
				? "Compare it with your other offers"
				: title === "No interview scheduled"
					? "Add the date when you have it"
					: "For 4 days",
		);
	});

	it("keeps the no-reply clock running across a move between two Applied lanes, while time in lane restarts", () => {
		const moved = {
			...application({
				activity: [
					{ id: "s1", type: "stage", stage: "applied", laneId: "applied", at: day(-12) },
					{ id: "s2", type: "stage", stage: "applied", laneId: "chased", canonicalTransition: false, at: day(-2) },
				],
			}),
			laneId: "chased",
		};
		expect(getNextStep(moved, NOW)).toEqual({ kind: "no-reply", days: 12 });
		expect(daysInLane(moved, NOW, "UTC")).toBe(2);
	});
});

it("says an application is stalled in the no-reply step's icon, colour and place, without suggesting a follow-up", () => {
	const row = {
		status: "applied" as const,
		closedReason: null,
		activity: [],
		appliedAt: day(-24),
		createdAt: day(-24),
	};
	const stalled = { kind: "no-reply", days: 24, stalled: true } as const;
	const quiet = { kind: "no-reply", days: 24 } as const;
	const text = describeNextStep(stalled, row, "en-GB", "UTC");
	expect(text).toEqual({ icon: "clock", title: "Stalled", sub: "No reply in 24 days", tone: "warn" });
	expect(describeNextStep(quiet, row, "en-GB", "UTC")).toMatchObject({ icon: text.icon, tone: text.tone });
	expect(describeNextStepLine(stalled, row, "en-GB", "UTC", NOW)).toEqual({
		title: "Stalled",
		sub: "No reply in 24 days",
		needsYou: true,
		muted: false,
	});
	expect(describeNextStepBrief(stalled, row, "en-GB", "UTC", NOW)).toBe("Stalled · No reply in 24 days");
	expect(needsYou(stalled, NOW)).toBe(needsYou(quiet, NOW));
});

it("keeps stalled applications out of the follow-up nudge", () => {
	expect(needsFollowUp({ kind: "no-reply", days: 24 }, NOW)).toBe(true);
	expect(needsFollowUp({ kind: "no-reply", days: 24, stalled: true }, NOW)).toBe(false);
});

it("counts days in the lane as calendar days in the account's timezone: 23:30 to 00:05 is a day", () => {
	// Moved at 23:30 on 5 December in Los Angeles, read at 00:05 on the 6th there.
	const moved = new Date("2026-12-06T07:30:00Z");
	const source = application({
		appliedAt: moved,
		activity: [{ id: "s1", type: "stage", stage: "applied", at: moved }],
	});
	expect(daysInLane(source, new Date("2026-12-06T08:05:00Z"), "America/Los_Angeles")).toBe(1);
	expect(daysInLane(source, new Date("2026-12-06T08:05:00Z"), "UTC")).toBe(0);
});

it.each([
	["UTC", "09:00"],
	["Europe/Berlin", "10:00"],
])("describes interviews on the %s account clock", (timeZone, time) => {
	const source = application({ activity: [interview(new Date("2026-10-30T09:00:00Z"))] });
	const step = getNextStep(source, NOW);
	const text = describeNextStep(step, { status: "interview", closedReason: null }, "en-GB", timeZone);
	expect(text.sub).toContain(time);
	expect(source.activity[0]?.at).toEqual(new Date("2026-10-30T09:00:00Z"));
});

it("shows a follow-up on the same account date as its Today reminder", () => {
	const step = getNextStep(application({ followUpAt: new Date("2026-10-30T09:00:00Z") }), NOW);
	for (const [timeZone, expected] of [
		["Pacific/Honolulu", "Thu 29 Oct"],
		["Pacific/Kiritimati", "Fri 30 Oct"],
	] as const) {
		expect(describeNextStep(step, { status: "applied", closedReason: null }, "en-GB", timeZone)).toMatchObject({
			sub: expected,
		});
	}
});

describe("Next step at the Offer stage (J2-17)", () => {
	const atOffer = (patch: Partial<Source> = {}) =>
		application({
			status: "offer",
			activity: [
				{ id: "s1", type: "stage", stage: "applied", at: day(-20) },
				{ id: "s2", type: "stage", stage: "offer", at: day(-1) },
				interview(day(5), "earlier-round"),
			],
			...patch,
		});

	it("asks for the offer's terms instead of an interview booked before the offer", () => {
		expect(getNextStep(atOffer(), NOW, "UTC", null)).toEqual({
			kind: "offer",
			days: 1,
			respondBy: null,
			overdue: false,
			terms: false,
		});
	});

	it("leads with the reply deadline of the saved offer", () => {
		const respondBy = day(3).toISOString();
		expect(getNextStep(atOffer(), NOW, "UTC", { respondBy })).toEqual({
			kind: "offer",
			days: 1,
			respondBy: new Date(respondBy),
			overdue: false,
			terms: true,
		});
		const late = getNextStep(atOffer(), NOW, "UTC", { respondBy: day(-1).toISOString() });
		expect(late).toMatchObject({ kind: "offer", overdue: true });
	});

	it("reads as a decision when terms are saved without a deadline, or not known yet", () => {
		const text = (offer?: { respondBy: string | null } | null) =>
			describeNextStep(
				getNextStep(atOffer(), NOW, "UTC", offer),
				{ status: "offer", closedReason: null },
				"en-US",
				"UTC",
			);
		expect(text(null).title).toBe("Add the offer's terms");
		expect(text({ respondBy: null }).title).toBe("Decide on the offer");
		expect(text().title).toBe("Decide on the offer");
		expect(text({ respondBy: day(3).toISOString() })).toMatchObject({ title: "Reply to the offer", tone: "normal" });
		expect(text({ respondBy: day(-1).toISOString() })).toMatchObject({ title: "Reply to the offer", tone: "warn" });
	});

	it("puts a follow-up set at Offer ahead of an interview booked before it, but after the reply deadline", () => {
		const followUpAt = day(2);
		const withFollowUp = atOffer({
			followUpAt,
			followUpNote: "Ask about the start date",
			activity: [interview(day(1))],
		});

		expect(getNextStep(withFollowUp, NOW, "UTC", null)).toEqual({
			kind: "follow-up",
			at: new Date(followUpAt),
			note: "Ask about the start date",
			overdue: false,
		});
		expect(getNextStep(withFollowUp, NOW, "UTC", { respondBy: day(3).toISOString() })).toMatchObject({ kind: "offer" });
	});

	it("leaves earlier stages as they were", () => {
		const step = getNextStep(application({ status: "interview", activity: [interview(day(2))] }), NOW, "UTC", null);
		expect(step).toMatchObject({ kind: "interview" });
	});
});

it.each([
	["an interview within a week", { activity: [interview(day(6))] }, true],
	["an interview further out", { activity: [interview(day(9))] }, false],
	["a follow-up due tomorrow", { followUpAt: day(0.5) }, true],
	["an overdue follow-up", { followUpAt: day(-1) }, true],
	["a follow-up next week", { followUpAt: day(7) }, false],
	["no reply after twelve days", { activity: [{ id: "s", type: "stage", stage: "applied", at: day(-12) }] }, true],
	["a recent application", {}, false],
	[
		"an offer to decide",
		{ status: "offer", activity: [{ id: "s", type: "stage", stage: "offer", at: day(-1) }] },
		true,
	],
	["a saved job", { status: "saved" }, false],
	["a closed application", { status: "closed" }, false],
] as const)("decides whether %s needs the user", (_, patch, expected) => {
	expect(needsAttention(getNextStep(application(patch as Partial<Source>), NOW), NOW)).toBe(expected);
});

it("resolves a legacy selected day at 09:00 while an explicit midnight remains exact", () => {
	const source = application({ followUpAt: new Date("2030-01-03T00:00:00Z"), followUpDateOnly: true });
	const legacy = getNextStep(source, new Date("2030-01-03T12:00:00Z"), "Pacific/Honolulu");
	expect(legacy).toMatchObject({ kind: "follow-up", at: new Date("2030-01-03T19:00:00Z"), overdue: false });
	expect(describeNextStep(legacy, { status: "applied", closedReason: null }, "en-GB", "Pacific/Honolulu").sub).toBe(
		"Thu 3 Jan",
	);
	expect(
		getNextStep({ ...source, followUpDateOnly: false }, new Date("2030-01-03T12:00:00Z"), "Pacific/Honolulu"),
	).toMatchObject({ kind: "follow-up", at: source.followUpAt, overdue: true });
});

describe("a posting that closes soon", () => {
	const saved = (closesAt: Date) =>
		application({ status: "saved", activity: [{ id: "s", type: "stage", stage: "saved", at: day(-4) }], closesAt });
	const line = (closesAt: Date) =>
		describeNextStepLine(
			getNextStep(saved(closesAt), NOW),
			{ status: "saved", closedReason: null, createdAt: day(-4), appliedAt: day(-4), activity: [] },
			"en-GB",
			"UTC",
			NOW,
		);

	it.each([
		[0, "Posting closes today"],
		[1, "Posting closes tomorrow"],
		[2, "Posting closes in 2 days"],
		[3, "Posting closes in 3 days"],
	])("reads %i days out as “%s” and needs you", (days, title) => {
		const closesAt = new Date(Date.UTC(2026, 8, 28 + days, 23, 59, 59));
		expect(line(closesAt)).toMatchObject({ title, needsYou: true, muted: false });
		expect(
			describeNextStep(getNextStep(saved(closesAt), NOW), { status: "saved", closedReason: null }, "en-GB", "UTC"),
		).toMatchObject({
			title,
			tone: "warn",
		});
	});

	it("dates the line, and goes back to Not applied yet once the posting has closed", () => {
		expect(line(new Date("2026-09-30T23:59:59Z")).sub).toBe("Wednesday 30 Sept");
		expect(line(day(-1))).toMatchObject({ title: "Not applied yet", needsYou: false });
	});
});

describe("an interview's clock follows the account's language (card 182)", () => {
	// 17:30 UTC on Monday 28 September, the day NOW falls on.
	const at = new Date("2026-09-28T17:30:00Z");
	const source = application({ status: "interview", activity: [interview(at)] });
	const step = getNextStep(source, NOW);
	const lineSource = {
		status: "interview" as const,
		closedReason: null,
		createdAt: day(-4),
		appliedAt: day(-4),
		activity: [],
	};

	it.each([
		["en-US", "5:30 PM"],
		["de-DE", "17:30"],
	])("in %s it reads %s on the Board card, in the Split row and in Next step", (locale, time) => {
		// The Board card writes the step with a short weekday.
		const card = describeNextStepLine(step, lineSource, locale, "UTC", NOW, "short");
		expect(card.sub).toMatch(new RegExp(`, ${time}$`));
		expect(describeNextStepBrief(step, lineSource, locale, "UTC", NOW)).toMatch(new RegExp(`, ${time}$`));
		expect(describeNextStep(step, lineSource, locale, "UTC").sub).toContain(time);
		expect(stepTime(at, locale, "UTC")).toBe(time);
	});

	it("keeps the account's timezone whatever the language", () => {
		expect(stepTime(at, "en-US", "America/New_York")).toBe("1:30 PM");
		expect(stepTime(at, "de-DE", "Europe/Berlin")).toBe("19:30");
	});
});

describe("the Split row's next step", () => {
	const line = (source: Source, timeZone = "UTC", now = NOW) =>
		describeNextStepBrief(
			getNextStep(source, now, timeZone),
			{
				status: source.status,
				closedReason: null,
				createdAt: day(-4),
				appliedAt: day(-4),
				activity: [...source.activity],
			},
			"en-US",
			timeZone,
			now,
		);

	it("says once that a posting closes today, and gives a later closing its date", () => {
		const closing = (days: number) =>
			line(
				application({
					status: "saved",
					activity: [{ id: "s", type: "stage", stage: "saved", at: day(-4) }],
					closesAt: new Date(Date.UTC(2026, 8, 28 + days, 23, 59, 59)),
				}),
			);
		expect(closing(0)).toBe("Posting closes today");
		expect(closing(1)).toBe("Posting closes tomorrow · Sep 29");
	});

	it("names an interview with Today or its date in the account's timezone, and its time", () => {
		const today = new Date("2026-09-28T17:30:00Z");
		expect(line(application({ status: "interview", activity: [interview(today)] }))).toBe(
			"Onsite interview · Today, 5:30 PM",
		);
		// The same moment is already the next day in Tokyo.
		expect(line(application({ status: "interview", activity: [interview(today)] }), "Asia/Tokyo")).toBe(
			"Onsite interview · Sep 29, 2:30 AM",
		);
		expect(line(application({ status: "interview", activity: [interview(day(2))] }))).toBe(
			"Onsite interview · Sep 30, 12:00 PM",
		);
	});

	it("keeps the words that say a step is late", () => {
		// The due day, not the day applied, even once the application was sent.
		expect(line(application({ followUpAt: day(-3), followUpNote: "" }))).toBe(
			"Send a follow-up · Overdue · was due Sep 25",
		);
		expect(
			line(
				application({
					followUpAt: new Date("2026-09-26T02:00:00Z"),
					followUpNote: "",
					appliedAt: day(-10),
					activity: [{ id: "s1", type: "stage", stage: "applied", at: day(-10) }],
				}),
				"America/Los_Angeles",
			),
		).toBe("Send a follow-up · Overdue · was due Sep 25");
		const offer = getNextStep(
			application({ status: "offer", activity: [{ id: "s2", type: "stage", stage: "offer", at: day(-5) }] }),
			NOW,
			"UTC",
			{ respondBy: day(-2).toISOString() },
		);
		expect(
			describeNextStepBrief(
				offer,
				{ status: "offer", closedReason: null, createdAt: day(-9), appliedAt: day(-9), activity: [] },
				"en-US",
				"UTC",
				NOW,
			),
		).toBe("Reply to the offer · Overdue · was due Sep 26");
		const quiet = application({
			activity: [{ id: "s1", type: "stage", stage: "applied", at: day(-12) }],
			appliedAt: day(-12),
		});
		expect(line(quiet)).toBe("Send a follow-up · No reply in 12 days");
	});

	it("dates a follow-up without a time, and leaves undated steps undated", () => {
		expect(line(application({ followUpAt: day(3), followUpNote: "Email Priya" }))).toBe("Email Priya · Oct 1");
		expect(line(application())).toBe("Applied 3 days ago");
		expect(
			line(application({ status: "saved", activity: [{ id: "s", type: "stage", stage: "saved", at: day(-1) }] })),
		).toBe("Not applied yet");
	});
});

describe("deadlineDate", () => {
	it("leaves out this year by the account's clock, also for a day picked by hand read in UTC", () => {
		// 18:00 on 31 December 2026 in Los Angeles, already 2027 in UTC.
		const now = new Date("2027-01-01T02:00:00Z");
		const LA = "America/Los_Angeles";
		expect(deadlineDate("2026-12-01T12:00:00Z", "en-US", LA, now, "UTC")).toBe("Dec 1");
		expect(deadlineDate("2026-12-01T12:00:00Z", "en-US", LA, now)).toBe("Dec 1");
		expect(deadlineDate("2025-12-01T12:00:00Z", "en-US", LA, now, "UTC")).toBe("Dec 1, 2025");
	});
});

describe("asking someone they know for a referral", () => {
	const source = application({
		status: "saved",
		activity: [{ id: "s", type: "stage", stage: "saved", at: day(-4) }],
		referralContact: { id: "nadia", name: "Nadia Amsel", position: "Engineering Manager", connectedOn: "2019-03-14" },
	});
	const step = getNextStep(source, NOW);
	const line = { status: "saved", closedReason: null, createdAt: day(-4), appliedAt: day(-4), activity: [] } as const;
	const title = "Ask Nadia Amsel for a referral before you apply";

	it("reads the same in the detail sheet, the list and the Split row", () => {
		expect(describeNextStep(step, line, "en-US", "UTC")).toEqual({
			icon: "chat-text",
			title,
			sub: "Engineering Manager",
			tone: "normal",
		});
		const row = { ...line, activity: [] };
		expect(describeNextStepLine(step, row, "en-US", "UTC", NOW)).toEqual({
			title,
			sub: "Saved Sep 24",
			needsYou: false,
			muted: false,
		});
		expect(describeNextStepBrief(step, row, "en-US", "UTC", NOW)).toBe(title);
	});
});
