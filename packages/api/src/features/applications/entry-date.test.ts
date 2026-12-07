import { describe, expect, it } from "vite-plus/test";
import { entryAtOnLocalDay } from "./entry-date";

const day = (at: Date, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(at);

describe("entryAtOnLocalDay", () => {
	it("keeps an evening entry on the picked day in Los Angeles, at its clock time", () => {
		// 23:30 on 5 December in Los Angeles, already 6 December in UTC.
		const evening = new Date("2026-12-06T07:30:12.345Z");
		expect(entryAtOnLocalDay("2026-12-05", evening, "America/Los_Angeles")).toEqual(evening);
		expect(entryAtOnLocalDay("2026-12-04", evening, "America/Los_Angeles")).toEqual(
			new Date("2026-12-05T07:30:12.345Z"),
		);
	});

	it("lands an evening entry on the day Denver springs forward", () => {
		// 22:33 MST on 6 December; 8 March 2026 has no 02:00 to 03:00 in Denver.
		const evening = new Date("2026-12-07T05:33:00Z");
		const moved = entryAtOnLocalDay("2026-03-08", evening, "America/Denver");
		expect(moved).toEqual(new Date("2026-03-09T04:33:00Z"));
		if (!moved) throw new Error("no instant");
		expect(day(moved, "America/Denver")).toBe("2026-03-08");
	});

	it("moves a clock time the day skips on by an hour", () => {
		const night = new Date("2026-12-07T09:30:00Z"); // 02:30 MST
		const moved = entryAtOnLocalDay("2026-03-08", night, "America/Denver");
		expect(moved).toEqual(new Date("2026-03-08T09:30:00Z")); // 03:30 MDT
		if (!moved) throw new Error("no instant");
		expect(day(moved, "America/Denver")).toBe("2026-03-08");
	});

	it("keeps a day picked by hand at noon UTC, even east of the date line", () => {
		expect(entryAtOnLocalDay("2026-12-01", new Date("2026-12-05T12:00:00Z"), "Pacific/Kiritimati")).toEqual(
			new Date("2026-12-01T12:00:00Z"),
		);
	});

	it("refuses a day that doesn't exist", () => {
		expect(entryAtOnLocalDay("2026-02-30", new Date("2026-12-06T07:30:00Z"), "America/Los_Angeles")).toBeNull();
		expect(entryAtOnLocalDay("2026-02-30", new Date("2026-12-05T12:00:00Z"), "America/Los_Angeles")).toBeNull();
	});
});
