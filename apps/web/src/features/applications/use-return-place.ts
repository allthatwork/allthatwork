import type { Arrival, ReturnPlace } from "./return-place";
import type { RefObject } from "react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { forgetPlace, landingRow, orderAround, placeFor, savePlace } from "./return-place";
import { RESTORED_FOCUS_ATTRIBUTE } from "@/components/layout/navigation-focus";
import { getAccountId } from "@/libs/auth/account-scope";

const getStorage = () => {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
};

const historyKey = (): string | null => {
	const state = window.history.state as { __TSR_key?: unknown; key?: unknown } | null;
	const key = state?.__TSR_key ?? state?.key;
	return typeof key === "string" ? key : null;
};

const GROUP_PREFIX = "applications-group-";
const PAGE_PATH = /^\/dashboard\/applications\/?$/;

const shownRows = (collection: HTMLElement | null) =>
	Array.from(collection?.querySelectorAll<HTMLElement>("[data-application-id]") ?? []).filter(
		(row) => row.getClientRects().length > 0,
	);

const idOf = (row: Element) => (row as HTMLElement).dataset.applicationId ?? "";

const onScreen = (row: HTMLElement) => {
	const box = row.getBoundingClientRect();
	return box.bottom > 0 && box.top < window.innerHeight;
};

const isTyping = (element: Element | null) =>
	element instanceof HTMLElement &&
	(element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));

/** The row under review, the rows around it, a row on screen with its offset, and the folded groups. */
function measurePlace(collection: HTMLElement | null, selectedId: string | null) {
	const rows = shownRows(collection);
	const ids = rows.map(idOf);
	const focused = document.activeElement?.closest("[data-application-id]");
	const focusedId = focused && collection?.contains(focused) ? idOf(focused) : null;
	const selected = selectedId ?? focusedId;
	const visible = rows.filter(onScreen);
	const anchorRow = visible.find((row) => idOf(row) === selected) ?? visible[0];
	const anchor = anchorRow ? { id: idOf(anchorRow), top: Math.round(anchorRow.getBoundingClientRect().top) } : null;
	const collapsed = Array.from(
		collection?.querySelectorAll<HTMLElement>(`[id^="${GROUP_PREFIX}"][aria-expanded="false"]`) ?? [],
	).map((button) => button.id.slice(GROUP_PREFIX.length));
	return { selectedId: selected, anchor, order: orderAround(ids, selected ?? anchor?.id ?? null), collapsed };
}

type ReturnPlaceOptions = Omit<Arrival, "historyKey"> & {
	view: ReturnPlace["view"];
	/** The filters, search text and sort in effect; the place comes back only once they match. */
	signature: string;
	selectedId: string | null;
	/** The rows are loaded and no request is on its way. */
	ready: boolean;
	/** Reads the list again on a return, so a job removed or changed elsewhere meanwhile is already gone or moved. */
	refetch: () => Promise<unknown>;
	phone: boolean;
	collectionRef: RefObject<HTMLElement | null>;
	pageRef: RefObject<HTMLElement | null>;
	onView: (view: ReturnPlace["view"]) => void;
	onReopen: (id: string) => void;
	storage?: Storage | null;
};

/**
 * Keeps the place in Applications across a same-tab trip (workspace, document editor, any other page) and brings it
 * back once: the view, the row under review by id (or a surviving neighbour), its offset on screen, folded groups,
 * and on phones the sheet when it was open. Returns the groups to fold and the row to mark.
 */
export function useReturnPlace(options: ReturnPlaceOptions) {
	const { account, applicationId, create, explicit, view, signature, ready, collectionRef } = options;
	const store = options.storage === undefined ? getStorage() : options.storage;
	const [{ place, key }] = useState(() => {
		const key = historyKey();
		return { key, place: placeFor(store, { account, applicationId, create, explicit, historyKey: key }) };
	});
	const pending = useRef(place);
	const [landedId, setLandedId] = useState<string | null>(null);
	const [fresh, setFresh] = useState(!place);
	// Handed to the List once: a List rebuilt later in the visit opens its groups as before.
	const [collapsed, setCollapsed] = useState(place?.collapsed);
	// Opening any row's sheet (a click, the follow-up nudge, Save a job) moves the mark to it.
	if (options.selectedId !== null && landedId !== null) setLandedId(null);

	const leaving = useRef<{
		key: string | null;
		view: ReturnPlace["view"];
		signature: string;
		selectedId: string | null;
	}>(null);
	useLayoutEffect(() => {
		// Back and Forward can render this page once more under the next page's address before it goes.
		if (!PAGE_PATH.test(window.location.pathname)) return;
		leaving.current = { key: historyKey(), view, signature, selectedId: options.selectedId };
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
			...measurePlace(collectionRef.current, last.selectedId),
		});
	});
	// A layout cleanup runs while the rows are still in the document.
	useLayoutEffect(() => () => leave(), []);

	const showView = useEffectEvent(() => {
		if (place && place.view !== view) options.onView(place.view);
	});
	const refetch = useEffectEvent(() => void options.refetch().finally(() => setFresh(true)));
	useEffect(() => {
		if (!place) return;
		forgetPlace(store, key);
		showView();
		refetch();
	}, [place, key, store]);

	// Scrolling, typing or a click before the rows arrive means the user has moved on.
	useEffect(() => {
		if (!pending.current) return;
		const events = ["wheel", "touchmove", "keydown", "pointerdown"] as const;
		const stop = () => {
			for (const type of events) window.removeEventListener(type, cancel, true);
		};
		const cancel = () => {
			pending.current = null;
			setCollapsed(undefined);
			stop();
		};
		for (const type of events) window.addEventListener(type, cancel, { capture: true, passive: true });
		return stop;
	}, []);

	const land = useEffectEvent((target: ReturnPlace) => {
		const rows = shownRows(collectionRef.current);
		const ids = rows.map(idOf);
		const rowOf = (id: string | null) => rows.find((row) => idOf(row) === id);
		const id = landingRow(target, ids);
		const row = rowOf(id);
		const align = rowOf(target.anchor && ids.includes(target.anchor.id) ? target.anchor.id : id);
		if (align && target.anchor)
			window.scrollBy({ top: align.getBoundingClientRect().top - target.anchor.top, behavior: "instant" });
		if (row && !onScreen(row)) row.scrollIntoView({ block: "nearest", behavior: "instant" });

		// An open sheet (a link to this job) keeps its focus; typing keeps the cursor.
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
		if (options.phone && target.detail && id === target.selectedId) options.onReopen(id);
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

	return { collapsed, landedId };
}
