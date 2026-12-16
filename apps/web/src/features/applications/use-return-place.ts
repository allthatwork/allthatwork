import type { Arrival, Found, ReturnPlace } from "./return-place";
import type { RefObject } from "react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import {
	currentHistoryKey,
	forgetPlace,
	landingRow,
	onApplicationsPage,
	orderAround,
	placeFor,
	savePlace,
} from "./return-place";
import { RESTORED_FOCUS_ATTRIBUTE } from "@/components/layout/navigation-focus";
import { getAccountId } from "@/libs/auth/account-scope";

const getStorage = () => {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
};

const GROUP_PREFIX = "applications-group-";

// A row held in place after it stopped matching the filters (faded, "Doesn't match the filters now") counts as gone.
const shownRows = (collection: HTMLElement | null) =>
	Array.from(collection?.querySelectorAll<HTMLElement>("[data-application-id]:not([data-stale])") ?? []).filter(
		(row) => row.getClientRects().length > 0,
	);

const idOf = (row: Element) => (row as HTMLElement).dataset.applicationId ?? "";

const onScreen = (row: HTMLElement) => {
	const box = row.getBoundingClientRect();
	// The Board scrolls sideways too: a card past the right edge isn't on screen.
	return box.bottom > 0 && box.top < window.innerHeight && box.right > 0 && box.left < window.innerWidth;
};

const isTyping = (element: Element | null) =>
	element instanceof HTMLElement &&
	(element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));

/**
 * The row under review (the open sheet's, else Split's selected row, else the focused row, else the row focused last
 * before focus left the page for the navigation), the rows around it, a row on screen with its offset, and the folded
 * groups.
 */
function measurePlace(collection: HTMLElement | null, selectedId: string | null, reviewedId: string | null) {
	const rows = shownRows(collection);
	const ids = rows.map(idOf);
	const focused = document.activeElement?.closest("[data-application-id]");
	const focusedId = focused && collection?.contains(focused) ? idOf(focused) : null;
	const current = collection
		?.querySelector('[data-application-open][aria-current="true"]')
		?.closest("[data-application-id]");
	const currentId = current ? idOf(current) : null;
	const selected = selectedId ?? currentId ?? focusedId ?? (reviewedId && ids.includes(reviewedId) ? reviewedId : null);
	const visible = rows.filter(onScreen);
	const anchorRow = visible.find((row) => idOf(row) === selected) ?? visible[0];
	const anchor = anchorRow ? { id: idOf(anchorRow), top: Math.round(anchorRow.getBoundingClientRect().top) } : null;
	const collapsed = Array.from(
		collection?.querySelectorAll<HTMLElement>(`[id^="${GROUP_PREFIX}"][aria-expanded="false"]`) ?? [],
	).map((button) => button.id.slice(GROUP_PREFIX.length));
	return { selectedId: selected, anchor, order: orderAround(ids, selected ?? anchor?.id ?? null), collapsed };
}

export type ReturnArrival = {
	key: string | null;
	found: Found | null;
	/** Came back by the editor's back button to the job under review: the route leaves `?applicationId` to the place. */
	linked: boolean;
};

/**
 * Decides on arrival, before the tab's remembered filters run, which place applies: the history entry's own on Back,
 * the tab's last list on a plain return, none for any other destination. Fixed for the visit.
 */
export function useReturnArrival(arrival: Omit<Arrival, "historyKey">, storage?: Storage | null): ReturnArrival {
	const store = storage === undefined ? getStorage() : storage;
	const [state] = useState(() => {
		const key = currentHistoryKey();
		const found = placeFor(store, { ...arrival, historyKey: key });
		return { key, found, linked: found !== null && arrival.applicationId !== undefined };
	});
	return state;
}

type ReturnPlaceOptions = {
	arrival: ReturnArrival;
	account: string | undefined;
	view: ReturnPlace["view"];
	/** The saved view on and its columns, kept per history entry. */
	tab: ReturnPlace["tab"];
	/** The filters, search text and sort in effect; the place comes back only once they match. */
	signature: string;
	selectedId: string | null;
	/** The rows are loaded and no request is on its way. */
	ready: boolean;
	/** Reads the list again on a return, so a job removed or changed elsewhere meanwhile is already gone or moved. */
	refetch: () => Promise<unknown>;
	phone: boolean;
	/** List shows Split, which brings back its own role, section and scroll. */
	split: boolean;
	collectionRef: RefObject<HTMLElement | null>;
	pageRef: RefObject<HTMLElement | null>;
	onView: (view: ReturnPlace["view"]) => void;
	/** Arrived from the navigation: the tab is the account's setting, so the place's tab doesn't come back. */
	tabFromSetting?: boolean;
	onReopen: (id: string) => void;
	/** Whether a job is still there (in the list read again), shown as a row or not. */
	exists: (id: string) => boolean;
	storage?: Storage | null;
};

/**
 * Keeps the place in Applications across a same-tab trip (workspace, document editor, any other page) and brings it
 * back once: the view, and in Table the row under review by id (or a surviving neighbour), its offset on screen,
 * folded groups, and the sheet on a phone that left from it. Split brings back its own role and section. Returns the
 * groups to fold and the row to mark.
 */
export function useReturnPlace(options: ReturnPlaceOptions) {
	const { arrival, account, view, signature, ready, collectionRef } = options;
	const store = options.storage === undefined ? getStorage() : options.storage;
	const { key } = arrival;
	const place = arrival.found?.place ?? null;
	const pending = useRef(place);
	const reviewed = useRef<string | null>(null);
	const [landedId, setLandedId] = useState<string | null>(null);
	const [fresh, setFresh] = useState(!place);
	// The user scrolled, typed or clicked before the rows arrived: nothing moves them, in Table or in Split.
	const [moved, setMoved] = useState(false);
	// Handed to the List once: a List rebuilt later in the visit opens its groups as before.
	const [collapsed, setCollapsed] = useState(place?.collapsed);
	// Opening any row's sheet (a click, the follow-up nudge, Save a job) moves the mark to it.
	if (options.selectedId !== null && landedId !== null) setLandedId(null);

	const leaving = useRef<{
		key: string | null;
		view: ReturnPlace["view"];
		signature: string;
		selectedId: string | null;
		tab: ReturnPlace["tab"];
	}>(null);
	useLayoutEffect(() => {
		if (!onApplicationsPage()) return;
		leaving.current = { key: currentHistoryKey(), view, signature, selectedId: options.selectedId, tab: options.tab };
	});
	const leave = useEffectEvent(() => {
		const last = leaving.current;
		// Signing out leaves this page too: nothing is kept for an account that is no longer the tab's.
		if (!account || !last || getAccountId() !== account) return;
		savePlace(store, last.key, {
			account,
			view: last.view,
			search: last.signature,
			detail: last.selectedId !== null,
			tab: last.tab,
			...measurePlace(collectionRef.current, last.selectedId, reviewed.current),
		});
	});
	// A layout cleanup runs while the rows are still in the document.
	useLayoutEffect(() => () => leave(), []);

	const showView = useEffectEvent(() => {
		if (place && place.view !== view && !options.tabFromSetting) options.onView(place.view);
	});
	const refetch = useEffectEvent(() => void options.refetch().finally(() => setFresh(true)));
	useEffect(() => {
		if (!place) return;
		forgetPlace(store, key);
		showView();
		refetch();
	}, [place, key, store]);

	// A tap on the navigation can take focus off the row just before the page goes: remember the row until focus moves
	// to something else on this page.
	useEffect(() => {
		const onFocus = (event: FocusEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			const row = target?.closest("[data-application-id]");
			if (row && collectionRef.current?.contains(row)) {
				reviewed.current = idOf(row);
				// Moving on to another row moves the mark off the one the page came back to.
				setLandedId((current) => (current !== null && current !== idOf(row) ? null : current));
			} else if (target && options.pageRef.current?.contains(target)) reviewed.current = null;
		};
		document.addEventListener("focusin", onFocus);
		return () => document.removeEventListener("focusin", onFocus);
	}, [collectionRef, options.pageRef]);

	// Scrolling, typing or a click before the rows arrive means the user has moved on.
	useEffect(() => {
		if (!pending.current) return;
		const events = ["wheel", "touchmove", "keydown", "pointerdown"] as const;
		const stop = () => {
			for (const type of events) window.removeEventListener(type, cancel, true);
		};
		const cancel = () => {
			if (pending.current) setMoved(true);
			pending.current = null;
			setCollapsed(undefined);
			stop();
		};
		for (const type of events) window.addEventListener(type, cancel, { capture: true, passive: true });
		return stop;
	}, []);

	const land = useEffectEvent((target: ReturnPlace) => {
		// A phone that left from the details of a job outside the list (just saved, say) comes back to them if it's still there.
		const sheetOnly = target.selectedId !== null && !target.order.includes(target.selectedId);
		if (options.phone && target.detail && sheetOnly && target.selectedId && options.exists(target.selectedId))
			options.onReopen(target.selectedId);
		// Split restores its own role, section and list scroll, and moves on from a role that is gone: no second sheet.
		if (options.split) return;
		const rows = shownRows(collectionRef.current);
		const ids = rows.map(idOf);
		const rowOf = (id: string | null) => rows.find((row) => idOf(row) === id);
		// With no row under review, or one that was only in the sheet, the row that was on screen is the one to land on.
		const reviewedRow = target.selectedId && target.order.includes(target.selectedId) ? target.selectedId : null;
		const id = landingRow({ ...target, selectedId: reviewedRow ?? target.anchor?.id ?? null }, ids);
		const row = rowOf(id);
		const align = rowOf(target.anchor && ids.includes(target.anchor.id) ? target.anchor.id : id);
		if (align && target.anchor)
			window.scrollBy({ top: align.getBoundingClientRect().top - target.anchor.top, behavior: "instant" });
		if (row && !onScreen(row)) row.scrollIntoView({ block: "nearest", behavior: "instant" });

		// A sheet opened meanwhile keeps its focus; typing keeps the cursor.
		if (options.selectedId === null && !isTyping(document.activeElement)) {
			const empty = options.pageRef.current?.querySelector<HTMLElement>('[data-slot="empty-state"] h2');
			if (!row && empty) empty.tabIndex = -1;
			const focus = row?.querySelector<HTMLElement>("[data-application-open]") ?? (row ? null : empty);
			if (focus) {
				focus.setAttribute(RESTORED_FOCUS_ATTRIBUTE, "");
				focus.addEventListener("blur", () => focus.removeAttribute(RESTORED_FOCUS_ATTRIBUTE), { once: true });
				focus.focus({ preventScroll: true });
			}
		}
		if (!id) return;
		// Desktop comes back to the row, never to a sheet; a phone that left from the job's details comes back to them.
		if (id === target.selectedId && options.phone && target.detail) options.onReopen(id);
		else setLandedId(id);
	});
	useEffect(() => {
		const target = pending.current;
		if (!target || !ready || !fresh || view !== target.view || signature !== target.search) return;
		// After the router's own scroll restoration, which runs once the route has rendered.
		const frame = requestAnimationFrame(() => {
			if (pending.current !== target) return;
			pending.current = null;
			setCollapsed(undefined);
			land(target);
		});
		return () => cancelAnimationFrame(frame);
	}, [ready, fresh, view, signature]);

	// The list has been read again since a place was found (or there is none): Split places its role among fresh rows.
	return { collapsed, landedId, settled: place === null || fresh, moved };
}
