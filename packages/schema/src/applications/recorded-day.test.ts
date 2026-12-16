import { describe, expect, it } from "vite-plus/test";
import {
	dayKey,
	dayNumber,
	daysBetween,
	daysSinceRecorded,
	isWholeDay,
	recordedDay,
	recordedZone,
} from "./recorded-day";

describe("recorded days", () => {
	it("reads an evening instant on its day in the account's timezone", () => {
		// 23:30 on 5 December in Los Angeles.
		expect(isWholeDay("2026-12-06T07:30:00Z")).toBe(false);
		expect(recordedZone("2026-12-06T07:30:00Z", "America/Los_Angeles")).toBe("America/Los_Angeles");
		expect(recordedDay("2026-12-06T07:30:00Z", "America/Los_Angeles")).toBe("2026-12-05");
	});

	it("keeps a day picked by hand, stored at noon UTC, on that day east of the date line", () => {
		expect(isWholeDay("2026-12-06T12:00:00.000Z")).toBe(true);
		expect(recordedDay("2026-12-06T12:00:00Z", "Pacific/Kiritimati")).toBe("2026-12-06");
	});
});

describe("calendar days in a timezone", () => {
	const LA = "America/Los_Angeles";

	it("names the day a moment falls on, and reads an unknown zone as UTC", () => {
		expect(dayKey("2026-12-06T07:30:00Z", LA)).toBe("2026-12-05");
		expect(dayKey("2026-12-06T07:30:00Z", "UTC")).toBe("2026-12-06");
		expect(dayKey("2026-12-06T07:30:00Z", "Not/AZone")).toBe("2026-12-06");
		expect(dayNumber("1970-01-02T00:00:00Z", "UTC")).toBe(1);
	});

	it("counts calendar days, not 24-hour blocks: 23:30 to 00:05 is a day", () => {
		expect(daysBetween("2026-12-06T07:30:00Z", "2026-12-06T08:05:00Z", LA)).toBe(1);
		expect(daysBetween("2026-12-06T08:05:00Z", "2026-12-06T07:30:00Z", LA)).toBe(-1);
		// Across the spring-forward night, still one day.
		expect(daysBetween("2026-03-08T07:30:00Z", "2026-03-09T06:30:00Z", LA)).toBe(1);
	});

	it("counts from a day picked by hand on that day, whatever the account's timezone", () => {
		// Picked as 6 December (noon UTC); 7 December has begun in Kiritimati and is still the 6th in Los Angeles.
		expect(daysSinceRecorded("2026-12-06T12:00:00Z", "2026-12-06T11:30:00Z", "Pacific/Kiritimati")).toBe(1);
		expect(daysSinceRecorded("2026-12-06T12:00:00Z", "2026-12-07T07:00:00Z", LA)).toBe(0);
		// A move at 23:30 in Los Angeles, read at 00:05 there.
		expect(daysSinceRecorded("2026-12-06T07:30:00Z", "2026-12-06T08:05:00Z", LA)).toBe(1);
	});
});
