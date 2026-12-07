import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { recordedZone } from "@reactive-resume/schema/applications/recorded-day";
import { dayKey } from "./interviews";

export { isWholeDay, recordedZone } from "@reactive-resume/schema/applications/recorded-day";

/** Interviews and follow-ups always hold their exact time, even on the hour. */
export const timelineZone = (entry: ApplicationTimelineEntry, timeZone: string) =>
	entry.type === "stage" || (entry.type === "note" && !entry.followedUp) ? recordedZone(entry.at, timeZone) : timeZone;

/** The calendar day (YYYY-MM-DD) an entry is on, as the timeline and the export show it. */
export const timelineDay = (entry: ApplicationTimelineEntry, timeZone: string) =>
	dayKey(new Date(entry.at), timelineZone(entry, timeZone));

/** The calendar day (YYYY-MM-DD) of a recorded day such as the application date. */
export const calendarDay = (at: Date | string, timeZone: string) => dayKey(new Date(at), recordedZone(at, timeZone));
