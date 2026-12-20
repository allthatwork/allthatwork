import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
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
	it("keeps a picked stage day across timezones while nearby instants follow the account's midnight", () => {
		const dates = fc.date({
			min: new Date("2000-01-01T00:00:00Z"),
			max: new Date("2039-12-31T23:59:59Z"),
			noInvalidDate: true,
		});
		fc.assert(
			fc.property(dates, (date) => {
				const day = date.toISOString().slice(0, 10);
				const noon = day + "T12:00:00.000Z";
				const previous = new Date(date.getTime() - 86_400_000).toISOString().slice(0, 10);
				const next = new Date(date.getTime() + 86_400_000).toISOString().slice(0, 10);
				// At noon UTC it is already tomorrow in Kiritimati. Only a recorded day stays put.
				expect(timelineDay(stage(noon), KIRITIMATI)).toBe(day);
				const note = { id: "n", type: "note", at: new Date(noon), text: "Update" } as const;
				expect(timelineDay(note, KIRITIMATI)).toBe(day);
				expect(timelineDay({ ...note, followedUp: { stageEntryId: null } }, KIRITIMATI)).toBe(next);
				expect(recordedDay(noon, KIRITIMATI)).toBe(day);
				expect(timelineDay(interview(noon), KIRITIMATI)).toBe(next);
				expect(timelineDay(stage(day + "T11:59:59.999Z"), KIRITIMATI)).toBe(next);
				expect(timelineDay(stage(day + "T12:00:00.001Z"), KIRITIMATI)).toBe(next);
				expect(timelineDay(stage(day + "T00:00:00Z"), LA)).toBe(previous);
			}),
			{ numRuns: 60, examples: [[new Date("2024-02-29T00:00:00Z")], [new Date("2026-12-31T00:00:00Z")]] },
		);
	});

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
