import type { FilterSearch } from "./filter-search";
import type { ApplicationFilters, ApplicationSort } from "@reactive-resume/schema/applications/filters";
import type { ListColumnId } from "@reactive-resume/schema/applications/layout";
import type { ApplicationView, ApplicationViewFilters } from "@reactive-resume/schema/applications/views";
import { sameFilters } from "./filter";
import { filtersFromSearch, hasFilterParams } from "./filter-search";

export const filtersOfView = (view: Pick<ApplicationView, "filters">): ApplicationFilters => ({
	...view.filters,
	stage: [...view.filters.stage],
	q: "",
});

export function viewFiltersOf(filters: ApplicationFilters): ApplicationViewFilters {
	const { q: _q, ...rest } = filters;
	return rest;
}

export type ScreenState = {
	filters: ApplicationFilters;
	sort: ApplicationSort;
	columns: readonly ListColumnId[];
};

const sameColumns = (a: readonly ListColumnId[], b: readonly ListColumnId[]) =>
	a.length === b.length && a.every((id, index) => id === b[index]);

export function isViewEdited(view: Pick<ApplicationView, "filters" | "layout">, screen: ScreenState): boolean {
	return (
		!sameFilters({ ...screen.filters, q: "" }, filtersOfView(view)) ||
		screen.sort.sort !== view.layout.sort.sort ||
		screen.sort.dir !== view.layout.sort.dir ||
		!sameColumns(screen.columns, view.layout.listColumns)
	);
}

export type TabState = {
	search: FilterSearch;
	viewId: string | null;
	viewColumns: ListColumnId[] | null;
};

export type Opening =
	| { kind: "address" }
	| { kind: "restore"; tab: TabState }
	| { kind: "view"; view: ApplicationView }
	| { kind: "all" }
	| { kind: "wait" };

type OpeningInput = {
	address: FilterSearch;
	stored: TabState | null;
	views: readonly ApplicationView[] | undefined;
};

const sameAddressFilters = (a: FilterSearch, b: FilterSearch) =>
	sameFilters(filtersFromSearch(a).filters, filtersFromSearch(b).filters);

export function openingFor({ address, stored, views }: OpeningInput): Opening {
	const fromLink = hasFilterParams(address);
	if (fromLink) {
		// Back to an older entry of the tab keeps that entry's own sort over the tab's newer one.
		return stored && sameAddressFilters(stored.search, address)
			? { kind: "restore", tab: { ...stored, search: { ...stored.search, sort: address.sort, dir: address.dir } } }
			: { kind: "address" };
	}
	if (stored) return { kind: "restore", tab: stored };
	if (views === undefined) return { kind: "wait" };
	const fallback = views.find((view) => view.isDefault);
	return fallback ? { kind: "view", view: fallback } : { kind: "all" };
}

export type TitleRowWidths = {
	row: number;
	title: number;
	tabs: number;
	views: number;
	actions: number;
};

export const VIEWS_BUTTON_MIN = 200;
const TITLE_GAP = 20;
const TABS_GAP = 12;
const ACTIONS_GAP = 12;

export function tabLabelsFit({ row, title, tabs, views, actions }: TitleRowWidths): boolean {
	const viewsPart = views > 0 ? TABS_GAP + Math.min(views, VIEWS_BUTTON_MIN) : 0;
	return title + TITLE_GAP + tabs + viewsPart + ACTIONS_GAP + actions <= row;
}
