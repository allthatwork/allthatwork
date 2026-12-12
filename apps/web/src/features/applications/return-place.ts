/** Every key starts with this; sign-out clears them (`libs/auth/clear-account-data.ts`). */
export const RETURN_PLACE_PREFIX = "applications-return:";
const LAST_KEY = `${RETURN_PLACE_PREFIX}last`;
const ENTRIES_KEY = `${RETURN_PLACE_PREFIX}entries`;
const entryKey = (key: string) => `${RETURN_PLACE_PREFIX}entry:${key}`;
const MAX_ENTRIES = 20;
const ORDER_SPAN = 25;

const VIEWS = ["board", "list", "insights", "calendar"] as const;
type View = (typeof VIEWS)[number];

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
};

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function parsePlace(raw: string | null | undefined): ReturnPlace | null {
	try {
		const value = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
		if (!value || typeof value !== "object") return null;
		const { account, view, search, selectedId, detail, anchor, order, collapsed } = value;
		const anchorOk =
			anchor === null ||
			(typeof anchor === "object" &&
				isString((anchor as Record<string, unknown>).id) &&
				Number.isFinite((anchor as Record<string, unknown>).top));
		if (
			!isString(account) ||
			!(VIEWS as readonly unknown[]).includes(view) ||
			!isString(search) ||
			!(selectedId === null || isString(selectedId)) ||
			typeof detail !== "boolean" ||
			!anchorOk ||
			!isStrings(order) ||
			!isStrings(collapsed)
		)
			return null;
		return value as ReturnPlace;
	} catch {
		return null;
	}
}

const read = (storage: Storage | null, key: string) => {
	try {
		return parsePlace(storage?.getItem(key));
	} catch {
		return null;
	}
};

/** Keeps the place for this history entry (browser Back) and as the tab's last list (a plain return). */
export function savePlace(storage: Storage | null, historyKey: string | null, place: ReturnPlace) {
	try {
		if (!storage) return;
		const value = JSON.stringify(place);
		storage.setItem(LAST_KEY, value);
		if (!historyKey) return;
		const kept = JSON.parse(storage.getItem(ENTRIES_KEY) ?? "[]") as unknown;
		const keys = [...(isStrings(kept) ? kept.filter((key) => key !== historyKey) : []), historyKey];
		for (const old of keys.splice(0, Math.max(0, keys.length - MAX_ENTRIES))) storage.removeItem(entryKey(old));
		storage.setItem(entryKey(historyKey), value);
		storage.setItem(ENTRIES_KEY, JSON.stringify(keys));
	} catch {}
}

export type Arrival = {
	account: string | undefined;
	historyKey: string | null;
	applicationId: string | undefined;
	create: boolean;
	/** The address names a view, filters, or a posting to save: a destination of its own. */
	explicit: boolean;
};

/**
 * Which place to bring back, if any. Back to a history entry finds that entry's own place; a plain return to
 * Applications in the same tab finds the last list. A link to another job, Add, a view or filters wins, and a place
 * from another account never applies.
 */
export function placeFor(storage: Storage | null, arrival: Arrival): ReturnPlace | null {
	if (!arrival.account || arrival.create) return null;
	const back = arrival.historyKey ? read(storage, entryKey(arrival.historyKey)) : null;
	const place = back ?? (arrival.explicit ? null : read(storage, LAST_KEY));
	if (!place || place.account !== arrival.account) return null;
	if (arrival.applicationId && arrival.applicationId !== place.selectedId) return null;
	return place;
}

/** A place comes back once: a reload or a later visit to the same entry starts from where the page is now. */
export function forgetPlace(storage: Storage | null, historyKey: string | null) {
	try {
		storage?.removeItem(LAST_KEY);
		if (historyKey) storage?.removeItem(entryKey(historyKey));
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
