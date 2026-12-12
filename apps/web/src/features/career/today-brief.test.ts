import type { InterviewTimelineEntry } from "@reactive-resume/schema/applications/data";
import type { UpcomingApplicationEvent } from "@reactive-resume/schema/applications/upcoming";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { briefSummary, dayDistance, dayPeriod, featuredInterview, interviewsToday } from "./today-brief";

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});

type App = { id: string };
type Event = UpcomingApplicationEvent<App>;

const interview = (id: string, at: string): Event => ({
	key: `interview:${id}`,
	kind: "interview",
	application: { id: `app-${id}` },
	at: new Date(at),
	interview: { id, type: "interview", at, durationMinutes: 45 } as unknown as InterviewTimelineEntry,
});

describe("dayPeriod: the time of day on the account's clock", () => {
	const at = (clock: string) => dayPeriod(new Date(`2026-12-11T${clock}:00Z`), "UTC");

	it("splits the day at 05:00, 12:00, 17:00 and 21:00", () => {
		expect(at("04:59")).toBe("night");
		expect(at("05:00")).toBe("morning");
		expect(at("11:59")).toBe("morning");
		expect(at("12:00")).toBe("afternoon");
		expect(at("16:59")).toBe("afternoon");
		expect(at("17:00")).toBe("evening");
		expect(at("20:59")).toBe("evening");
		expect(at("21:00")).toBe("night");
		expect(at("23:59")).toBe("night");
	});

	it("counts midnight as night, never as hour 24", () => {
		expect(at("00:00")).toBe("night");
		expect(at("00:30")).toBe("night");
	});

	it("follows the account's timezone, not the device's", () => {
		// 18:00 UTC: evening in London, morning in Los Angeles, night in Tokyo (03:00 the next day).
		const instant = new Date("2026-12-11T18:00:00Z");
		expect(dayPeriod(instant, "Europe/London")).toBe("evening");
		expect(dayPeriod(instant, "America/Los_Angeles")).toBe("morning");
		expect(dayPeriod(instant, "Asia/Tokyo")).toBe("night");
		expect(dayPeriod(instant, "Asia/Kolkata")).toBe("night");
	});

	it("moves with daylight saving time", () => {
		// 16:30 UTC is 12:30 in New York in summer (EDT) and 11:30 in winter (EST).
		expect(dayPeriod(new Date("2026-07-01T16:30:00Z"), "America/New_York")).toBe("afternoon");
		expect(dayPeriod(new Date("2026-12-01T16:30:00Z"), "America/New_York")).toBe("morning");
	});
});

describe("dayDistance", () => {
	it("counts calendar days in the account's timezone across midnight", () => {
		const now = new Date("2026-12-11T23:30:00Z");
		// 00:15 UTC on the 12th is tomorrow in London but still the 11th, today, in Los Angeles.
		expect(dayDistance("2026-12-12T00:15:00Z", now, "Europe/London")).toBe(1);
		expect(dayDistance("2026-12-12T00:15:00Z", now, "America/Los_Angeles")).toBe(0);
	});
});

describe("interviewsToday", () => {
	const now = new Date("2026-12-11T09:00:00Z");

	it("counts the interviews still to come on the account's day", () => {
		const events = [
			interview("a", "2026-12-11T10:30:00Z"),
			interview("b", "2026-12-11T16:00:00Z"),
			interview("c", "2026-12-12T10:00:00Z"),
		];
		expect(interviewsToday(events, now, "UTC")).toBe(2);
	});

	it("counts an interview once, even when it's listed twice", () => {
		const events = [interview("a", "2026-12-11T10:30:00Z"), interview("a", "2026-12-11T10:30:00Z")];
		expect(interviewsToday(events, now, "UTC")).toBe(1);
	});

	it("leaves out follow-ups and offer deadlines", () => {
		const events: Event[] = [
			{
				key: "follow-up:x",
				kind: "follow-up",
				application: { id: "x" },
				at: new Date("2026-12-11T12:00:00Z"),
				note: "",
			},
			{ key: "offer:y", kind: "offer", application: { id: "y" }, at: new Date("2026-12-11T15:00:00Z") },
		];
		expect(interviewsToday(events, now, "UTC")).toBe(0);
	});

	it("uses the account's day: a call at 01:00 UTC tomorrow is tonight in New York", () => {
		const events = [interview("a", "2026-12-12T01:00:00Z")];
		expect(interviewsToday(events, now, "UTC")).toBe(0);
		expect(interviewsToday(events, now, "America/New_York")).toBe(1);
	});
});

describe("featuredInterview: Next up", () => {
	const now = new Date("2026-12-11T09:00:00Z");
	const events = [
		interview("soon", "2026-12-11T10:30:00Z"),
		interview("briefed", "2026-12-14T13:00:00Z"),
		interview("far", "2026-12-20T13:00:00Z"),
	];

	it("takes the soonest interview within a week", () => {
		expect(featuredInterview(events, now, "UTC", () => false)?.interview.id).toBe("soon");
	});

	it("lets the interview with a briefing lead", () => {
		expect(featuredInterview(events, now, "UTC", (id) => id === "briefed")?.interview.id).toBe("briefed");
	});

	it("shows nothing for interviews more than a week away", () => {
		expect(featuredInterview(events.slice(2), now, "UTC", () => false)).toBeUndefined();
	});
});

describe("briefSummary: the line under the date", () => {
	it("joins the nonzero counts with plural forms", () => {
		expect(briefSummary({ interviews: 1, attention: 2, unread: 0 })).toBe("1 interview · 2 need attention");
		expect(briefSummary({ interviews: 2, attention: 1, unread: 1 })).toBe(
			"2 interviews · 1 needs attention · 1 unread result",
		);
		expect(briefSummary({ interviews: 0, attention: 2, unread: 2 })).toBe("2 need attention · 2 unread results");
	});

	it("says nothing is due when every count is zero", () => {
		expect(briefSummary({ interviews: 0, attention: 0, unread: 0 })).toBe("Nothing due today");
	});

	it("shows nothing while the counts are loading, never a zero", () => {
		expect(briefSummary(undefined)).toBeUndefined();
	});
});
