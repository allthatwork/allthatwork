import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import { dayKey } from "./interviews";

const DAY_MS = 86_400_000;

/**
 * A day picked by hand (a stage date in the form, an import, Edit date on such an entry) is stored at noon UTC and
 * means that day wherever the account is. Everything logged as it happens (a move, a note) is an instant.
 */
export const isWholeDay = (at: Date | string) => new Date(at).getTime() % DAY_MS === DAY_MS / 2;

/** Interviews and follow-ups always hold their exact time, even on the hour. */
const isWholeDayEntry = (entry: ApplicationTimelineEntry) =>
	(entry.type === "stage" || (entry.type === "note" && !entry.followedUp)) && isWholeDay(entry.at);

/** The zone to read an entry's day in: UTC for a whole day as stored, else the account's timezone. */
export const timelineZone = (entry: ApplicationTimelineEntry, timeZone: string) =>
	isWholeDayEntry(entry) ? "UTC" : timeZone;

/** The calendar day (YYYY-MM-DD) an entry is on, as the timeline, the board and the export show it. */
export const timelineDay = (entry: ApplicationTimelineEntry, timeZone: string) =>
	dayKey(new Date(entry.at), timelineZone(entry, timeZone));

/** The calendar day of a date that is a stage date or an instant, such as the application date. */
export const calendarDay = (at: Date | string, timeZone: string) =>
	dayKey(new Date(at), isWholeDay(at) ? "UTC" : timeZone);

/**
 * The date to send for a day picked in a timeline entry's Edit date. The server keeps the entry's UTC time and replaces
 * its UTC date, so the picked day goes as the UTC date the same number of days away: the entry then lands on that day
 * as the timeline shows it, at the same time of day.
 */
export function timelineEditDate(entry: ApplicationTimelineEntry, picked: string, timeZone: string) {
	const at = new Date(entry.at);
	if (Number.isNaN(at.getTime())) return picked;
	const zone = timelineZone(entry, timeZone);
	const days = Math.round((Date.parse(picked) - Date.parse(dayKey(at, zone))) / DAY_MS);
	const utcDay = Date.parse(dayKey(at, "UTC")) + days * DAY_MS;
	// Across a daylight saving change the offset moves by an hour, which can tip an entry near midnight a day over:
	// check the day it lands on and correct once.
	const landed = dayKey(new Date(utcDay + (at.getTime() % DAY_MS)), zone);
	return dayKey(new Date(utcDay + Date.parse(picked) - Date.parse(landed)), "UTC");
}
