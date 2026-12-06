import { describe, expect, it } from "vite-plus/test";
import { isHighSurrogate, largestFitting } from "./text";

describe("text", () => {
	it("knows which code unit opens a character pair", () => {
		const emoji = "😀";
		expect(isHighSurrogate(emoji.charCodeAt(0))).toBe(true);
		expect(isHighSurrogate(emoji.charCodeAt(1))).toBe(false);
		expect(isHighSurrogate("a".charCodeAt(0))).toBe(false);
	});

	it("finds the largest value that still fits", () => {
		expect(largestFitting(100, (n) => n * n <= 50)).toBe(7);
		expect(largestFitting(10, () => true)).toBe(10);
		expect(largestFitting(10, (n) => n === 0)).toBe(0);
		expect(largestFitting(0, () => true)).toBe(0);
	});
});
