import { describe, expect, it } from "vite-plus/test";
import { isoDay, msToSeconds, secondsToMs } from "./time";

describe("time", () => {
	it("converts between seconds and milliseconds", () => {
		expect(secondsToMs(120)).toBe(120_000);
		expect(msToSeconds(14_000)).toBe(14);
		expect(msToSeconds(1_500)).toBe(1.5);
	});

	it("gives the UTC calendar day", () => {
		expect(isoDay(new Date("2026-12-05T23:30:00-08:00"))).toBe("2026-12-06");
		expect(isoDay(new Date("2026-01-02T00:00:00Z"))).toBe("2026-01-02");
	});
});
