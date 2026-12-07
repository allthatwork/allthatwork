import { describe, expect, it } from "vite-plus/test";
import { isWholeDay, recordedDay, recordedZone } from "./recorded-day";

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
