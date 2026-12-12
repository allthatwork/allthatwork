// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { forgetLaneMarks, laneMarksStorageKey, readLaneMarks, saveLaneChoice } from "./lane-mark-store";

beforeEach(() => {
	localStorage.clear();
	forgetLaneMarks();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("lane marks on this device", () => {
	it("keeps each account's choices apart", () => {
		expect(saveLaneChoice("account-a", "AI agents", { shape: "peaks", swatch: "rose" })).toBe(true);
		expect(readLaneMarks("account-a").marks).toEqual({ "ai agents": { shape: "peaks", swatch: "rose" } });
		expect(readLaneMarks("account-b").marks).toEqual({});
		expect(localStorage.getItem(laneMarksStorageKey("account-b"))).toBeNull();

		// A fresh tab reads them back from storage, still per account.
		forgetLaneMarks();
		expect(readLaneMarks("account-a").marks).toEqual({ "ai agents": { shape: "peaks", swatch: "rose" } });
		expect(readLaneMarks("account-b").marks).toEqual({});
	});

	it("stores a versioned map under a key that sign-out's cleanup leaves alone", () => {
		saveLaneChoice("account-a", "AI agents", { shape: "peaks", swatch: "rose" });
		const key = laneMarksStorageKey("account-a");
		expect(key).not.toMatch(/^(?:letter-sender:|reactive-resume:unsaved:|career[-:])/);
		expect(JSON.parse(localStorage.getItem(key) ?? "")).toEqual({
			v: 1,
			marks: { "ai agents": { shape: "peaks", swatch: "rose" } },
		});
	});

	it("reads back a lane named __proto__ after a reload", () => {
		expect(saveLaneChoice("account-a", "__proto__", { shape: "bookmark", swatch: "orange" })).toBe(true);
		forgetLaneMarks();
		expect(readLaneMarks("account-a").marks).toEqual({ ["__proto__"]: { shape: "bookmark", swatch: "orange" } });
		expect(Object.hasOwn(readLaneMarks("account-a").marks, "__proto__")).toBe(true);
	});

	it("falls back to the defaults when storage can't be read", () => {
		saveLaneChoice("account-a", "AI agents", { shape: "peaks", swatch: "rose" });
		forgetLaneMarks();
		vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
			throw new Error("SecurityError");
		});
		expect(readLaneMarks("account-a")).toEqual({ marks: {}, failed: false });
	});

	it("keeps the session's choice and reports the failure when storage can't be written", () => {
		const setItem = vi.fn(() => {
			throw new Error("QuotaExceededError");
		});
		vi.spyOn(window, "localStorage", "get").mockReturnValue({ ...localStorage, getItem: () => null, setItem });
		expect(saveLaneChoice("account-a", "AI agents", { shape: "peaks", swatch: "rose" })).toBe(false);
		expect(readLaneMarks("account-a")).toEqual({
			marks: { "ai agents": { shape: "peaks", swatch: "rose" } },
			failed: true,
		});

		vi.restoreAllMocks();
		expect(saveLaneChoice("account-a", "AI agents", { shape: "target", swatch: "teal" })).toBe(true);
		expect(readLaneMarks("account-a").failed).toBe(false);
	});
});
