import type { Application, ApplicationSummary } from "../types";
import type { DetailSection } from "./application-detail-sheet";
import type { SplitPick } from "./split-list";
import type { ApplicationSort } from "@reactive-resume/schema/applications/filters";
import type { KeyboardEvent, ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { currentHistoryKey, keepLatest, onApplicationsPage, orderAround } from "../return-place";
import { ApplicationDetailPanel, DETAIL_SECTIONS } from "./application-detail-sheet";
import { nextSelection, SplitList, splitOrder } from "./split-list";
import { SplitFrame } from "@/components/calm/split-frame";
import { RESTORED_FOCUS_ATTRIBUTE } from "@/components/layout/navigation-focus";
import { useDorelPanel } from "@/features/dorel/store";
import { useShortcutSettings } from "@/features/keyboard-shortcuts/settings";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { getAccountId } from "@/libs/auth/account-scope";
import { readPreference, writePreference } from "@/libs/device-preference";

/**
 * The selected role, whether it was open (phones), where the page was scrolled when it opened (phones), the section
 * open in its details, where the list pane was scrolled and the selected row's distance from its top (both panes
 * showing), and the rows around it, to find a surviving neighbour. Ids and offsets only.
 */
type Remembered = {
	id: string | null;
	open: boolean;
	top: number;
	section: DetailSection;
	listTop: number;
	rowTop: number | null;
	order: readonly string[];
};

const tabKey = (accountId: string) => `applications-split:${accountId}`;
// Each history entry keeps its own copy, so Back to an older list comes back to that list's role and section.
const entriesKey = (accountId: string) => `applications-split:${accountId}:entries`;

const FRESH: Remembered = { id: null, open: false, top: 0, section: "activity", listTop: 0, rowTop: null, order: [] };
const offset = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

function parseRemembered(raw: unknown): Remembered | null {
	if (!raw || typeof raw !== "object") return null;
	const value = raw as Partial<Record<keyof Remembered, unknown>>;
	const id = typeof value.id === "string" ? value.id : null;
	return {
		id,
		open: value.open === true,
		top: offset(value.top),
		// A section belongs to its role: without one, a remembered section means nothing.
		section:
			id && (DETAIL_SECTIONS as readonly unknown[]).includes(value.section)
				? (value.section as DetailSection)
				: "activity",
		listTop: offset(value.listTop),
		rowTop: typeof value.rowTop === "number" && Number.isFinite(value.rowTop) ? value.rowTop : null,
		order: Array.isArray(value.order) ? value.order.filter((item): item is string => typeof item === "string") : [],
	};
}

const readEntries = (accountId: string): Record<string, unknown> => {
	try {
		const value = JSON.parse(readPreference(entriesKey(accountId), "sessionStorage") ?? "{}") as unknown;
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
};

/** Back to an entry Split was left from finds that entry's own state; any other arrival, the tab's latest. */
function readRemembered(accountId: string): Remembered {
	try {
		const key = currentHistoryKey();
		const own = key ? parseRemembered(readEntries(accountId)[key]) : null;
		return own ?? parseRemembered(JSON.parse(readPreference(tabKey(accountId), "sessionStorage") ?? "null")) ?? FRESH;
	} catch {
		return FRESH;
	}
}

/** Whether Split will open on a role's details when it arrives without a link: it was left open in this tab. */
export const opensOnDetails = (accountId: string) => readRemembered(accountId).open;

function writeRemembered(accountId: string, value: Remembered, entry: string | null) {
	writePreference(tabKey(accountId), JSON.stringify(value), "sessionStorage");
	if (!entry) return;
	writePreference(
		entriesKey(accountId),
		JSON.stringify(keepLatest(readEntries(accountId), entry, value)),
		"sessionStorage",
	);
}

type ApplicationsSplitProps = {
	accountId: string;
	/** The rows the filters show. */
	applications: readonly ApplicationSummary[];
	/** Every application, so details with unsaved typing stay open while filtered out. */
	all: readonly ApplicationSummary[];
	sort: ApplicationSort;
	/** Shown in place of the list when nothing matches. */
	noMatches: ReactNode;
	/** An explicit destination (a link, Open on a reminder, a job just saved): it wins over the remembered row. */
	request: { id: string } | null;
	/** The list has been read again after a trip away, so the remembered row is placed among the rows as they are now. */
	settled?: boolean | undefined;
	/** False once the user has scrolled, typed or clicked while the list was read again: the page stays where they are. */
	restore?: boolean | undefined;
	onEditDetails: (application: Application) => void;
	/** Told whether a role's details fill the one pane (below 880px) in place of the list, so the page can make room. */
	onDetailShownChange?: ((shown: boolean) => void) | undefined;
};

/**
 * Applications in Split: the filtered roles beside the selected one's details, in the shared split frame. Wide screens
 * select the first match and keep a selection through reorders, moving to the next row (else the previous) when it
 * goes; phones open a role only when it's tapped and come back with Back. The selected id, whether it was open, the
 * section open in its details and the list's scroll are kept for this tab and account, so returning from a workspace or
 * editor lands on the same role, section and place in the list. Another role, or a requested one, opens on Activity.
 */
export function ApplicationsSplit({
	accountId,
	applications,
	all,
	sort,
	noMatches,
	request,
	settled = true,
	restore = true,
	onEditDetails,
	onDetailShownChange,
}: ApplicationsSplitProps) {
	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	const phone = useBreakpoint() === "mobile";
	const [remembered] = useState<Remembered>(() =>
		request ? { ...FRESH, id: request.id, open: true } : readRemembered(accountId),
	);
	const [selectedId, setSelectedId] = useState(remembered.id);
	// The section open for the selected role: each other role, and the same one chosen again later, starts on Activity.
	const [kept, setKept] = useState({ id: remembered.id, section: remembered.section });
	if (kept.id !== selectedId) setKept({ id: selectedId, section: "activity" });
	const section: DetailSection = kept.id === selectedId ? kept.section : "activity";
	const [detailOpen, setDetailOpen] = useState(remembered.open);
	// Unknown until the frame has measured itself: nothing is selected for the reader before then.
	const [wide, setWide] = useState<boolean | null>(null);
	// Details typed into stay mounted (hidden) after moving on, so no unsaved edit is lost to a change of row.
	const [touched, setTouched] = useState<readonly string[]>([]);
	const frameRef = useRef<HTMLDivElement>(null);
	const listScroll = useRef(remembered.top);
	const listRef = useRef<HTMLElement>(null);
	const listTop = useRef(remembered.listTop);
	const listRestored = useRef(false);
	const wasOpen = useRef(detailOpen && wide === false);
	const enterDetail = useRef(false);
	// What the page was last told about the details filling the screen.
	const toldShown = useRef(false);

	const ordered = splitOrder(applications, sort);
	const ids = ordered.map((application) => application.id);
	// Starts from the rows around the remembered role, so a role removed while away hands over to its neighbour.
	const [seen, setSeen] = useState<readonly string[]>(remembered.order);
	const [handled, setHandled] = useState(request);
	if (request !== handled) {
		setHandled(request);
		if (request) {
			setSelectedId(request.id);
			setDetailOpen(true);
		}
	} else if (seen.join() !== ids.join()) {
		setSeen(ids);
		if (selectedId !== null && !ids.includes(selectedId)) {
			setSelectedId(nextSelection(seen, ids, selectedId));
			// A phone shows the next role only when it's tapped: back to the list.
			if (wide !== true) setDetailOpen(false);
		}
	} else if (wide === true && selectedId === null && ids[0]) setSelectedId(ids[0]);

	const row = (id: string | null) =>
		id
			? frameRef.current?.querySelector<HTMLElement>(
					`[data-application-id="${CSS.escape(id)}"] [data-application-open]`,
				)
			: null;
	const heading = () =>
		frameRef.current?.querySelector<HTMLElement>("[data-split-detail]:not([hidden]) [data-detail-heading]");

	const record = useRef<(entry: string | null) => void>(() => undefined);
	const entry = useRef<string | null>(null);
	useLayoutEffect(() => {
		// Back and Forward can render the page once more under the next page's address before it goes.
		if (onApplicationsPage()) entry.current = currentHistoryKey();
		record.current = (at) => {
			const open = row(selectedId);
			const pane = listRef.current;
			const rowTop =
				wide && open && pane ? Math.round(open.getBoundingClientRect().top - pane.getBoundingClientRect().top) : null;
			writeRemembered(
				accountId,
				{
					id: selectedId,
					open: detailOpen,
					top: listScroll.current,
					section,
					listTop: listTop.current,
					rowTop,
					order: orderAround(ids, selectedId),
				},
				at,
			);
		};
	});
	useEffect(() => record.current(null), [accountId, selectedId, detailOpen, section]);
	// The list pane's scroll is kept as it moves and written when the page goes (another page, a reload, the tab
	// closing), for the tab and for this history entry. A layout cleanup runs while the rows are still there to measure.
	useLayoutEffect(() => {
		// Signing out leaves the page too: nothing is written for an account that is no longer the tab's.
		const save = () => {
			if (getAccountId() === accountId) record.current(entry.current);
		};
		window.addEventListener("pagehide", save);
		return () => {
			window.removeEventListener("pagehide", save);
			save();
		};
	}, [accountId]);
	useLayoutEffect(() => {
		const pane = listRef.current;
		if (!wide || !pane) return;
		const onScroll = () => {
			listTop.current = pane.scrollTop;
		};
		pane.addEventListener("scroll", onScroll, { passive: true });
		return () => pane.removeEventListener("scroll", onScroll);
	}, [wide]);

	// Once the frame knows its width and the list has been read again: with both panes showing, the list pane scrolls
	// back to where it was left, the selected row back to its distance from the top (rows may have moved meanwhile, and
	// it may be a neighbour now), in view, with the keyboard focus. A phone's list is the page's, which the page restores.
	useLayoutEffect(() => {
		if (listRestored.current || wide === null || (!settled && restore)) return;
		listRestored.current = true;
		if (!restore) return;
		const pane = listRef.current;
		if (!wide || !pane || ordered.length === 0) return;
		pane.scrollTop = remembered.listTop;
		const open = row(selectedId);
		if (open && remembered.rowTop !== null)
			pane.scrollTop += open.getBoundingClientRect().top - pane.getBoundingClientRect().top - remembered.rowTop;
		listTop.current = pane.scrollTop;
		if (!open) return;
		const box = open.getBoundingClientRect();
		const frame = pane.getBoundingClientRect();
		if (box.top < frame.top || box.bottom > frame.bottom) open.scrollIntoView?.({ block: "nearest" });
		// A link's role (a destination of its own) and a cursor in a field keep their focus.
		if (request || remembered.id === null || isEditableElementFocused()) return;
		open.setAttribute(RESTORED_FOCUS_ATTRIBUTE, "");
		open.addEventListener("blur", () => open.removeAttribute(RESTORED_FOCUS_ATTRIBUTE), { once: true });
		open.focus({ preventScroll: true });
	});

	// Into the details once they show (Enter, or a tap on a phone). Back to the list on a phone (Back, Esc, or the role
	// gone): the list where it was, and focus on the selected row.
	useLayoutEffect(() => {
		if (enterDetail.current) {
			enterDetail.current = false;
			// A phone shows a role from its top, right under the page's title and tabs.
			if (phone) window.scrollTo(0, 0);
			heading()?.focus({ preventScroll: phone });
		}
		const closed = wasOpen.current && !detailOpen;
		wasOpen.current = detailOpen && wide === false;
		if (!closed) return;
		const restore = () => {
			window.scrollTo(0, listScroll.current);
			const open = row(selectedId);
			open?.focus({ preventScroll: true });
			// The list may have changed since: the row comes into view, clear of the phone's bottom bar.
			open?.scrollIntoView?.({ block: "nearest" });
		};
		// After Back a phone's page already shows its controls again. Closed because the role left the list, it shows them a
		// render later: the list's place waits for them. Wider pages never hide them.
		if (phone && toldShown.current) requestAnimationFrame(restore);
		else restore();
	});

	const pick = (application: ApplicationSummary, how: SplitPick) => {
		// Enter on the row already shown beside it: nothing re-renders, so focus goes in now.
		if (how === "enter" && wide === true && application.id === selectedId) {
			heading()?.focus();
			return;
		}
		setSelectedId(application.id);
		if (wide === false && how !== "step") {
			listScroll.current = window.scrollY;
			setDetailOpen(true);
			enterDetail.current = true;
		} else if (how === "enter") enterDetail.current = true;
	};
	const back = () => {
		setDetailOpen(false);
		// In the same render as the list, so the page's controls are back before the list's place is restored.
		toldShown.current = false;
		onDetailShownChange?.(false);
	};
	// Esc leaves the details for the list, once whatever is open inside them (a menu, a dialog, a field) has had it.
	const onDetailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented || isEditableElementFocused()) return;
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
		event.preventDefault();
		if (wide === false) back();
		else row(selectedId)?.focus();
	};

	const byId = new Map(all.map((application) => [application.id, application]));
	const panels = [...touched.filter((id) => id !== selectedId), ...(selectedId ? [selectedId] : [])].filter((id) =>
		byId.has(id),
	);
	const selected = selectedId ? byId.get(selectedId) : undefined;
	const detailShown = wide !== true && detailOpen && Boolean(selected);
	// Dorel's This application follows the role whose details show.
	const shownId = selected && (wide === true || detailOpen) ? selected.id : null;
	useEffect(() => {
		useDorelPanel.setState({ selected: shownId });
		return () => {
			useDorelPanel.setState({ selected: null });
		};
	}, [shownId]);
	useLayoutEffect(() => {
		toldShown.current = detailShown;
		onDetailShownChange?.(detailShown);
		return () => onDetailShownChange?.(false);
	}, [detailShown, onDetailShownChange]);

	return (
		<div ref={frameRef} className="flex min-w-0 flex-col">
			<SplitFrame
				storageKey={`applications-split-width:${accountId}`}
				listLabel={t`Applications`}
				detailLabel={selected ? `${selected.company} · ${selected.role}` : t`Select an application`}
				detailOpen={detailOpen && Boolean(selected)}
				detailKey={selectedId}
				onWideChange={(next) => {
					// Docking beside a wide split can narrow it to one pane. Keep the
					// application already on screen, without reopening it after Back.
					const panel = useDorelPanel.getState();
					if (wide && !next && panel.open && panel.tab === "application" && selected && panel.selected === selected.id)
						setDetailOpen(true);
					setWide(next);
				}}
				listRef={listRef}
				list={
					ordered.length > 0 ? (
						<SplitList
							applications={ordered}
							selectedId={selectedId}
							characterShortcuts={characterShortcuts}
							followOrder={wide === true}
							onPick={pick}
						/>
					) : (
						noMatches
					)
				}
				detail={
					// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- catches Esc as it bubbles from the controls inside the details
					<div onKeyDown={onDetailKeyDown} className="min-h-full">
						{wide === false && (
							<Button
								variant="ghost"
								size="sm"
								aria-label={t`Back to applications`}
								onClick={back}
								className="mb-1 text-accent-text"
							>
								<Icon name="arrow-left" size={18} />
								<Trans>Applications</Trans>
							</Button>
						)}
						{panels.map((id) => {
							const application = byId.get(id);
							return application ? (
								// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- notes typing in any field inside, it handles no input itself
								<div
									key={id}
									data-split-detail
									hidden={id !== selectedId}
									onInput={() => setTouched((current) => (current.includes(id) ? current : [...current, id]))}
								>
									<ApplicationDetailPanel
										application={application}
										onEditDetails={onEditDetails}
										shown={id === selectedId}
										section={id === selectedId ? section : "activity"}
										onSectionChange={(next) => setKept({ id, section: next })}
									/>
								</div>
							) : null;
						})}
						{!selected && (
							<p className="grid min-h-60 place-items-center p-8 text-sm text-ink-3">
								<Trans>Select an application</Trans>
							</p>
						)}
					</div>
				}
			/>
		</div>
	);
}
