import { describe, expect, it, vi } from "vite-plus/test";
import {
	defaultLaneChoice,
	distinctSecondaryLane,
	LANE_MARKS_MAX,
	LANE_SHAPES,
	LANE_SWATCHES,
	laneKey,
	parseLaneMarks,
	resolveLaneMark,
	serializeLaneMarks,
	withLaneChoice,
} from "./lane-marks";

describe("resolveLaneMark", () => {
	it("gives the three named lanes their own marks, either spelling of platform included", () => {
		expect(resolveLaneMark("Platform + reliability")).toMatchObject({ shape: "layers", swatch: "blue" });
		expect(resolveLaneMark("Platform / reliability")).toMatchObject({ shape: "layers", swatch: "blue" });
		expect(resolveLaneMark("AI agents")).toMatchObject({ shape: "nodes", swatch: "purple" });
		expect(resolveLaneMark("Solutions architecture")).toMatchObject({ shape: "hierarchy", swatch: "teal" });
	});

	it("matches the primary lane trimmed and case-insensitively, keeping its own spelling as the name", () => {
		expect(resolveLaneMark("  ai AGENTS ")).toEqual({
			kind: "lane",
			name: "ai AGENTS",
			key: "ai agents",
			shape: "nodes",
			swatch: "purple",
			custom: false,
		});
	});

	it("keeps the named defaults whatever the browser's locale (Turkish lowercases I to a dotless ı)", () => {
		const turkish = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
			return this.replaceAll("I", "ı").toLowerCase();
		});
		expect(resolveLaneMark("AI agents")).toMatchObject({ shape: "nodes", swatch: "purple" });
		turkish.mockRestore();
	});

	it("gives an application without a primary lane the neutral mark", () => {
		expect(resolveLaneMark(null)).toEqual({ kind: "none" });
		expect(resolveLaneMark(undefined)).toEqual({ kind: "none" });
		expect(resolveLaneMark("   ")).toEqual({ kind: "none" });
	});

	it("uses the device's choice for the lane over its default", () => {
		const marks = { "ai agents": { shape: "peaks", swatch: "rose" } } as const;
		expect(resolveLaneMark("AI Agents", marks)).toMatchObject({ shape: "peaks", swatch: "rose", custom: true });
		expect(resolveLaneMark("Data platform", marks)).toMatchObject({ custom: false });
	});

	it("doesn't read a stored entry from the object prototype", () => {
		expect(resolveLaneMark("constructor")).toMatchObject({ custom: false });
	});
});

describe("defaultLaneChoice", () => {
	it("gives any other name a stable mark from the six shapes and swatches, whatever the profile order", () => {
		const names = ["Data platform", "Developer experience", "Security", "Machine learning", "Edge"];
		const first = names.map(defaultLaneChoice);
		const again = names.toReversed().map(defaultLaneChoice).toReversed();
		expect(again).toEqual(first);
		for (const choice of first) {
			expect(LANE_SHAPES).toContain(choice.shape);
			expect(LANE_SWATCHES).toContain(choice.swatch);
		}
		expect(defaultLaneChoice(" data PLATFORM")).toEqual(defaultLaneChoice("Data platform"));
	});

	it("never gives another name one of the three named lanes' marks", () => {
		const named = ["layers blue", "nodes purple", "hierarchy teal"];
		for (let index = 0; index < 500; index++) {
			const choice = defaultLaneChoice(`Lane ${index}`);
			expect(named).not.toContain(`${choice.shape} ${choice.swatch}`);
		}
	});

	it("spreads names over more than one shape and swatch", () => {
		const choices = Array.from({ length: 40 }, (_, index) => defaultLaneChoice(`Lane ${index}`));
		expect(new Set(choices.map((choice) => choice.shape)).size).toBeGreaterThan(3);
		expect(new Set(choices.map((choice) => choice.swatch)).size).toBeGreaterThan(3);
	});
});

describe("distinctSecondaryLane", () => {
	it("mentions the secondary lane only when it's a different lane", () => {
		expect(distinctSecondaryLane("AI agents", " Solutions architecture ")).toBe("Solutions architecture");
		expect(distinctSecondaryLane("AI agents", "ai AGENTS")).toBeNull();
		expect(distinctSecondaryLane("AI agents", "  ")).toBeNull();
		expect(distinctSecondaryLane(null, "AI agents")).toBe("AI agents");
	});
});

describe("stored lane marks", () => {
	it("round-trips a versioned map", () => {
		const marks = { "ai agents": { shape: "peaks", swatch: "rose" } } as const;
		expect(parseLaneMarks(serializeLaneMarks(marks))).toEqual(marks);
		expect(JSON.parse(serializeLaneMarks(marks))).toMatchObject({ v: 1 });
	});

	it("falls back to no choices when the stored value can't be read", () => {
		expect(parseLaneMarks(null)).toEqual({});
		expect(parseLaneMarks("{not json")).toEqual({});
		expect(parseLaneMarks("[]")).toEqual({});
		expect(parseLaneMarks(JSON.stringify({ v: 2, marks: { a: { shape: "layers", swatch: "blue" } } }))).toEqual({});
	});

	it("drops each invalid entry on its own and keeps the rest", () => {
		const raw = JSON.stringify({
			v: 1,
			marks: {
				"ai agents": { shape: "peaks", swatch: "rose" },
				"bad shape": { shape: "logo", swatch: "blue" },
				"bad swatch": { shape: "layers", swatch: "#ff0000" },
				"Not Normalized": { shape: "layers", swatch: "blue" },
				[`${"x".repeat(101)}`]: { shape: "layers", swatch: "blue" },
				extra: { shape: "target", swatch: "teal", url: "https://example.com/logo.png" },
				nothing: null,
			},
		});
		expect(parseLaneMarks(raw)).toEqual({
			"ai agents": { shape: "peaks", swatch: "rose" },
			extra: { shape: "target", swatch: "teal" },
		});
	});

	it("round-trips lane names that are also object property names, __proto__ included", () => {
		let marks = {};
		for (const name of ["__proto__", "constructor", "toString"]) {
			marks = withLaneChoice(marks, name, { shape: "bookmark", swatch: "orange" }) ?? marks;
		}
		const read = parseLaneMarks(serializeLaneMarks(marks));
		expect(Object.keys(read).toSorted()).toEqual(["__proto__", "constructor", "tostring"]);
		expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
		for (const name of ["__proto__", "constructor", "toString"]) {
			expect(resolveLaneMark(name, read)).toMatchObject({ shape: "bookmark", swatch: "orange", custom: true });
		}
		// Back to the default removes it, and the others stay.
		const reset = withLaneChoice(read, "__proto__", defaultLaneChoice("__proto__")) ?? {};
		expect(resolveLaneMark("__proto__", parseLaneMarks(serializeLaneMarks(reset)))).toMatchObject({ custom: false });
		expect(resolveLaneMark("constructor", reset)).toMatchObject({ custom: true });
	});

	it("keeps at most the limit", () => {
		const marks = Object.fromEntries(
			Array.from({ length: LANE_MARKS_MAX + 5 }, (_, index) => [`lane ${index}`, { shape: "peaks", swatch: "rose" }]),
		);
		expect(Object.keys(parseLaneMarks(JSON.stringify({ v: 1, marks })))).toHaveLength(LANE_MARKS_MAX);
	});
});

describe("withLaneChoice", () => {
	it("stores a choice under the lane's key and removes it when the lane goes back to its default", () => {
		const chosen = withLaneChoice({}, "AI Agents", { shape: "peaks", swatch: "rose" });
		expect(chosen).toEqual({ "ai agents": { shape: "peaks", swatch: "rose" } });
		expect(withLaneChoice(chosen ?? {}, "AI agents", defaultLaneChoice("AI agents"))).toEqual({});
	});

	it("keys a renamed lane by its new name", () => {
		const before = withLaneChoice({}, "AI agents", { shape: "peaks", swatch: "rose" }) ?? {};
		expect(resolveLaneMark("Agent systems", before)).toMatchObject({ custom: false });
		expect(laneKey("Agent systems")).not.toBe(laneKey("AI agents"));
	});

	it("refuses a new lane past the limit rather than dropping an older choice", () => {
		const full = Object.fromEntries(
			Array.from(
				{ length: LANE_MARKS_MAX },
				(_, index) => [`lane ${index}`, { shape: "peaks", swatch: "rose" }] as const,
			),
		);
		expect(withLaneChoice(full, "one more", { shape: "peaks", swatch: "rose" })).toBeNull();
		expect(withLaneChoice(full, "lane 0", { shape: "target", swatch: "teal" })).not.toBeNull();
	});
});
