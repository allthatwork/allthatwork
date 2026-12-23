import type { DirectoryRowControls } from "./lists";
import type { DirectoryMemory, DirectorySection } from "./selection";
import type { KeyboardEvent, ReactNode } from "react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import {
	afterDelete,
	AUTO_ENTRIES,
	planSelection,
	readDirectoryMemory,
	shownRecord,
	writeDirectoryMemory,
} from "./selection";
import { SplitFrame } from "@/components/calm/split-frame";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { getAccountId } from "@/libs/auth/account-scope";

/** The search of one Directory tab, kept for this browser tab and account with the rest of its memory. */
export function useDirectoryMemory(accountId: string, section: DirectorySection) {
	const [initial] = useState(() => readDirectoryMemory(accountId, section));
	const [search, setSearch] = useState(initial.search);
	return { initial, search, setSearch };
}
type MemoryState = ReturnType<typeof useDirectoryMemory>;

const searchFor = (section: DirectorySection, id: string | null) =>
	section === "companies"
		? { tab: section, ...(id ? { company: id } : {}) }
		: { tab: section, ...(id ? { contact: id } : {}) };

type DirectorySplitProps = {
	accountId: string;
	section: DirectorySection;
	/** The record the address names. */
	urlId: string | undefined;
	memory: MemoryState;
	/** The rows the search shows, in list order; `undefined` while the list loads. */
	visible: readonly string[] | undefined;
	/** Every row of this tab; `undefined` while the list loads. */
	all: readonly string[] | undefined;
	/** A record's name, for the details' region label. */
	nameOf: (id: string) => string | undefined;
	labels: { list: string; empty: string; backLabel: string };
	list: (controls: { wide: boolean; row: (id: string) => DirectoryRowControls }) => ReactNode;
	detail: (id: string, onDeleted: () => Promise<void>) => ReactNode;
};

/**
 * A Directory tab in the shared split frame: its list beside the selected record's details, which stay keyed by id so
 * a record never shows another's details while it loads. The address holds the record, so links, Back and direct
 * visits work as before. With both panes, a visit naming no record selects the one this browser tab showed last (else
 * the first row), a search that hides it moves to the first remaining row, and a deletion moves to the next row (else
 * the previous). On a phone a row opens its full details, and Back returns to the list where it was, with the row
 * focused. The search and the list's scroll are kept per tab and account for this browser tab.
 */
export function DirectorySplit({
	accountId,
	section,
	urlId,
	memory,
	visible: listed,
	all: listedAll,
	nameOf,
	labels,
	list,
	detail,
}: DirectorySplitProps) {
	const navigate = useNavigate();
	const router = useRouter();
	// This history entry, to tell a record chosen by the reader from one selected for them beside the list.
	const entry = useRouterState({ select: (state) => state.location.state.__TSR_key ?? null });
	// Unknown until the frame has measured itself: nothing is selected for the reader before then.
	const [wide, setWide] = useState<boolean | null>(null);
	const [seen, setSeen] = useState<readonly string[]>([]);
	// The address last settled; `null` before the first, so a direct visit counts as a request.
	const [settled, setSettled] = useState<string | undefined | null>(null);
	const [remembered, setRemembered] = useState(memory.initial.id);
	// Entries whose record was selected for the reader (both panes): on one pane they show the list, not the record.
	const [auto, setAuto] = useState<readonly string[]>(memory.initial.auto);
	// Details typed into stay mounted (hidden) after moving on, so no unsaved edit is lost to a change of row.
	const [touched, setTouched] = useState<readonly string[]>([]);
	// Records deleted here: gone at once, before the list's refresh lands, so nothing selects them again meanwhile.
	const [gone, setGone] = useState<readonly string[]>([]);
	const visible = gone.length ? listed?.filter((id) => !gone.includes(id)) : listed;
	const all = gone.length ? listedAll?.filter((id) => !gone.includes(id)) : listedAll;
	const frameRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLElement>(null);
	const kept = useRef<DirectoryMemory>({ ...memory.initial });
	const openedFromList = useRef(false);
	// Where a phone's open record came from: a tap on a row of this list (Back returns to the list's place, also after a
	// link away and Back, or a reload, since the tap is kept in memory), or anything else, such as a link from another
	// page or a pasted address (Back brings that record's row into view instead of an older place of the list).
	const openedFrom = useRef<"list" | "link">(urlId !== undefined && memory.initial.opened === urlId ? "list" : "link");
	const enterFor = useRef<string | null>(null);
	const listRestored = useRef(false);

	// A record deleted here is missing, whatever the history says: Back onto it never brings its details back.
	const seenLive = gone.length ? seen.filter((id) => !gone.includes(id)) : seen;
	const plan = planSelection({ wide, urlId, visible, all, seen: seenLive, urlChanged: settled !== urlId, remembered });
	const shownId = shownRecord(plan, urlId);
	const order = visible?.join("\n");
	// Settled only once the width is known: until then nothing is planned, so a link must still count as a request.
	if (plan.kind === "show" && visible && wide !== null) {
		if (settled !== urlId) setSettled(urlId);
		if (seen.join("\n") !== visible.join("\n")) setSeen(visible);
	}
	if (shownId && shownId !== remembered) setRemembered(shownId);
	// One pane shows the record only when it was asked for: a row, a link, Back to it, or a direct visit.
	const detailOpen = shownId !== null && !(entry !== null && auto.includes(entry));

	const go = (id: string | null, replace: boolean) =>
		navigate({ to: "/dashboard/directory", search: searchFor(section, id), replace, resetScroll: false });

	const apply = useRef(() => {});
	useLayoutEffect(() => {
		apply.current = () => {
			if (plan.kind === "clear-search") memory.setSearch("");
			else if (plan.kind === "select") {
				const id = plan.id;
				void go(id, true).then(() => {
					const key = router.state.location.state.__TSR_key;
					if (id && key) setAuto((current) => [...current.filter((item) => item !== key), key].slice(-AUTO_ENTRIES));
				});
			}
		};
	});
	const planKey = plan.kind === "select" ? `select:${plan.id ?? ""}` : plan.kind;
	useEffect(() => apply.current(), [planKey]);

	// Kept for this browser tab: the record, the search, and (as they move) the list's and the page's scroll.
	const save = useRef(() => {});
	useLayoutEffect(() => {
		save.current = () => writeDirectoryMemory(accountId, section, kept.current);
	});
	useEffect(() => {
		kept.current = { ...kept.current, id: remembered, search: memory.search, auto: [...auto] };
		save.current();
	}, [remembered, memory.search, auto]);
	// One pane: where the page's list is, as the first row in view and how far down the screen it sits (and the page
	// offset, if that row is gone by the return). Taken when a row opens, before any navigation, and on a reload.
	const shown = useRef({ wide, detailOpen });
	useLayoutEffect(() => {
		shown.current = { wide, detailOpen };
	});
	const capturePage = useRef(() => {});
	useLayoutEffect(() => {
		capturePage.current = () => {
			if (shown.current.wide !== false || shown.current.detailOpen || !listRef.current?.isConnected) return;
			const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-directory-row]") ?? [])].map(
				(link) => link.closest("li") ?? link,
			);
			const first = rows.find((row) => row.getBoundingClientRect().bottom > 0);
			kept.current.pageTop = window.scrollY;
			kept.current.anchor = first?.querySelector<HTMLElement>("[data-directory-row]")?.dataset.directoryRow ?? null;
			kept.current.anchorTop = first ? first.getBoundingClientRect().top : 0;
		};
	});
	const rowLink = (id: string | null) =>
		id ? listRef.current?.querySelector<HTMLElement>(`[data-directory-row="${CSS.escape(id)}"]`) : null;
	// Until the reader moves (a touch, a wheel, a key), the list stays on that row as it refreshes: a cached list shows
	// first and the fresh one may add or drop rows above it.
	const holdPlace = useRef(false);
	const restorePage = () => {
		const { anchor, anchorTop, pageTop } = kept.current;
		// A page left at its top returns to its top: its first row can sit elsewhere now (the phone turned, another width).
		const row = pageTop > 0 ? rowLink(anchor)?.closest("li") : null;
		window.scrollTo(0, row ? window.scrollY + row.getBoundingClientRect().top - anchorTop : pageTop);
		holdPlace.current = true;
	};
	// The router puts the page at its top (or where it was in history) once a navigation has rendered, after this list
	// restored its place: put it back while the reader hasn't moved.
	const restoreAgain = useRef(() => {});
	useLayoutEffect(() => {
		restoreAgain.current = () => {
			// Beside the details: the router may have moved the list pane (Back, Forward, a link); the selected row stays in view.
			if (shown.current.wide === true) rowLink(shownId)?.closest("li")?.scrollIntoView?.({ block: "nearest" });
			else if (holdPlace.current && !shown.current.detailOpen) restorePage();
		};
	});
	useEffect(() => router.subscribe("onRendered", () => restoreAgain.current()), [router]);
	// Late layout (a banner, recommendations, fonts) moves the rows too: the place follows while it's held.
	useEffect(() => {
		if (wide !== false) return;
		const observer = new ResizeObserver(() => restoreAgain.current());
		observer.observe(document.body);
		return () => observer.disconnect();
	}, [wide]);
	useEffect(() => {
		const release = () => {
			holdPlace.current = false;
		};
		const moves = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
		for (const move of moves) window.addEventListener(move, release, { passive: true, capture: true });
		return () => {
			for (const move of moves) window.removeEventListener(move, release, { capture: true });
		};
	}, []);
	// Leaving for the other tab or another page: a phone's list keeps its place. Taken before the router moves, since by
	// the time this list unmounts the router has already put the page back at its top.
	useEffect(
		() =>
			router.subscribe("onBeforeNavigate", () => {
				if (getAccountId() !== accountId) return;
				capturePage.current();
				save.current();
			}),
		[router, accountId],
	);
	useEffect(() => {
		// Signing out leaves the page too: nothing is written for an account that is no longer the tab's.
		const reload = () => {
			if (getAccountId() !== accountId) return;
			capturePage.current();
			save.current();
		};
		window.addEventListener("pagehide", reload);
		return () => {
			window.removeEventListener("pagehide", reload);
			// The list is gone by now: its place was taken as it left (above).
			if (getAccountId() === accountId) save.current();
		};
	}, [accountId]);
	useLayoutEffect(() => {
		const pane = listRef.current;
		if (!wide || !pane) return;
		const onScroll = () => {
			kept.current.listTop = pane.scrollTop;
		};
		pane.addEventListener("scroll", onScroll, { passive: true });
		return () => pane.removeEventListener("scroll", onScroll);
	}, [wide]);

	const heading = () =>
		frameRef.current?.querySelector<HTMLElement>("[data-split-detail]:not([hidden]) [data-detail-heading]");

	// A new search is the reader moving too (even a paste with no key pressed): the list no longer holds the old place.
	useLayoutEffect(() => {
		holdPlace.current = false;
	}, [memory.search]);
	// A phone's list, shown again (the other tab, another page, a reload): back to where it was.
	const pageRestored = useRef(false);
	useLayoutEffect(() => {
		if (pageRestored.current || wide === null || !visible) return;
		pageRestored.current = true;
		if (wide || detailOpen) return;
		restorePage();
	});
	useLayoutEffect(() => {
		if (holdPlace.current && wide === false && !detailOpen) restorePage();
		// oxlint-disable-next-line react/exhaustive-deps -- re-anchors when the rows change; the rest are refs
	}, [order]);
	// Once the list shows beside the details: back to where its pane was scrolled, with the selected row in view.
	useLayoutEffect(() => {
		if (listRestored.current || wide === null || !visible) return;
		listRestored.current = true;
		const pane = listRef.current;
		if (!wide || !pane) return;
		pane.scrollTop = memory.initial.listTop;
		kept.current.listTop = pane.scrollTop;
		rowLink(shownId)?.closest("li")?.scrollIntoView?.({ block: "nearest" });
	});
	// The selected row stays in view as the selection moves and as the list changes (a rename re-sorts it).
	useEffect(() => {
		if (wide) rowLink(shownId)?.closest("li")?.scrollIntoView?.({ block: "nearest" });
		// oxlint-disable-next-line react/exhaustive-deps -- follows the selection and the order; the helpers read refs
	}, [wide, shownId, order]);

	// Into the details once they show (Enter, or a tap on a phone). Back to the list on a phone (Back, Esc, or the
	// record gone): the page where it was, and focus on the row.
	const wasOpen = useRef(false);
	// The heading shows once the record has loaded, which re-renders only the details: watch for it.
	useLayoutEffect(() => {
		const frame = frameRef.current;
		if (!frame || enterFor.current === null || enterFor.current !== shownId) return;
		const enter = () => {
			const target = heading();
			if (!target) return false;
			enterFor.current = null;
			target.focus();
			return true;
		};
		if (enter()) return;
		const observer = new MutationObserver(() => {
			if (enter()) observer.disconnect();
		});
		observer.observe(frame, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
		return () => observer.disconnect();
		// oxlint-disable-next-line react/exhaustive-deps -- runs when a record is chosen or opens; the rest are refs
	}, [shownId, detailOpen]);
	useLayoutEffect(() => {
		const closed = wasOpen.current && !detailOpen;
		wasOpen.current = detailOpen && wide === false;
		if (!closed || wide !== false) return;
		const fromList = openedFrom.current === "list";
		openedFrom.current = "link";
		kept.current.opened = null;
		save.current();
		if (fromList) restorePage();
		else holdPlace.current = false;
		const row = rowLink(remembered);
		row?.focus({ preventScroll: true });
		// The list may have changed since: the row comes into view, clear of the phone's bottom bar. A record opened from
		// a link has no place in this list to return to: its row comes to the middle of the screen.
		row?.closest("li")?.scrollIntoView?.({ block: fromList ? "nearest" : "center" });
	});

	const step = (from: HTMLElement, direction: number) => {
		const links = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-directory-row]") ?? [])];
		const index = links.indexOf(from);
		const next = links[Math.max(0, Math.min(links.length - 1, index + direction))];
		if (!next || next === from) return;
		next.focus();
		const id = next.dataset.directoryRow;
		if (wide && id) void go(id, true);
	};
	const row = (id: string): DirectoryRowControls => ({
		compact: wide === true,
		selected: wide === true && id === shownId,
		link: {
			"data-directory-row": id,
			"aria-current": wide === true && id === shownId ? "true" : undefined,
			// Beside the details the page stays put; a phone opens the details at their top.
			resetScroll: wide !== true,
			onClick: () => {
				if (wide !== false) return;
				// The row already in the address adds no history entry: this entry is now one the reader chose.
				if (id === urlId && entry !== null) setAuto((current) => current.filter((item) => item !== entry));
				capturePage.current();
				kept.current.opened = id;
				save.current();
				// Back goes back in history only to an entry this tap added.
				openedFromList.current = id !== urlId;
				openedFrom.current = "list";
				enterFor.current = id;
			},
			// Arrows step through the rows (the details follow beside them); Enter opens, into the details.
			onKeyDown: (event: KeyboardEvent<HTMLAnchorElement>) => {
				if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					step(event.currentTarget, event.key === "ArrowDown" ? 1 : -1);
				} else if (event.key === "Enter") {
					if (wide === true && id === shownId) {
						event.preventDefault();
						heading()?.focus();
					} else enterFor.current = id;
				}
			},
		},
	});

	const back = () => {
		if (openedFromList.current) {
			openedFromList.current = false;
			router.history.back();
		} else void go(null, false);
	};
	// Esc leaves the details for the list, once whatever is open inside them (a menu, a dialog, a field) has had it.
	const onDetailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented || isEditableElementFocused()) return;
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
		event.preventDefault();
		if (wide === false) back();
		else rowLink(shownId)?.focus();
	};
	const onDeleted = async (id: string) => {
		const next = afterDelete(visible ?? [], id, wide === true);
		setGone((current) => [...current, id]);
		await go(next, true);
	};

	// On a change of record, a hidden one stays only while a field in it still holds text (an unsaved note, say).
	useLayoutEffect(() => {
		const frame = frameRef.current;
		if (!frame) return;
		const holdsText = (id: string) =>
			[...frame.querySelectorAll<HTMLElement>(`[data-split-detail="${CSS.escape(id)}"] :is(textarea, input)`)].some(
				(field) => (field as HTMLInputElement | HTMLTextAreaElement).value !== "",
			);
		setTouched((current) => {
			const kept = current.filter((id) => id === shownId || holdsText(id));
			return kept.length === current.length ? current : kept;
		});
	}, [shownId]);

	const known = new Set(all ?? []);
	const panels = [...touched.filter((id) => id !== shownId && known.has(id)), ...(shownId ? [shownId] : [])];

	return (
		<div ref={frameRef} className="flex min-w-0 flex-col">
			<SplitFrame
				storageKey={`directory-split-width:${accountId}`}
				listLabel={labels.list}
				detailLabel={shownId ? (nameOf(shownId) ?? labels.empty) : labels.empty}
				detailOpen={detailOpen}
				detailKey={shownId}
				onWideChange={setWide}
				listRef={listRef}
				scrollIds={{ list: `directory-${section}-list`, detail: `directory-${section}-detail-${shownId ?? "none"}` }}
				list={<div className={cn(wide && "p-3")}>{list({ wide: wide === true, row })}</div>}
				detail={
					// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- catches Esc as it bubbles from the controls inside the details
					<div onKeyDown={onDetailKeyDown} className={cn("min-h-full", wide && "p-6")}>
						{wide === false && (
							<Button
								variant="ghost"
								size="sm"
								aria-label={labels.backLabel}
								onClick={back}
								className="mb-3 text-accent-text"
							>
								<Icon name="arrow-left" size={18} />
								{labels.list}
							</Button>
						)}
						{panels.map((id) => (
							// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- notes typing in any field inside, it handles no input itself
							<div
								key={id}
								data-split-detail={id}
								hidden={id !== shownId}
								onInput={() => setTouched((current) => (current.includes(id) ? current : [...current, id]))}
							>
								{detail(id, () => onDeleted(id))}
							</div>
						))}
						{!shownId && wide && visible && (
							<p className="grid min-h-60 place-items-center p-8 text-sm text-ink-3">{labels.empty}</p>
						)}
					</div>
				}
			/>
		</div>
	);
}
