// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import fc from "fast-check";
import { FONT_LIST_CHROME, FONT_ROW_HEIGHT, fontListArea, placeFontListIn } from "./font-list-placement";

afterEach(() => vi.unstubAllGlobals());

describe("placeFontListIn", () => {
	const area = { top: 56, bottom: 780 };

	it("fills the room between the field and the tab bar", () => {
		expect(placeFontListIn(area, { top: 200, bottom: 240 })).toEqual({ above: false, edge: 246, rowsHeight: 455 });
	});

	it("keeps four rows under the field, and opens above it with a pixel less", () => {
		expect(placeFontListIn(area, { top: 519, bottom: 559 })).toEqual({ above: false, edge: 565, rowsHeight: 136 });
		expect(placeFontListIn(area, { top: 520, bottom: 560 })).toEqual({ above: true, edge: 514, rowsHeight: 379 });
	});

	it("takes the larger side when neither has room for four rows", () => {
		expect(placeFontListIn({ top: 56, bottom: 320 }, { top: 150, bottom: 190 }).above).toBe(false);
		expect(placeFontListIn({ top: 56, bottom: 320 }, { top: 200, bottom: 240 }).above).toBe(true);
	});

	it("stays inside the area, also when the field has left it, with four rows whenever a side has room for them", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 100 }),
				fc.integer({ min: 250, max: 1200 }),
				fc.integer({ min: -600, max: 1800 }),
				(top, height, fieldTop) => {
					const area = { top, bottom: top + height };
					const field = { top: fieldTop, bottom: fieldTop + 40 };
					const { above, edge, rowsHeight } = placeFontListIn(area, field);
					const [first, last] = above
						? [edge - rowsHeight - FONT_LIST_CHROME, edge]
						: [edge, edge + rowsHeight + FONT_LIST_CHROME];
					expect(above ? last < field.top : first > field.bottom).toBe(true);
					// One row is the floor, for an area too small for any list.
					if (rowsHeight > FONT_ROW_HEIGHT) {
						expect(first).toBeGreaterThanOrEqual(area.top);
						expect(last).toBeLessThanOrEqual(area.bottom);
					}
					// The search box and four rows, 6px from the field and 5px from the edge.
					const enough = FONT_LIST_CHROME + 4 * FONT_ROW_HEIGHT + 11;
					const [under, over] = [area.bottom - field.bottom, field.top - area.top];
					if (Math.max(under, over) >= enough) expect(rowsHeight).toBeGreaterThanOrEqual(4 * FONT_ROW_HEIGHT);
					if (under >= enough) expect(above).toBe(false);
				},
			),
		);
	});
});

describe("fontListArea", () => {
	const fieldIn = (top: number, bottom: number) => {
		const main = document.createElement("main");
		main.getBoundingClientRect = () => new DOMRect(0, top, 390, bottom - top);
		return main.appendChild(document.createElement("button"));
	};

	it("is the editor between its bars", () => {
		vi.stubGlobal("visualViewport", { offsetTop: 0, height: 844 });
		expect(fontListArea(fieldIn(56, 779))).toEqual({ top: 56, bottom: 779 });
	});

	it("ends at the on-screen keyboard, also when the browser pans the page up", () => {
		vi.stubGlobal("visualViewport", { offsetTop: 100, height: 508 });
		expect(fontListArea(fieldIn(56, 779))).toEqual({ top: 100, bottom: 608 });
	});
});
