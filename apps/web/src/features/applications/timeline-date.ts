import type { ApplicationStatus, ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { latestStageEntryId } from "@reactive-resume/schema/applications/data";
import { recordedZone } from "@reactive-resume/schema/applications/recorded-day";
import { dayKey } from "./interviews";

export { isWholeDay, recordedZone } from "@reactive-resume/schema/applications/recorded-day";

/** Interviews and follow-ups always hold their exact time, even on the hour. */
export const timelineZone = (entry: ApplicationTimelineEntry, timeZone: string) =>
	entry.type === "stage" || (entry.type === "note" && !entry.followedUp) ? recordedZone(entry.at, timeZone) : timeZone;

/** The calendar day (YYYY-MM-DD) an entry is on, as the timeline and the export show it. */
export const timelineDay = (entry: ApplicationTimelineEntry, timeZone: string) =>
	dayKey(new Date(entry.at), timelineZone(entry, timeZone));

/** Match the API's currentStageAnchor before display sorting. A lane can retire without a new stage write. */
export function currentStageAnchorId(activity: readonly ApplicationTimelineEntry[], status: ApplicationStatus) {
	const latest = latestStageEntryId(activity);
	if (latest === null) return null;
	if (activity.some((entry) => entry.id === latest && entry.type === "stage" && entry.stage === status)) return latest;

	// If the latest write disagrees with the status, the server takes the most recent matching date.
	const matches = activity.filter(
		(entry): entry is Extract<ApplicationTimelineEntry, { type: "stage" }> =>
			entry.type === "stage" && entry.stage === status,
	);
	matches.sort(
		(a, b) => new Date(b.at).getTime() - new Date(a.at).getTime() || (b.writeSequence ?? 0) - (a.writeSequence ?? 0),
	);
	return matches[0]?.id ?? null;
}

/** Order by the day shown, then by instant. Compute the day once per row and leave the source order intact. */
export function orderTimeline(
	activity: readonly ApplicationTimelineEntry[],
	timeZone: string,
	order: "newest" | "oldest",
) {
	return activity
		.map((entry, index) => {
			const time = new Date(entry.at).getTime();
			const day = Number.isNaN(time) ? "" : timelineDay(entry, timeZone);
			return { entry, day, time, noteOrder: entry.type === "note" ? index + 1 : 0 };
		})
		.sort((a, b) => {
			const byDate = a.day.localeCompare(b.day) || a.time - b.time;
			// The API appends tied notes in write order. Only the newest-first view flips them.
			// Keep the server's order for tied stages and all CSV ties.
			return order === "newest" ? -byDate || b.noteOrder - a.noteOrder : byDate;
		});
}
