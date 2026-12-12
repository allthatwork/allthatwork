import type { FilterContext, FiltersChange } from "../filter";
import type { ApplicationSummary } from "../types";
import type { ApplicationFilters } from "@reactive-resume/schema/applications/filters";
import { t } from "@lingui/core/macro";
import { NOT_SET } from "@reactive-resume/schema/applications/filters";
import { cn } from "@reactive-resume/utils/style";
import { facetOptions } from "../filter";
import { useLaneMarks } from "../lane-mark-store";
import { resolveLaneMark } from "../lane-marks";
import { isLaneShortcutOn, laneShortcuts, showLaneShortcuts, toggleLaneShortcut } from "../lane-shortcuts";
import { LaneMarkTile } from "./lane-icon";

type LaneShortcutsProps = {
	/** Every application, before filtering: the shortcuts don't change as the results narrow. */
	applications: readonly ApplicationSummary[];
	filters: ApplicationFilters;
	onChange: FiltersChange;
	context: FilterContext;
	/** The profile's lanes, which lead the Lane filter's options. */
	lanes: readonly string[];
	className?: string;
};

/**
 * One press per lane above the List: it filters to that primary lane, and pressing it again clears the lane filter.
 * Plain toggle buttons beside the list, never inside a row's link.
 */
export function LaneShortcuts({ applications, filters, onChange, context, lanes, className }: LaneShortcutsProps) {
	const { marks } = useLaneMarks();
	if (!showLaneShortcuts(applications)) return null;
	const options = laneShortcuts(facetOptions("lane", { applications, filters, context, lanes }), applications);
	if (options.length === 0) return null;

	return (
		<div role="group" aria-label={t`Filter by primary lane`} className={cn("flex flex-wrap gap-1 pt-3", className)}>
			{options.map((option) => {
				const on = isLaneShortcutOn(filters, option.value);
				const mark = option.value === NOT_SET ? ({ kind: "none" } as const) : resolveLaneMark(option.value, marks);
				return (
					<button
						key={option.value}
						type="button"
						aria-pressed={on}
						onClick={() => onChange(toggleLaneShortcut(filters, option.value))}
						className={cn(
							"flex min-h-9 max-w-full cursor-pointer items-center gap-2 rounded-md py-1 ps-1.5 pe-2.5 text-start text-sm/5 font-medium text-ink-2 transition-colors duration-quick hover:bg-hover hover:text-ink pointer-coarse:min-h-11",
							"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
							on && "bg-accent-soft text-accent-text hover:bg-accent-soft hover:text-accent-text",
						)}
					>
						<LaneMarkTile mark={mark} size={24} decorative />
						<span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">
							{option.label}
						</span>
					</button>
				);
			})}
		</div>
	);
}
