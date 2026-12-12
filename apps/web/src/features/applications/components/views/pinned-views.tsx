import type { ViewsMenuProps } from "./views-button";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useRef } from "react";
import { cn } from "@reactive-resume/utils/style";

/** Scrolls only the row sideways to show the chip; `scrollIntoView` would also move the page. */
export function revealInRow(row: HTMLElement, chip: HTMLElement) {
	const box = row.getBoundingClientRect();
	const rect = chip.getBoundingClientRect();
	if (rect.left < box.left) row.scrollLeft -= box.left - rect.left;
	else if (rect.right > box.right) row.scrollLeft += rect.right - box.right;
}

type PinnedViewsProps = Pick<ViewsMenuProps, "views" | "active" | "countOf" | "onPick"> & {
	pinned: readonly string[];
	className?: string;
};

/** All applications and the pinned views, in the order Manage views keeps, above the results. Nothing without pins. */
export function PinnedViews({ views, pinned, active, countOf, onPick, className }: PinnedViewsProps) {
	const shown = views.filter((view) => pinned.includes(view.id));
	const rowRef = useRef<HTMLDivElement>(null);
	const activeRef = useRef<HTMLButtonElement>(null);
	const activeId = active?.id ?? null;

	// The chosen pin scrolls into sight when the strip is wider than the screen: when it's chosen, when it appears or moves
	// (pinned or reordered), and again once the web font has widened the chips.
	const order = shown.map((view) => view.id).join();
	useEffect(() => {
		const reveal = () => {
			if (rowRef.current && activeRef.current) revealInRow(rowRef.current, activeRef.current);
		};
		reveal();
		void document.fonts?.ready.then(reveal);
	}, [activeId, order]);

	if (shown.length === 0) return null;

	const chip = (view: ApplicationView | null, name: ReactNode) => {
		const on = view ? view.id === activeId : active === null;
		return (
			<button
				key={view?.id ?? "all"}
				ref={on ? activeRef : undefined}
				type="button"
				aria-pressed={on}
				onClick={() => !on && onPick(view)}
				className={cn(
					"inline-flex min-h-9 max-w-[80%] shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-start text-sm/5 font-medium break-words transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset pointer-coarse:min-h-11",
					on ? "bg-accent-soft text-accent-text" : "text-ink hover:bg-hover",
				)}
			>
				<span className="min-w-0">{name}</span>
				<span className="shrink-0 font-mono text-xs tabular-nums">{countOf(view)}</span>
			</button>
		);
	};

	return (
		<div
			ref={rowRef}
			role="group"
			aria-label={t`Pinned views`}
			className={cn("flex max-w-full min-w-0 gap-1 overflow-x-auto", className)}
		>
			{chip(null, <Trans>All applications</Trans>)}
			{shown.map((view) => chip(view, view.name))}
		</div>
	);
}
