import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { dayKey } from "./interviews";

const DAY_MS = 86_400_000;

/**
 * A day picked by hand (a stage date in the form, an import, Edit date on such an entry) is stored at noon UTC and
 * means that day wherever the account is. Everything logged as it happens (a move, a note) is an instant.
 */
export const isWholeDay = (at: Date | string) => new Date(at).getTime() % DAY_MS === DAY_MS / 2;

/**
 * The zone to read a recorded day in (a stage date, the application date, when it was sent or closed): UTC for a whole
 * day as stored, else the account's timezone. Every screen and the export read these days through it, so they agree.
 */
export const recordedZone = (at: Date | string, timeZone: string) => (isWholeDay(at) ? "UTC" : timeZone);

/** Interviews and follow-ups always hold their exact time, even on the hour. */
export const timelineZone = (entry: ApplicationTimelineEntry, timeZone: string) =>
	entry.type === "stage" || (entry.type === "note" && !entry.followedUp) ? recordedZone(entry.at, timeZone) : timeZone;

/** The calendar day (YYYY-MM-DD) an entry is on, as the timeline and the export show it. */
export const timelineDay = (entry: ApplicationTimelineEntry, timeZone: string) =>
	dayKey(new Date(entry.at), timelineZone(entry, timeZone));

/** The calendar day (YYYY-MM-DD) of a recorded day such as the application date. */
export const calendarDay = (at: Date | string, timeZone: string) => dayKey(new Date(at), recordedZone(at, timeZone));
