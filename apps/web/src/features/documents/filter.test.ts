import { describe, expect, it } from "vite-plus/test";
import { formatEdited } from "./filter";

describe("formatEdited", () => {
	it("says yesterday for an edit late last evening in the account's timezone, whatever the device's", () => {
		// Edited at 23:30 on 5 December in Los Angeles; now 10:00 on the 6th there, the same day in UTC.
		const edited = "2026-12-06T07:30:00Z";
		const now = Date.parse("2026-12-06T18:00:00Z");
		expect(formatEdited(edited, "en-US", "America/Los_Angeles", now)).toBe("yesterday");
		expect(formatEdited(edited, "en-US", "UTC", now)).not.toBe("yesterday");
	});

	it("names the weekday and then the date on the account's day", () => {
		// 23:30 on Tuesday 1 December in Los Angeles, already Wednesday in UTC.
		const edited = "2026-12-02T07:30:00Z";
		expect(formatEdited(edited, "en-US", "America/Los_Angeles", Date.parse("2026-12-04T18:00:00Z"))).toBe("Tuesday");
		expect(formatEdited(edited, "en-US", "America/Los_Angeles", Date.parse("2026-12-20T18:00:00Z"))).toBe("Dec 1");
		expect(formatEdited(edited, "en-US", "America/Los_Angeles", Date.parse("2027-02-20T18:00:00Z"))).toBe(
			"Dec 1, 2026",
		);
	});
});
