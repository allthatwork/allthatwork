import { nextSelection } from "@/components/calm/split-frame";
import { readPreference, writePreference } from "@/libs/device-preference";

export type DirectorySection = "companies" | "contacts";

/**
 * What a Directory tab keeps for this browser tab and account: the record last shown, the search, where its list pane
 * was scrolled (both panes showing), where the page's list was when the tab was left or a record opened (one pane: the
 * page offset, and the first row in view with how far down the screen it sat), and the history entries whose record
 * was selected for the reader rather than chosen. Ids, keys and offsets only.
 */
export type DirectoryMemory = {
	id: string | null;
	search: string;
	listTop: number;
	pageTop: number;
	anchor: string | null;
	anchorTop: number;
	/** The record a phone opened from this list, while it's open: Back from it returns to the list's place. */
	opened: string | null;
	auto: string[];
};

export const FRESH_MEMORY: DirectoryMemory = {
	id: null,
	search: "",
	listTop: 0,
	pageTop: 0,
	anchor: null,
	anchorTop: 0,
	opened: null,
	auto: [],
};
/** How many selected-for-you history entries a tab remembers. */
export const AUTO_ENTRIES = 30;

const memoryKey = (accountId: string, section: DirectorySection) => `directory-split:${accountId}:${section}`;
const offset = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

export function readDirectoryMemory(accountId: string, section: DirectorySection): DirectoryMemory {
	try {
		const value = JSON.parse(readPreference(memoryKey(accountId, section), "sessionStorage") ?? "null") as Partial<
			Record<keyof DirectoryMemory, unknown>
		> | null;
		return {
			id: typeof value?.id === "string" ? value.id : null,
			search: typeof value?.search === "string" ? value.search : "",
			listTop: offset(value?.listTop),
			pageTop: offset(value?.pageTop),
			anchor: typeof value?.anchor === "string" ? value.anchor : null,
			anchorTop: typeof value?.anchorTop === "number" && Number.isFinite(value.anchorTop) ? value.anchorTop : 0,
			opened: typeof value?.opened === "string" ? value.opened : null,
			auto: Array.isArray(value?.auto)
				? value.auto.filter((key): key is string => typeof key === "string").slice(-AUTO_ENTRIES)
				: [],
		};
	} catch {
		return FRESH_MEMORY;
	}
}

export function writeDirectoryMemory(accountId: string, section: DirectorySection, memory: DirectoryMemory) {
	writePreference(memoryKey(accountId, section), JSON.stringify(memory), "sessionStorage");
}

/**
 * - `show`: show what the address names (on one pane with no id, the list).
 * - `select`: put this record in the address instead, replacing the entry (`null`: none, so the detail clears).
 * - `clear-search`: the address names a record the search hides; a link or a direct visit wins over the search.
 */
export type SelectionPlan = { kind: "show" } | { kind: "select"; id: string | null } | { kind: "clear-search" };

type PlanInput = {
	/** Both panes show; `null` until the frame has measured itself. */
	wide: boolean | null;
	/** The record the address names. */
	urlId: string | undefined;
	/** The rows the search shows, in list order; `undefined` while the list loads. */
	visible: readonly string[] | undefined;
	/** Every row of this tab; `undefined` while the list loads. */
	all: readonly string[] | undefined;
	/** The rows shown the last time the address was settled. */
	seen: readonly string[];
	/** The address changed since it was last settled (a link, Back, a direct visit). */
	urlChanged: boolean;
	/** The record this tab showed last, for a return in the same browser tab. */
	remembered: string | null;
};

/**
 * Which record the Directory shows. With both panes, a visit naming no record selects the one this tab showed last,
 * else the first row; a search that hides the selected record moves to the first remaining one; a deleted record gives
 * way to the next row, else the previous. An address that names a record the search hides clears the search. An id
 * the account doesn't have is shown, so the detail's missing-record handling answers it.
 */
export function planSelection({ wide, urlId, visible, all, seen, urlChanged, remembered }: PlanInput): SelectionPlan {
	if (!visible || !all || wide === null) return { kind: "show" };
	if (urlId === undefined) {
		if (!wide) return { kind: "show" };
		const target = remembered && visible.includes(remembered) ? remembered : (visible[0] ?? null);
		return target ? { kind: "select", id: target } : { kind: "show" };
	}
	if (visible.includes(urlId)) return { kind: "show" };
	if (all.includes(urlId)) {
		if (urlChanged) return { kind: "clear-search" };
		return wide ? { kind: "select", id: visible[0] ?? null } : { kind: "show" };
	}
	if (seen.includes(urlId)) return { kind: "select", id: wide ? nextSelection(seen, visible, urlId) : null };
	return { kind: "show" };
}

/** The record to show for a plan: the one being moved to, never the one being left. */
export function shownRecord(plan: SelectionPlan, urlId: string | undefined) {
	return plan.kind === "select" ? plan.id : (urlId ?? null);
}

/** Where to go after deleting a record: the next row, else the previous (both panes); the list (one pane). */
export function afterDelete(visible: readonly string[], id: string, wide: boolean) {
	if (!wide) return null;
	return nextSelection(
		visible,
		visible.filter((row) => row !== id),
		id,
	);
}
