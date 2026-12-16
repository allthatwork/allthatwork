import type { ApplicationsTab } from "@reactive-resume/schema/applications/layout";
import { APPLICATIONS_TABS } from "@reactive-resume/schema/applications/layout";

/** The TanStack history key of the entry the browser is on, so Back finds that entry's own record. */
export function currentHistoryKey(): string | null {
	const state = window.history.state as { __TSR_key?: unknown; key?: unknown } | null;
	const key = state?.__TSR_key ?? state?.key;
	return typeof key === "string" ? key : null;
}

/** Back and Forward can render Applications once more under the next page's address before it goes. */
export const onApplicationsPage = () => /^\/dashboard\/applications\/?$/.test(window.location.pathname);

/** Every key starts with this; sign-out clears them (`libs/auth/clear-account-data.ts`). */
export const RETURN_PLACE_PREFIX = "applications-return:";
const LAST_KEY = `${RETURN_PLACE_PREFIX}last`;
const ENTRIES_KEY = `${RETURN_PLACE_PREFIX}entries`;
const MAX_ENTRIES = 20;
const ORDER_SPAN = 25;

type View = ApplicationsTab;

/** Where the Applications page was left: ids and offsets only, never a job, resume or note. */
export type ReturnPlace = {
	account: string;
	view: View;
	/** The filters, search text and sort in effect when the page was left, as the route writes them. */
	search: string;
	/** The row under review: the open sheet's, else the focused row's. */
	selectedId: string | null;
	/** The sheet was open, so a phone comes back to it. */
	detail: boolean;
	/** A row on screen and its distance from the top of the window. */
	anchor: { id: string; top: number } | null;
	/** The rows around the selection, in screen order, to find a surviving neighbour. */
	order: string[];
	/** List groups folded shut. */
	collapsed: string[];
	/** The saved view on and its columns, so Back to this entry brings back its own view rather than the tab's newer one. */
	tab: { viewId: string | null; viewColumns: string[] | null };
};

/** A place, and whether it is the history entry's own (browser Back) or the tab's last list (a plain return). */
export type Found = { place: ReturnPlace; back: boolean };

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

/** History entries' own records, one object keyed by history key; the 20 latest are kept (Table's and Split's). */
export function keepLatest(entries: Record<string, unknown>, key: string, value: unknown) {
	const next = { ...entries };
	delete next[key];
	next[key] = value;
	const keys = Object.keys(next);
	for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete next[old];
	return next;
}

const readJson = (storage: Storage | null, key: string): unknown => {
	try {
		return JSON.parse(storage?.getItem(key) ?? "null");
	} catch {
		return null;
	}
};

const readEntries = (storage: Storage | null): Record<string, unknown> => {
	const value = readJson(storage, ENTRIES_KEY);
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};

function parsePlace(raw: unknown): ReturnPlace | null {
	try {
		const value = raw as Record<string, unknown> | null;
		if (!value || typeof value !== "object") return null;
		const { account, view, search, selectedId, detail, anchor, order, collapsed, tab } = value;
		const tabValue = tab as Record<string, unknown> | null | undefined;
		const tabOk =
			typeof tabValue === "object" &&
			tabValue !== null &&
			(tabValue.viewId === null || isString(tabValue.viewId)) &&
			(tabValue.viewColumns === null || isStrings(tabValue.viewColumns));
		const anchorOk =
			anchor === null ||
			(typeof anchor === "object" &&
				isString((anchor as Record<string, unknown>).id) &&
				Number.isFinite((anchor as Record<string, unknown>).top));
		if (
			!isString(account) ||
			!(APPLICATIONS_TABS as readonly unknown[]).includes(view) ||
			!isString(search) ||
			!(selectedId === null || isString(selectedId)) ||
			typeof detail !== "boolean" ||
			!anchorOk ||
			!isStrings(order) ||
			!isStrings(collapsed) ||
			!tabOk
		)
			return null;
		return value as ReturnPlace;
	} catch {
		return null;
	}
}

/** Keeps the place for this history entry (browser Back) and as the tab's last list (a plain return). */
export function savePlace(storage: Storage | null, historyKey: string | null, place: ReturnPlace) {
	try {
		if (!storage) return;
		storage.setItem(LAST_KEY, JSON.stringify(place));
		if (historyKey) storage.setItem(ENTRIES_KEY, JSON.stringify(keepLatest(readEntries(storage), historyKey, place)));
	} catch {}
}

export type Arrival = {
	account: string | undefined;
	historyKey: string | null;
	applicationId: string | undefined;
	create: boolean;
	/** The address names a view, filters, or a posting to save: a destination of its own. */
	explicit: boolean;
	/** Arrived in the app from the document editor: its back button is the only link that returns to the job under review. */
	fromEditor: boolean;
};

/**
 * Which place to bring back, if any. Back to a history entry finds that entry's own place; a plain return to
 * Applications in the same tab finds the last list. A link to a job (another one, or the same one from anywhere but
 * the editor's back button), Add, a view or filters wins, and a place from another account never applies.
 */
export function placeFor(storage: Storage | null, arrival: Arrival): Found | null {
	if (!arrival.account || arrival.create) return null;
	const entry = arrival.historyKey ? parsePlace(readEntries(storage)[arrival.historyKey]) : null;
	const place = entry ?? (arrival.explicit ? null : parsePlace(readJson(storage, LAST_KEY)));
	if (!place || place.account !== arrival.account) return null;
	if (arrival.applicationId && !(arrival.fromEditor && arrival.applicationId === place.selectedId)) return null;
	return { place, back: entry !== null };
}

/** A place comes back once: a reload or a later visit to the same entry starts from where the page is now. */
export function forgetPlace(storage: Storage | null, historyKey: string | null) {
	try {
		storage?.removeItem(LAST_KEY);
		if (!storage || !historyKey) return;
		const entries = readEntries(storage);
		delete entries[historyKey];
		storage.setItem(ENTRIES_KEY, JSON.stringify(entries));
	} catch {}
}

/** The row to land on: the one under review, else the next surviving neighbour, the previous one, then the first. */
export function landingRow(place: Pick<ReturnPlace, "selectedId" | "order">, shown: readonly string[]) {
	const present = new Set(shown);
	if (place.selectedId && present.has(place.selectedId)) return place.selectedId;
	const at = place.selectedId ? place.order.indexOf(place.selectedId) : -1;
	if (at >= 0) {
		const next = place.order.slice(at + 1).find((id) => present.has(id));
		if (next) return next;
		const previous = place.order
			.slice(0, at)
			.reverse()
			.find((id) => present.has(id));
		if (previous) return previous;
	}
	return shown[0] ?? null;
}

/** The ids kept as neighbours: up to 25 either side of the selection (or of the anchor). */
export function orderAround(ids: readonly string[], center: string | null) {
	const at = center ? ids.indexOf(center) : -1;
	if (at < 0) return ids.slice(0, ORDER_SPAN * 2 + 1);
	return ids.slice(Math.max(0, at - ORDER_SPAN), at + ORDER_SPAN + 1);
}
