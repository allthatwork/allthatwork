import { describe, expect, it } from "vite-plus/test";
import {
	applicationsLayoutSchema,
	BOARD_COLUMN_WIDTH,
	DEFAULT_LIST_COLUMNS,
	DEFAULT_OPENING,
	LIST_COLUMN_MAX_WIDTH,
	LIST_COLUMN_WIDTHS,
	openingOf,
	readApplicationsLayout,
	resolveColumnsWithWidths,
	resolveListColumns,
} from "./layout";

describe("applicationsLayoutSchema", () => {
	it("accepts a full layout", () => {
		const layout = {
			sort: { sort: "added", dir: "desc" },
			listColumns: [{ id: "next", width: 180 }, { id: "added" }],
			boardColumnWidth: 420,
		};
		expect(applicationsLayoutSchema.parse(layout)).toEqual(layout);
	});

	it("accepts an empty layout", () => {
		expect(applicationsLayoutSchema.parse({})).toEqual({});
	});

	it("rejects a column shown twice, unknown columns and widths out of range", () => {
		expect(applicationsLayoutSchema.safeParse({ listColumns: [{ id: "fit" }, { id: "fit" }] }).success).toBe(false);
		expect(applicationsLayoutSchema.safeParse({ listColumns: [{ id: "role" }] }).success).toBe(false);
		expect(applicationsLayoutSchema.safeParse({ listColumns: [{ id: "next", width: 9000 }] }).success).toBe(false);
		expect(applicationsLayoutSchema.safeParse({ boardColumnWidth: 100 }).success).toBe(false);
		expect(applicationsLayoutSchema.safeParse({ sort: { sort: "salary", dir: "asc" } }).success).toBe(false);
	});
});

describe("readApplicationsLayout", () => {
	it("returns the defaults for nothing saved or something unreadable", () => {
		expect(readApplicationsLayout(null)).toEqual({});
		expect(readApplicationsLayout(undefined)).toEqual({});
		expect(readApplicationsLayout("nope")).toEqual({});
		expect(readApplicationsLayout([1, 2])).toEqual({});
	});

	it("keeps a valid sort and drops an invalid one", () => {
		expect(readApplicationsLayout({ sort: { sort: "tfit", dir: "asc" } }).sort).toEqual({ sort: "tfit", dir: "asc" });
		expect(readApplicationsLayout({ sort: { sort: "nonsense" } }).sort).toBeUndefined();
		expect(readApplicationsLayout({ sort: "added" }).sort).toBeUndefined();
	});

	it("drops unknown and repeated columns and clamps widths", () => {
		const layout = readApplicationsLayout({
			listColumns: [
				{ id: "retired" },
				{ id: "next", width: 10 },
				{ id: "next", width: 300 },
				{ id: "lane", width: 99_999 },
				{ id: "added", width: "wide" },
				"fit",
			],
		});
		expect(layout.listColumns).toEqual([
			{ id: "next", width: LIST_COLUMN_WIDTHS.next.min },
			{ id: "lane", width: LIST_COLUMN_MAX_WIDTH },
			{ id: "added" },
		]);
	});

	it("keeps an empty column list, which means Role only", () => {
		expect(readApplicationsLayout({ listColumns: [] }).listColumns).toEqual([]);
	});

	it("clamps the Board column width and ignores a non-number", () => {
		expect(readApplicationsLayout({ boardColumnWidth: 10 }).boardColumnWidth).toBe(BOARD_COLUMN_WIDTH.min);
		expect(readApplicationsLayout({ boardColumnWidth: 333.6 }).boardColumnWidth).toBe(334);
		expect(readApplicationsLayout({ boardColumnWidth: "400" }).boardColumnWidth).toBeUndefined();
	});
});

describe("resolveListColumns", () => {
	it("fills in the default columns and widths", () => {
		expect(resolveListColumns({})).toEqual(
			DEFAULT_LIST_COLUMNS.map((id) => ({ id, width: LIST_COLUMN_WIDTHS[id].width })),
		);
	});

	it("keeps the saved order and widths", () => {
		expect(resolveListColumns({ listColumns: [{ id: "added" }, { id: "next", width: 240 }] })).toEqual([
			{ id: "added", width: LIST_COLUMN_WIDTHS.added.width },
			{ id: "next", width: 240 },
		]);
	});
});

describe("columnWidths", () => {
	it("reads widths for any known column, clamped, and drops the rest", () => {
		expect(readApplicationsLayout({ columnWidths: { lane: 300, fit: 1, nope: 100, tags: "wide" } })).toEqual({
			columnWidths: { lane: 300, fit: LIST_COLUMN_WIDTHS.fit.min },
		});
	});

	it("gives a column its list width first, then the kept width, then the starting width", () => {
		const layout = {
			listColumns: [{ id: "lane" as const, width: 222 }, { id: "fit" as const }],
			columnWidths: { lane: 333, fit: 77 },
		};
		expect(resolveListColumns(layout)).toEqual([
			{ id: "lane", width: 222 },
			{ id: "fit", width: 77 },
		]);
		expect(resolveColumnsWithWidths(layout, ["tags", "lane"])).toEqual([
			{ id: "tags", width: LIST_COLUMN_WIDTHS.tags.width },
			{ id: "lane", width: 222 },
		]);
	});
});

describe("where Applications opens", () => {
	it("defaults to List in Split for an account that never chose", () => {
		expect(DEFAULT_OPENING).toEqual({ opensWith: "list", listLayout: "split" });
		expect(openingOf(readApplicationsLayout(null))).toEqual({ opensWith: "list", listLayout: "split" });
		expect(openingOf(readApplicationsLayout({ sort: { sort: "added", dir: "desc" } }))).toEqual(DEFAULT_OPENING);
	});

	it("reads a valid tab and List layout", () => {
		const layout = readApplicationsLayout({ opensWith: "calendar", listLayout: "table" });
		expect(layout).toEqual({ opensWith: "calendar", listLayout: "table" });
		expect(openingOf(layout)).toEqual({ opensWith: "calendar", listLayout: "table" });
	});

	it("counts an unknown tab or List layout as unset", () => {
		const layout = readApplicationsLayout({ opensWith: "kanban", listLayout: 2 });
		expect(layout).toEqual({});
		expect(openingOf(layout)).toEqual(DEFAULT_OPENING);
		expect(openingOf(readApplicationsLayout({ opensWith: "board", listLayout: "grid" }))).toEqual({
			opensWith: "board",
			listLayout: "split",
		});
	});

	it("saves only known values", () => {
		expect(applicationsLayoutSchema.parse({ opensWith: "insights", listLayout: "split" })).toEqual({
			opensWith: "insights",
			listLayout: "split",
		});
		expect(applicationsLayoutSchema.safeParse({ opensWith: "kanban" }).success).toBe(false);
		expect(applicationsLayoutSchema.safeParse({ listLayout: "grid" }).success).toBe(false);
	});
});
