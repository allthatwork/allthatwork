import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { describe, expect, it } from "vite-plus/test";
import { recordedDay } from "@reactive-resume/schema/applications/recorded-day";
import { recordedZone, timelineDay } from "./timeline-date";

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
		expect(recordedDay("2026-12-06T07:30:00Z", LA)).toBe("2026-12-05");
		expect(recordedZone("2026-12-06T07:30:00Z", LA)).toBe(LA);
	});

	it("keeps a whole day stored at noon UTC on its day, even east of the date line", () => {
		expect(timelineDay(stage("2026-12-06T12:00:00Z"), KIRITIMATI)).toBe("2026-12-06");
		expect(recordedDay("2026-12-06T12:00:00.000Z", KIRITIMATI)).toBe("2026-12-06");
		expect(recordedZone("2026-12-06T12:00:00Z", KIRITIMATI)).toBe("UTC");
	});

	it("reads an interview on the hour as an instant", () => {
		expect(timelineDay(interview("2026-12-05T12:00:00Z"), KIRITIMATI)).toBe("2026-12-06");
	});
});
