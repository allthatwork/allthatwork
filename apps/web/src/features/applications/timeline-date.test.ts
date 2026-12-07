import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { describe, expect, it } from "vite-plus/test";
import { calendarDay, recordedZone, timelineDay, timelineEditDate } from "./timeline-date";

const LA = "America/Los_Angeles";
const KIRITIMATI = "Pacific/Kiritimati";
const stage = (at: string): ApplicationTimelineEntry => ({
	id: "s",
	type: "stage",
	stage: "applied",
	at: new Date(at),
});
const interview = (at: string) =>
	({ id: "i", type: "interview", kind: "technical", at: new Date(at) }) as unknown as ApplicationTimelineEntry;

describe("recorded days", () => {
	it("reads an evening move in the account's timezone", () => {
		// 23:30 on 5 December in Los Angeles.
		expect(timelineDay(stage("2026-12-06T07:30:00Z"), LA)).toBe("2026-12-05");
		expect(calendarDay("2026-12-06T07:30:00Z", LA)).toBe("2026-12-05");
		expect(recordedZone("2026-12-06T07:30:00Z", LA)).toBe(LA);
	});

	it("keeps a whole day stored at noon UTC on its day, even east of the date line", () => {
		expect(timelineDay(stage("2026-12-06T12:00:00Z"), KIRITIMATI)).toBe("2026-12-06");
		expect(calendarDay("2026-12-06T12:00:00.000Z", KIRITIMATI)).toBe("2026-12-06");
		expect(recordedZone("2026-12-06T12:00:00Z", KIRITIMATI)).toBe("UTC");
	});

	it("reads an interview on the hour as an instant", () => {
		expect(timelineDay(interview("2026-12-05T12:00:00Z"), KIRITIMATI)).toBe("2026-12-06");
	});
});

describe("Edit date on a timeline entry", () => {
	it("sends the UTC date that lands an evening entry on the picked local day", () => {
		const evening = stage("2026-12-06T07:30:00Z");
		// Unchanged: the same UTC date goes back, so nothing moves.
		expect(timelineEditDate(evening, "2026-12-05", LA)).toBe("2026-12-06");
		// A day earlier locally is a day earlier in UTC too.
		expect(timelineEditDate(evening, "2026-12-04", LA)).toBe("2026-12-05");
	});

	it.each([
		// 23:30 PST on Saturday 7 March, moved past the change to summer time.
		["2026-03-08T07:30:00Z", "2026-03-09"],
		// 00:30 PDT on Tuesday 10 March, moved back before it.
		["2026-03-10T07:30:00Z", "2026-03-07"],
	])("lands %s on the picked day %s across a daylight saving change", (at, picked) => {
		const entry = stage(at);
		const sent = timelineEditDate(entry, picked, LA);
		// The server keeps the UTC time and takes the sent UTC date.
		const stored = new Date(`${sent}T${new Date(at).toISOString().slice(11)}`);
		expect(timelineDay({ ...entry, at: stored }, LA)).toBe(picked);
	});

	it("sends a whole day as picked, even east of the date line", () => {
		expect(timelineEditDate(stage("2026-12-05T12:00:00Z"), "2026-12-01", LA)).toBe("2026-12-01");
		expect(timelineEditDate(stage("2026-12-05T12:00:00Z"), "2026-12-01", KIRITIMATI)).toBe("2026-12-01");
	});
});
