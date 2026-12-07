import { fromZonedDateTime } from "@reactive-resume/utils/timezone";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** A day picked by hand is stored at noon UTC and means that day in any timezone. */
const isWholeDay = (at: Date) => at.getTime() % DAY_MS === DAY_MS / 2;

/**
 * An entry moved to `date` (YYYY-MM-DD) as seen in `timeZone`: it keeps its clock time there, so it lands on that day
 * in that zone, also across a daylight saving change. A clock time the day skips (spring forward) moves on by an hour.
 * A day picked by hand keeps noon UTC. Returns null when `date` isn't a real day.
 */
export function entryAtOnLocalDay(date: string, existing: Date, timeZone: string): Date | null {
	if (isWholeDay(existing)) {
		const day = new Date(`${date}T12:00:00.000Z`);
		return Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date ? null : day;
	}
	const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.format(existing)
		.replace(/[^\d:]/g, "");
	const [hours = 0, minutes = 0] = clock.split(":").map(Number);
	const seconds = ((existing.getTime() % MINUTE_MS) + MINUTE_MS) % MINUTE_MS;
	const at = (minuteOfDay: number) =>
		minuteOfDay < 24 * 60
			? fromZonedDateTime(
					date,
					`${String(Math.floor(minuteOfDay / 60)).padStart(2, "0")}:${String(minuteOfDay % 60).padStart(2, "0")}`,
					timeZone,
				)
			: null;
	const minute = hours * 60 + minutes;
	const landed = at(minute) ?? at(minute + 60) ?? at(12 * 60);
	return landed ? new Date(landed.getTime() + seconds) : null;
}
