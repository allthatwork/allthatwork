import type { FilterOption } from "./filter";
import type { ApplicationSummary } from "./types";
import type { ApplicationFilters } from "@reactive-resume/schema/applications/filters";
import { DEFAULT_APPLICATION_FILTERS, NOT_SET } from "@reactive-resume/schema/applications/filters";
import { laneKey } from "./lane-marks";

/** How many named lanes get a shortcut; the rest stay in the Lane filter. */
const LANE_SHORTCUT_COUNT = 3;

const hasPrimary = (application: ApplicationSummary) => Boolean(application.targetingPrimaryLane?.trim());

/** Shortcuts show once any application has a primary lane. */
export const showLaneShortcuts = (applications: readonly ApplicationSummary[]) => applications.some(hasPrimary);

/**
 * The shortcuts: the Lane filter's first three named options that some application has as its primary lane, in the
 * filter's order, then No lane when an application has no primary lane. The options are the Lane filter's own, so a
 * shortcut and the filter always name the same lanes; a lane nobody uses as primary would only ever show nothing.
 */
export function laneShortcuts(options: readonly FilterOption[], applications: readonly ApplicationSummary[]) {
	const primaries = new Set(
		applications.filter(hasPrimary).map((application) => laneKey(application.targetingPrimaryLane ?? "")),
	);
	const named = options
		.filter((option) => option.value !== NOT_SET && primaries.has(laneKey(option.value)))
		.slice(0, LANE_SHORTCUT_COUNT);
	const none = options.find((option) => option.value === NOT_SET);
	const unassigned = applications.some((application) => !hasPrimary(application));
	return none && unassigned ? [...named, none] : named;
}

/** A shortcut is on when the filter holds just its lane, matched on the primary lane only. */
export const isLaneShortcutOn = (filters: ApplicationFilters, value: string) =>
	filters.laneMode === "primary" && filters.lane.length === 1 && laneKey(filters.lane[0] ?? "") === laneKey(value);

/**
 * One press filters to that primary lane alone; the same press clears the lane filter. Every other filter stays as it
 * was, and the Lane filter's own either-lane matching is untouched until a shortcut is pressed.
 */
export function toggleLaneShortcut(filters: ApplicationFilters, value: string): ApplicationFilters {
	if (isLaneShortcutOn(filters, value)) return { ...filters, lane: [], laneMode: DEFAULT_APPLICATION_FILTERS.laneMode };
	return { ...filters, lane: [value], laneMode: "primary" };
}
