import { expect, it } from "vite-plus/test";
import { clockParts } from "./clock";

const read = (locale: string, hour: number) =>
	new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...clockParts(locale) }).format(
		new Date(Date.UTC(2026, 11, 18, hour, 5)),
	);

it.each([
	["en-US", "9:05 AM", "5:05 PM"],
	["en-GB", "09:05", "17:05"],
	["de", "09:05", "17:05"],
	["ja", "09:05", "17:05"],
])("a clock in %s reads %s and %s", (locale, morning, evening) => {
	expect(read(locale, 9)).toBe(morning);
	expect(read(locale, 17)).toBe(evening);
});
