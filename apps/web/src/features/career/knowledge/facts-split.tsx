import type { Fact } from "../hooks";
import type { FactSection } from "./fact-list";
import type { KeyboardEvent, ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Checkbox } from "@reactive-resume/ui/components/checkbox";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import { flash } from "../shared";
import { nextSelection, SplitFrame } from "@/components/calm/split-frame";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { getAccountId } from "@/libs/auth/account-scope";
import { readPreference, writePreference } from "@/libs/device-preference";

/**
 * The selected fact, whether it was open (phones), where the page was scrolled when it opened (phones) and where the
 * list pane was scrolled (both panes showing). Ids and offsets only, never wording.
 */
type Remembered = {
	id: string | null;
	open: boolean;
	top: number;
	listTop: number;
	/** On a phone, the first row in view and how far from the top of the screen it sat: the list's anchor. */
	anchor: string | null;
	anchorTop: number;
};

/** Kept for this tab and account; `career-` keys are cleared on sign-out. */
export const factsTabKey = (accountId: string) => `career-facts-split:${accountId}`;

const FRESH: Remembered = { id: null, open: false, top: 0, listTop: 0, anchor: null, anchorTop: 0 };
const offset = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

function readRemembered(accountId: string): Remembered {
	try {
		const value = JSON.parse(readPreference(factsTabKey(accountId), "sessionStorage") ?? "null") as Partial<
			Record<keyof Remembered, unknown>
		> | null;
		return {
			id: typeof value?.id === "string" ? value.id : null,
			open: value?.open === true,
			top: offset(value?.top),
			listTop: offset(value?.listTop),
			anchor: typeof value?.anchor === "string" ? value.anchor : null,
			anchorTop: typeof value?.anchorTop === "number" && Number.isFinite(value.anchorTop) ? value.anchorTop : 0,
		};
	} catch {
		return FRESH;
	}
}

type FactsSplitProps = {
	accountId: string;
	/** The facts the filters show, in their sections. */
	sections: FactSection<Fact>[];
	/** A fact a link asked for: it wins over the remembered one when it is in the list, and is ignored otherwise. */
	highlight: string | undefined;
	/** A line above the rows: the count and the "Used in coaching" column. */
	summary: ReactNode;
	/** Shown in place of the rows when nothing matches. */
	noMatches: ReactNode;
	/** How it's used, memory and forgotten facts: under the details, or under the list on a phone. */
	aside: ReactNode;
	/** Facts whose details stay mounted while another shows, because they hold unsaved typing. */
	keep: readonly string[];
	/** Every fact still listed somewhere, so details with unsaved typing outlive a filter. */
	all: ReadonlyMap<string, Fact>;
	subtitle: (fact: Fact) => string;
	onStatus: (fact: Fact, status: "active" | "excluded") => void;
	renderDetail: (fact: Fact) => ReactNode;
};

type Pick = "click" | "step" | "enter";

/** How far rows sit in from the list pane's edges; the summary, the empty state and the phone's aside match it. */
export const ROW_INSET = "px-4.5";

/**
 * Facts in the shared split frame: grouped rows beside the selected fact's details. Wide screens select the first
 * fact, keep a selection while it stays listed and move to the next row (else the previous) when it goes; phones open a
 * fact only when it's chosen and come back with Back to the same place and row. A highlight link selects its fact when
 * it is listed. The selection, whether it was open and the list's scroll are kept for this tab and account.
 */
export function FactsSplit({
	accountId,
	sections,
	highlight,
	summary,
	noMatches,
	aside,
	keep,
	all,
	subtitle,
	onStatus,
	renderDetail,
}: FactsSplitProps) {
	const ordered = sections.flatMap((section) => section.facts);
	const ids = ordered.map((fact) => fact.id);
	const listed = (id: string | null | undefined) => (id && ids.includes(id) ? id : null);
	// An explicit destination wins; one that isn't listed (archived, forgotten, filtered, missing) selects nothing.
	const [remembered] = useState<Remembered>(() => (highlight ? FRESH : readRemembered(accountId)));
	const [selectedId, setSelectedId] = useState<string | null>(() => listed(highlight ?? remembered.id));
	const [detailOpen, setDetailOpen] = useState(() => !highlight && remembered.open && selectedId !== null);
	// Unknown until the frame has measured itself: nothing is selected for the reader before then.
	const [wide, setWide] = useState<boolean | null>(null);
	const frameRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLElement>(null);
	const listScroll = useRef(remembered.top);
	const anchor = useRef({ id: remembered.anchor, top: remembered.anchorTop });
	const listTop = useRef(remembered.listTop);
	const listRestored = useRef(false);
	const wasOpen = useRef(false);
	const enterDetail = useRef(false);
	const buttons = useRef(new Map<string, HTMLButtonElement>());

	const [seen, setSeen] = useState<readonly string[]>(ids);
	const [handled, setHandled] = useState(highlight);
	if (highlight !== handled) {
		setHandled(highlight);
		if (highlight && ids.includes(highlight)) setSelectedId(highlight);
	} else if (seen.join() !== ids.join()) {
		setSeen(ids);
		if (selectedId !== null && !ids.includes(selectedId)) {
			setSelectedId(nextSelection(seen, ids, selectedId));
			// A phone shows the next fact only when it's chosen: back to the list.
			if (wide !== true) setDetailOpen(false);
		}
	} else if (wide === true && selectedId === null && ids[0]) setSelectedId(ids[0]);

	// The fact a link asked for is scrolled to and tinted once its row exists, as before the split, and once the frame
	// knows its width: before that the list isn't yet the pane that scrolls on a wide screen.
	const flashed = useRef<string | null>(null);
	useEffect(() => {
		if (!highlight || wide === null || flashed.current === highlight || !ids.includes(highlight)) return;
		flashed.current = highlight;
		flash(frameRef.current?.querySelector(`[data-fact="${CSS.escape(highlight)}"]`) ?? null);
	});

	const record = useRef<() => void>(() => undefined);
	useLayoutEffect(() => {
		record.current = () =>
			writePreference(
				factsTabKey(accountId),
				JSON.stringify({
					id: selectedId,
					open: detailOpen,
					top: listScroll.current,
					anchor: anchor.current.id,
					anchorTop: anchor.current.top,
					listTop: listTop.current,
				} satisfies Remembered),
				"sessionStorage",
			);
	});
	useEffect(() => record.current(), [accountId, selectedId, detailOpen]);
	// The list pane's scroll is kept as it moves and written when the page goes.
	useEffect(() => {
		// Signing out leaves the page too: nothing is written for an account that is no longer the tab's.
		const save = () => {
			if (getAccountId() === accountId) record.current();
		};
		window.addEventListener("pagehide", save);
		return () => {
			window.removeEventListener("pagehide", save);
			save();
		};
	}, [accountId]);
	// A phone's list is the page. The first row in view, and where it sits, is its anchor.
	const measureAnchor = () => {
		for (const row of frameRef.current?.querySelectorAll<HTMLElement>("li[data-fact]") ?? []) {
			const box = row.getBoundingClientRect();
			if (box.bottom > 0) return { id: row.dataset.fact ?? null, top: box.top };
		}
		return { id: null, top: 0 };
	};
	// Its offset and anchor are kept as it scrolls (the details keep theirs apart, so not while open).
	useLayoutEffect(() => {
		if (wide !== false || detailOpen) return;
		const onScroll = () => {
			listScroll.current = window.scrollY;
			anchor.current = measureAnchor();
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, [wide, detailOpen]);
	// On a phone, a return in the same tab lands where the list was left: its anchor row back where it sat, so the
	// same facts show even though the filters start afresh (the offset alone, when that row is gone). The router puts a
	// new visit at the top once the page has rendered, so it lands again a frame later. Open details keep it for Back.
	const phoneRestored = useRef(false);
	useLayoutEffect(() => {
		if (wide !== false || phoneRestored.current) return;
		phoneRestored.current = true;
		if (detailOpen || remembered.top === 0) return;
		const { top, anchor: anchorId, anchorTop } = remembered;
		const land = () => {
			const row = anchorId ? frameRef.current?.querySelector(`li[data-fact="${CSS.escape(anchorId)}"]`) : null;
			window.scrollTo(0, row ? window.scrollY + row.getBoundingClientRect().top - anchorTop : top);
		};
		land();
		const frame = requestAnimationFrame(land);
		return () => cancelAnimationFrame(frame);
		// oxlint-disable-next-line react/exhaustive-deps -- once, when the frame first knows it is one pane
	}, [wide]);
	useLayoutEffect(() => {
		const pane = listRef.current;
		if (!wide || !pane) return;
		const onScroll = () => {
			listTop.current = pane.scrollTop;
		};
		pane.addEventListener("scroll", onScroll, { passive: true });
		return () => pane.removeEventListener("scroll", onScroll);
	}, [wide]);

	const heading = () =>
		frameRef.current?.querySelector<HTMLElement>("[data-split-detail]:not([hidden]) [data-detail-heading]");

	// Once the frame knows its width: with both panes showing, the list pane scrolls back to where it was left.
	useLayoutEffect(() => {
		if (listRestored.current || wide === null) return;
		listRestored.current = true;
		const pane = listRef.current;
		if (!wide || !pane || remembered.listTop === 0) return;
		pane.scrollTop = remembered.listTop;
		listTop.current = pane.scrollTop;
		// Facts may have come or gone meanwhile: the selected row comes back into view.
		const open = selectedId ? buttons.current.get(selectedId) : undefined;
		if (!open) return;
		const box = open.getBoundingClientRect();
		const frame = pane.getBoundingClientRect();
		if (box.top < frame.top || box.bottom > frame.bottom) open.scrollIntoView?.({ block: "nearest" });
	});

	// The selected row stays in view as selection moves, and when the row itself moves (another group), without moving
	// focus. On a phone that would scroll the page.
	const place = selectedId ? `${selectedId}:${ids.indexOf(selectedId)}` : null;
	const followed = useRef(place);
	useEffect(() => {
		const moved = followed.current !== place;
		followed.current = place;
		if (wide === true && selectedId && moved) buttons.current.get(selectedId)?.scrollIntoView?.({ block: "nearest" });
	}, [place, selectedId, wide]);

	// Into the details once they show (Enter, or a tap on a phone). Back to the list on a phone (Back, Esc, or the fact
	// gone): the page where it was, and focus on the selected row.
	useLayoutEffect(() => {
		if (enterDetail.current) {
			enterDetail.current = false;
			heading()?.focus();
		}
		const closed = wasOpen.current && !detailOpen;
		wasOpen.current = detailOpen && wide === false;
		if (!closed) return;
		window.scrollTo(0, listScroll.current);
		const row = selectedId ? buttons.current.get(selectedId) : undefined;
		row?.focus({ preventScroll: true });
		row?.scrollIntoView?.({ block: "nearest" });
	});

	const pick = (fact: Fact, how: Pick) => {
		// Enter on the fact already shown beside it: nothing re-renders, so focus goes in now.
		if (how === "enter" && wide === true && fact.id === selectedId) {
			heading()?.focus();
			return;
		}
		setSelectedId(fact.id);
		if (wide === false && how !== "step") {
			listScroll.current = window.scrollY;
			anchor.current = measureAnchor();
			setDetailOpen(true);
			enterDetail.current = true;
		} else if (how === "enter") enterDetail.current = true;
	};
	const step = (id: string, direction: number) => {
		const index = ordered.findIndex((fact) => fact.id === id);
		const next = ordered[Math.max(0, Math.min(ordered.length - 1, index + direction))];
		if (!next || next.id === id) return;
		buttons.current.get(next.id)?.focus();
		pick(next, "step");
	};
	const back = () => setDetailOpen(false);
	// Esc leaves the details for the list, once whatever is open inside them (a menu, a dialog, a field) has had it.
	const onDetailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented || isEditableElementFocused()) return;
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
		event.preventDefault();
		if (wide === false) back();
		else if (selectedId) buttons.current.get(selectedId)?.focus();
	};

	const selected = selectedId && ids.includes(selectedId) ? all.get(selectedId) : undefined;
	const panels = [...keep.filter((id) => id !== selected?.id && all.has(id)), ...(selected ? [selected.id] : [])];

	return (
		<div ref={frameRef} className="flex min-w-0 flex-col pt-3">
			<SplitFrame
				storageKey={`knowledge-facts-split-width:${accountId}`}
				listLabel={t`Facts`}
				detailLabel={t`Fact details`}
				detailOpen={detailOpen && Boolean(selected)}
				detailKey={selected?.id ?? null}
				onWideChange={setWide}
				listRef={listRef}
				list={
					<>
						{summary}
						{ordered.length > 0 ? (
							<div className="p-2">
								{sections.map((section) => (
									<Fragment key={section.path ?? ""}>
										<h3 className="mx-2.5 mt-3 border-b border-line pb-2 text-sm font-semibold [overflow-wrap:anywhere] text-ink first:mt-2">
											{section.path ?? <Trans>No group</Trans>}
										</h3>
										<ul className="grid gap-0.5 pt-1.5">
											{section.facts.map((fact) => (
												<FactListRow
													key={fact.id}
													fact={fact}
													selected={fact.id === selected?.id}
													subtitle={subtitle(fact)}
													buttonRef={(node) => {
														if (node) buttons.current.set(fact.id, node);
														else buttons.current.delete(fact.id);
													}}
													onStep={(direction) => step(fact.id, direction)}
													onPick={(how) => pick(fact, how)}
													onStatus={onStatus}
												/>
											))}
										</ul>
									</Fragment>
								))}
							</div>
						) : (
							// The rows' inset (8px of list plus 10px of row), so the empty state lines up with them and clears the edges.
							<div data-inset="rows" className={ROW_INSET}>
								{noMatches}
							</div>
						)}
						{wide === false && (
							<div data-inset="rows" className={cn("pt-4", ROW_INSET)}>
								{aside}
							</div>
						)}
					</>
				}
				detail={
					// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- catches Esc as it bubbles from the controls inside the details
					<div onKeyDown={onDetailKeyDown} className="min-h-full">
						{wide === false && (
							<Button
								variant="ghost"
								size="sm"
								aria-label={t`Back to Facts`}
								onClick={back}
								className="mb-1 text-accent-text"
							>
								<Icon name="arrow-left" size={18} />
								<Trans>Facts</Trans>
							</Button>
						)}
						{panels.map((id) => {
							const fact = all.get(id);
							return fact ? (
								<div key={id} data-split-detail hidden={id !== selected?.id}>
									{renderDetail(fact)}
								</div>
							) : null;
						})}
						{!selected && (
							<p className="grid min-h-60 place-items-center p-8 text-sm text-ink-3">
								<Trans>Select a fact</Trans>
							</p>
						)}
						{wide === true && <div className="border-t border-line px-5 pb-6 sm:px-8">{aside}</div>}
					</div>
				}
			/>
		</div>
	);
}

type FactListRowProps = {
	fact: Fact;
	selected: boolean;
	subtitle: string;
	buttonRef: (node: HTMLButtonElement | null) => void;
	onStep: (direction: number) => void;
	onPick: (how: Pick) => void;
	onStatus: (fact: Fact, status: "active" | "excluded") => void;
};

/** One fact in the list: a two-line excerpt and what kind it is and where it came from, with its coaching tick. */
function FactListRow({ fact, selected, subtitle, buttonRef, onStep, onPick, onStatus }: FactListRowProps) {
	const on = fact.status === "active";
	const isArchived = fact.status === "archived";
	// Names the tick apart from every other row's.
	const excerpt = fact.text.length > 60 ? `${fact.text.slice(0, 60)}…` : fact.text;
	// Arrows step through the rows. Enter opens (into the details on wide screens), where a click only selects.
	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			onStep(event.key === "ArrowDown" ? 1 : -1);
		} else if (event.key === "Enter") {
			event.preventDefault();
			onPick("enter");
		}
	};

	return (
		<li
			data-fact={fact.id}
			className={cn(
				"flex items-center gap-1 rounded-lg border border-transparent transition-colors duration-quick",
				"hover:bg-surface",
				selected && "border-accent/30 bg-accent-soft hover:bg-accent-soft",
			)}
		>
			<button
				type="button"
				ref={buttonRef}
				aria-current={selected ? "true" : undefined}
				aria-keyshortcuts="ArrowDown ArrowUp Enter"
				onClick={() => onPick("click")}
				onKeyDown={onKeyDown}
				className="focus-visible:outline-focus flex min-w-0 flex-1 items-start gap-3 rounded-lg px-2.5 py-2.5 text-start focus-visible:outline-2 focus-visible:-outline-offset-2"
			>
				<Icon
					name="file-text"
					size={18}
					className={cn("mt-0.5 shrink-0", selected ? "text-accent-text" : "text-ink-3")}
				/>
				<span className="grid min-w-0 flex-1 gap-0.5">
					<span
						className={cn(
							"line-clamp-2 text-[15px]/[22px] font-semibold [overflow-wrap:anywhere]",
							selected ? "text-accent-text" : "text-ink",
						)}
					>
						{fact.text}
					</span>
					<span className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-2">{subtitle}</span>
				</span>
			</button>
			<span className="flex w-[104px] shrink-0 justify-center max-sm:w-11">
				{isArchived ? (
					<Icon name="archive" size={18} className="text-ink-3" aria-label={t`Archived, never sent`} />
				) : (
					<Checkbox
						checked={on}
						aria-label={t`Use in coaching: ${excerpt}`}
						onCheckedChange={(checked) => onStatus(fact, checked ? "active" : "excluded")}
						className="data-checked:border-control-border data-checked:bg-raised data-checked:text-ink"
					/>
				)}
			</span>
		</li>
	);
}
