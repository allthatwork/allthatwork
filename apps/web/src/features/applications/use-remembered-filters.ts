import type { FilterSearch } from "./filter-search";
import type { Opening, TabState } from "./saved-views";
import type { ListColumnId } from "@reactive-resume/schema/applications/layout";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { useEffect, useEffectEvent, useState } from "react";
import { LIST_COLUMN_IDS } from "@reactive-resume/schema/applications/layout";
import {
	FILTER_SEARCH_KEYS,
	filterSearchSchema,
	hasFilterParams,
	REMEMBERED_SEARCH_KEYS,
	searchFromFilters,
} from "./filter-search";
import { filtersOfView, openingFor } from "./saved-views";

export const REMEMBERED_FILTERS_KEY = "applications-filters";

const getStorage = () => {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const readColumns = (value: unknown): ListColumnId[] | null =>
	Array.isArray(value)
		? [...new Set(value.filter((id): id is ListColumnId => (LIST_COLUMN_IDS as readonly unknown[]).includes(id)))]
		: null;

export function readTabState(storage: Storage | null): TabState | null {
	try {
		const raw = storage?.getItem(REMEMBERED_FILTERS_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		if (!isRecord(parsed)) return null;
		// Validate both storage formats like the route. A discarded param can never arrive to finish a restore.
		const rawSearch = parsed.v === 2 ? parsed.search : parsed;
		const search = isRecord(rawSearch) ? filterSearchSchema.parse(rawSearch) : {};
		const viewId = parsed.v === 2 && typeof parsed.viewId === "string" ? parsed.viewId : null;
		return {
			search: pickParams(search, viewId !== null),
			viewId,
			viewColumns: viewId ? readColumns(parsed.viewColumns) : null,
		};
	} catch {
		return null;
	}
}

function write(storage: Storage | null, state: TabState) {
	try {
		storage?.setItem(REMEMBERED_FILTERS_KEY, JSON.stringify({ v: 2, ...state }));
	} catch {}
}

const SORT_KEYS = ["sort", "dir"] as const;

function pickParams(search: FilterSearch, withSort: boolean): FilterSearch {
	const keys = withSort ? [...REMEMBERED_SEARCH_KEYS, ...SORT_KEYS] : REMEMBERED_SEARCH_KEYS;
	return Object.fromEntries(keys.flatMap((key) => (search[key] === undefined ? [] : [[key, search[key]]])));
}

const fullSearch = (search: FilterSearch): FilterSearch => ({
	...Object.fromEntries(FILTER_SEARCH_KEYS.map((key) => [key, undefined])),
	...search,
});

export type TabView = { viewId: string | null; viewColumns: ListColumnId[] | null };

const NO_VIEW: TabView = { viewId: null, viewColumns: null };

type RememberedFiltersOptions = {
	search: FilterSearch;
	views: readonly ApplicationView[] | undefined;
	onRestore: (search: FilterSearch) => void;
	/** Back to a history entry Applications was left from: that entry's own view and columns, over the tab's newer ones. */
	entryTab?: { viewId: string | null; viewColumns: readonly string[] | null } | null;
	storage?: Storage | null;
};

export function useRememberedFilters({ search, views, onRestore, entryTab, storage }: RememberedFiltersOptions) {
	const store = storage === undefined ? getStorage() : storage;
	const [tabView, setTabView] = useState<TabView>(() => {
		if (entryTab)
			return { viewId: entryTab.viewId, viewColumns: entryTab.viewId ? readColumns(entryTab.viewColumns) : null };
		const opening = openingFor({ address: search, stored: readTabState(store), views: undefined });
		return opening.kind === "restore" ? { viewId: opening.tab.viewId, viewColumns: opening.tab.viewColumns } : NO_VIEW;
	});
	// The entry's address already holds its own filters and sort.
	const [openingState, setOpeningState] = useState<"waiting" | "restoring" | "ready">(entryTab ? "ready" : "waiting");
	// A restore changes the address asynchronously. The view id can render before the filters do.
	const hasFilters = hasFilterParams(search);
	const restore = useEffectEvent(onRestore);
	const decide = useEffectEvent((): Opening => openingFor({ address: search, stored: readTabState(store), views }));

	const inView = tabView.viewId !== null;
	const params = pickParams(search, inView);
	const key = JSON.stringify([params, tabView]);
	const viewsLoaded = views !== undefined;

	useEffect(() => {
		if (openingState === "restoring" && !hasFilters) return;
		if (openingState === "waiting") {
			const opening = decide();
			if (opening.kind === "wait") return;
			if (opening.kind === "restore" || opening.kind === "view") {
				const target =
					opening.kind === "restore"
						? opening.tab.search
						: searchFromFilters(filtersOfView(opening.view), opening.view.layout.sort);
				if (opening.kind === "view") {
					// oxlint-disable-next-line react/set-state-in-effect -- the default view is known only once the views have loaded
					setTabView({ viewId: opening.view.id, viewColumns: null });
				}
				restore(fullSearch(target));
				if (!hasFilters && hasFilterParams(target)) {
					setOpeningState("restoring");
					return;
				}
			}
		}
		if (openingState !== "ready") {
			setOpeningState("ready");
			return;
		}
		const [current, view] = JSON.parse(key) as [FilterSearch, TabView];
		write(store, { search: current, ...view });
	}, [key, viewsLoaded, store, openingState, hasFilters]);

	return { ...tabView, setTabView, filtersReady: openingState === "ready" };
}
