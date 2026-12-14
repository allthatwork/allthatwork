// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	afterDelete,
	AUTO_ENTRIES,
	FRESH_MEMORY,
	planSelection,
	readDirectoryMemory,
	shownRecord,
	writeDirectoryMemory,
} from "./selection";

afterEach(() => sessionStorage.clear());

const ROWS = ["a", "b", "c", "d"];
const base = {
	wide: true,
	urlId: undefined,
	visible: ROWS,
	all: ROWS,
	seen: ROWS,
	urlChanged: false,
	remembered: null,
} as const;

describe("planSelection", () => {
	it("plans nothing until the list has loaded and the frame has measured itself", () => {
		expect(planSelection({ ...base, visible: undefined })).toEqual({ kind: "show" });
		expect(planSelection({ ...base, all: undefined })).toEqual({ kind: "show" });
		expect(planSelection({ ...base, wide: null })).toEqual({ kind: "show" });
	});

	it("selects the first row on a cold visit with both panes, the one shown last on a return, and nothing on one pane", () => {
		expect(planSelection(base)).toEqual({ kind: "select", id: "a" });
		expect(planSelection({ ...base, remembered: "c" })).toEqual({ kind: "select", id: "c" });
		// Remembered but hidden by the search: the first row the search shows.
		expect(planSelection({ ...base, remembered: "c", visible: ["b", "d"] })).toEqual({ kind: "select", id: "b" });
		expect(planSelection({ ...base, wide: false })).toEqual({ kind: "show" });
		expect(planSelection({ ...base, visible: [] })).toEqual({ kind: "show" });
	});

	it("moves to the first remaining row when the search hides the selected one, and to none when nothing matches", () => {
		expect(planSelection({ ...base, urlId: "c", visible: ["b", "d"] })).toEqual({ kind: "select", id: "b" });
		expect(planSelection({ ...base, urlId: "c", visible: [] })).toEqual({ kind: "select", id: null });
		// A phone shows the record it opened: the search is on the hidden list.
		expect(planSelection({ ...base, wide: false, urlId: "c", visible: ["b"] })).toEqual({ kind: "show" });
	});

	it("clears the search for a link or direct visit to a record the search hides", () => {
		expect(planSelection({ ...base, urlId: "c", visible: ["b"], urlChanged: true })).toEqual({ kind: "clear-search" });
		expect(planSelection({ ...base, wide: false, urlId: "c", visible: ["b"], urlChanged: true })).toEqual({
			kind: "clear-search",
		});
	});

	it("moves to the next row, else the previous, when the shown record is deleted, and to the list on one pane", () => {
		expect(planSelection({ ...base, urlId: "b", visible: ["a", "c", "d"], all: ["a", "c", "d"] })).toEqual({
			kind: "select",
			id: "c",
		});
		expect(planSelection({ ...base, urlId: "d", visible: ["a", "b", "c"], all: ["a", "b", "c"] })).toEqual({
			kind: "select",
			id: "c",
		});
		expect(planSelection({ ...base, wide: false, urlId: "b", visible: ["a"], all: ["a"] })).toEqual({
			kind: "select",
			id: null,
		});
	});

	it("shows an id the account doesn't have, so the details answer it as before", () => {
		expect(planSelection({ ...base, urlId: "zzz", urlChanged: true })).toEqual({ kind: "show" });
	});
});

it("shows the record being moved to, never the one being left", () => {
	expect(shownRecord({ kind: "select", id: "b" }, "a")).toBe("b");
	expect(shownRecord({ kind: "select", id: null }, "a")).toBeNull();
	expect(shownRecord({ kind: "clear-search" }, "a")).toBe("a");
	expect(shownRecord({ kind: "show" }, undefined)).toBeNull();
});

it("goes to the next row after a deletion, else the previous, and to the list on one pane", () => {
	expect(afterDelete(ROWS, "b", true)).toBe("c");
	expect(afterDelete(ROWS, "d", true)).toBe("c");
	expect(afterDelete(["a"], "a", true)).toBeNull();
	expect(afterDelete(ROWS, "b", false)).toBeNull();
});

describe("Directory memory", () => {
	it("keeps each tab's record, search and scroll apart, per account, for this browser tab", () => {
		writeDirectoryMemory("account-1", "companies", {
			id: "a",
			search: "north",
			listTop: 120,
			pageTop: 640,
			anchor: "b",
			anchorTop: -12,
			opened: "a",
			auto: [],
		});
		writeDirectoryMemory("account-1", "contacts", { ...FRESH_MEMORY, id: "m", search: "park", auto: ["k1"] });
		expect(readDirectoryMemory("account-1", "companies")).toEqual({
			id: "a",
			search: "north",
			listTop: 120,
			pageTop: 640,
			anchor: "b",
			anchorTop: -12,
			opened: "a",
			auto: [],
		});
		expect(readDirectoryMemory("account-1", "contacts").search).toBe("park");
		expect(readDirectoryMemory("account-2", "companies")).toEqual(FRESH_MEMORY);
		expect(sessionStorage.getItem("directory-split:account-1:companies")).not.toBeNull();
		expect(localStorage.getItem("directory-split:account-1:companies")).toBeNull();
	});

	it("reads damaged or foreign values as a fresh start", () => {
		sessionStorage.setItem("directory-split:account-1:companies", "{not json");
		expect(readDirectoryMemory("account-1", "companies")).toEqual(FRESH_MEMORY);
		sessionStorage.setItem(
			"directory-split:account-1:companies",
			JSON.stringify({
				id: 4,
				search: null,
				listTop: -3,
				pageTop: "x",
				anchor: 7,
				anchorTop: "far",
				auto: ["k", 2, ...Array.from({ length: 40 }, (_, i) => `e${i}`)],
			}),
		);
		const read = readDirectoryMemory("account-1", "companies");
		expect(read).toMatchObject({ id: null, search: "", listTop: 0, pageTop: 0, anchor: null, anchorTop: 0 });
		expect(read.auto).toHaveLength(AUTO_ENTRIES);
		expect(read.auto.at(-1)).toBe("e39");
	});
});
