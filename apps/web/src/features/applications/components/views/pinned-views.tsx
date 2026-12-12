import type { ViewsMenuProps } from "./views-button";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useRef } from "react";
import { cn } from "@reactive-resume/utils/style";

type PinnedViewsProps = Pick<ViewsMenuProps, "views" | "active" | "countOf" | "onPick"> & {
	pinned: readonly string[];
};

/** All applications and the pinned views, in the order Manage views keeps, above the results. Nothing without pins. */
export function PinnedViews({ views, pinned, active, countOf, onPick }: PinnedViewsProps) {
	const shown = views.filter((view) => pinned.includes(view.id));
	const activeRef = useRef<HTMLButtonElement>(null);
	const activeId = active?.id ?? null;

	// The chosen pin scrolls into sight when the strip is wider than the screen.
	useEffect(() => {
		activeRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [activeId]);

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
					"inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset pointer-coarse:h-11",
					on ? "bg-accent-soft text-accent-text" : "text-ink hover:bg-hover",
				)}
			>
				{name}
				<span className="font-mono text-xs tabular-nums">{countOf(view)}</span>
			</button>
		);
	};

	return (
		<div role="group" aria-label={t`Pinned views`} className="-mb-2 flex max-w-full min-w-0 gap-1 overflow-x-auto">
			{chip(null, <Trans>All applications</Trans>)}
			{shown.map((view) => chip(view, view.name))}
		</div>
	);
}
