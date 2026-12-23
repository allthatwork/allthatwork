import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { t } from "@lingui/core/macro";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@reactive-resume/utils/style";
import { usePreference, writePreference } from "@/libs/device-preference";

/** Both panes show from this much room; below it, one pane at a time. */
export const SPLIT_MIN_WIDTH = 880;
export const SPLIT_DEFAULT = 37;
const SPLIT_MIN = 30;
const SPLIT_MAX = 52;
const LIST_MIN_PX = 300;
const DETAIL_MIN_PX = 400;
const STEP = 2;
const BAR = 6;
// Room left under the frame, so its bottom edge stays on screen.
const BOTTOM_GAP = 24;

/** The list pane's share of the frame, held to 30–52% and to at least 300px of list and 400px of detail. */
export function clampSplit(percent: number, width: number) {
	const min = Math.max(SPLIT_MIN, (LIST_MIN_PX * 100) / width);
	const max = Math.min(SPLIT_MAX, ((width - DETAIL_MIN_PX - BAR) * 100) / width);
	return Math.min(Math.max(percent, min), Math.max(min, max));
}

/**
 * What to select once the selected row is gone: the row that came after it, else the one before. Ids that stayed keep
 * their selection whatever the order; with no selection, nothing.
 */
export function nextSelection(before: readonly string[], after: readonly string[], selected: string | null) {
	if (selected === null || after.includes(selected)) return selected;
	const index = before.indexOf(selected);
	if (index < 0) return null;
	const kept = new Set(after);
	return (
		before.slice(index + 1).find((id) => kept.has(id)) ?? before.slice(0, index).findLast((id) => kept.has(id)) ?? null
	);
}

type SplitFrameProps = {
	/** Where the width is remembered on this device: one key per account and section. */
	storageKey: string;
	list: ReactNode;
	detail: ReactNode;
	listLabel: string;
	detailLabel: string;
	/** With one pane, the detail shows while this is set and the list otherwise. */
	detailOpen: boolean;
	/** Whose detail shows: when it changes, the detail pane starts again at its top. */
	detailKey?: string | null;
	/** Tells the page whether both panes show. */
	onWideChange?: (wide: boolean) => void;
	/** The list pane, which scrolls on its own while both panes show. */
	listRef?: RefObject<HTMLElement | null>;
	/**
	 * Names for the router's scroll restoration, which otherwise knows each pane by its place in the page: two screens
	 * (or tabs) sharing this frame would hand each other their scroll. Give each list, and each item's details, its own.
	 */
	scrollIds?: { list: string; detail: string };
	/** The page decides when both panes show (Dorel's page: from a 1024px window), instead of the frame's 880px. */
	wide?: boolean;
	className?: string;
};

/**
 * Calm split frame: a list beside its detail, each scrolling on its own, with a named separator that drags, steps 2% with
 * the arrow keys and resets with Home or a double click. The detail starts at its top for each item. The width is kept per account, browser and section (in memory
 * when storage is blocked). With less than 880px, one pane shows at a time and the page offers Back.
 */
export function SplitFrame({
	storageKey,
	list,
	detail,
	listLabel,
	detailLabel,
	detailOpen,
	detailKey,
	onWideChange,
	listRef,
	scrollIds,
	wide: wideProp,
	className,
}: SplitFrameProps) {
	const ref = useRef<HTMLDivElement>(null);
	const detailRef = useRef<HTMLElement>(null);
	const [box, setBox] = useState<{ width: number; height: number } | null>(null);
	const [dragging, setDragging] = useState<number | null>(null);
	const stored = Number.parseFloat(usePreference(storageKey) ?? "");
	const wide = wideProp ?? (box !== null && box.width >= SPLIT_MIN_WIDTH);
	const width = box?.width ?? SPLIT_MIN_WIDTH;
	const percent = clampSplit(dragging ?? (Number.isFinite(stored) ? stored : SPLIT_DEFAULT), width);

	const onWide = useRef(onWideChange);
	useLayoutEffect(() => {
		onWide.current = onWideChange;
	});
	useLayoutEffect(() => {
		const frame = ref.current;
		// The page's main region: it changes size with the window, the navigation and anything shown above the frame.
		const page = frame?.closest("main") ?? frame?.parentElement;
		if (!frame || !page) return;
		const measure = () => {
			const top = frame.getBoundingClientRect().top + window.scrollY;
			// The wide layout adds a border on both sides. Measure the outer width so that border cannot flip the layout back.
			const next = {
				width: frame.offsetWidth || frame.clientWidth,
				height: Math.max(420, window.innerHeight - top - BOTTOM_GAP),
			};
			setBox((current) => (current?.width === next.width && current.height === next.height ? current : next));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(page);
		window.addEventListener("resize", measure);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, []);
	useLayoutEffect(() => {
		if (box) onWide.current?.(wideProp ?? box.width >= SPLIT_MIN_WIDTH);
	}, [box, wideProp]);
	// Another item's detail opens at its heading, never where the last one was scrolled.
	useLayoutEffect(() => {
		if (detailRef.current) detailRef.current.scrollTop = 0;
	}, [detailKey]);

	const commit = (next: number | null) => {
		setDragging(null);
		writePreference(storageKey, next === null ? null : String(Math.round(clampSplit(next, width) * 10) / 10));
	};
	const fromPointer = (clientX: number) => {
		const rect = ref.current?.getBoundingClientRect();
		if (!rect) return percent;
		const rtl = ref.current && getComputedStyle(ref.current).direction === "rtl";
		return clampSplit(((rtl ? rect.right - clientX : clientX - rect.left) * 100) / rect.width, rect.width);
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Home") {
			event.preventDefault();
			commit(null);
			return;
		}
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
		const toward = (event.key === "ArrowRight" ? 1 : -1) * (rtl ? -1 : 1);
		commit(percent + toward * STEP);
	};

	return (
		<div
			ref={ref}
			data-design="split"
			className={cn(
				"min-w-0",
				wide && "grid overflow-hidden rounded-lg border border-line bg-surface",
				!wide && "flex flex-col",
				className,
			)}
			style={
				wide && box
					? { height: box.height, gridTemplateColumns: `minmax(0, ${percent}%) ${BAR}px minmax(0, 1fr)` }
					: undefined
			}
		>
			<section
				ref={listRef}
				data-scroll-restoration-id={scrollIds?.list}
				aria-label={listLabel}
				hidden={!wide && detailOpen}
				// Positioned, so what is absolute in a pane (a hidden label) scrolls with it and never makes the page taller.
				className={cn("relative min-w-0", wide && "overflow-y-auto overscroll-contain bg-sunken")}
			>
				{list}
			</section>
			{wide && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label={t`Resize panes`}
					aria-valuenow={Math.round(percent)}
					aria-valuemin={SPLIT_MIN}
					aria-valuemax={SPLIT_MAX}
					// oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The splitter needs focus for arrow-key resizing.
					tabIndex={0}
					onKeyDown={onKeyDown}
					onDoubleClick={() => commit(null)}
					onPointerDown={(event) => {
						if (event.button !== 0) return;
						event.preventDefault();
						event.currentTarget.setPointerCapture(event.pointerId);
						setDragging(percent);
					}}
					onPointerMove={(event) => {
						if (dragging !== null) setDragging(fromPointer(event.clientX));
					}}
					onPointerUp={(event) => {
						if (dragging !== null) commit(fromPointer(event.clientX));
					}}
					onPointerCancel={() => setDragging(null)}
					className={cn(
						"relative cursor-col-resize touch-none bg-line transition-colors duration-quick outline-none hover:bg-accent-soft focus-visible:bg-accent",
						"after:absolute after:start-[2px] after:top-1/2 after:h-8 after:w-0.5 after:-translate-y-1/2 after:rounded-full after:bg-ink-3",
						dragging !== null && "bg-accent",
					)}
				/>
			)}
			<section
				ref={detailRef}
				data-scroll-restoration-id={scrollIds?.detail}
				aria-label={detailLabel}
				hidden={!wide && !detailOpen}
				className={cn("relative min-w-0", wide && "overflow-y-auto overscroll-contain")}
			>
				{detail}
			</section>
		</div>
	);
}
