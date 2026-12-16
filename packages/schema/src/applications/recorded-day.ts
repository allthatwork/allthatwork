/**
 * The one place that works out which calendar day a moment falls on. Every date the app shows for an application, and
 * every count of days beside it ("Applied 3 days ago"), goes through here, so they all agree in the account's
 * timezone. `tooling/rules/application-dates.test.ts` fails on a day worked out anywhere else.
 */

const DAY_MS = 86_400_000;

/**
 * A day picked by hand (a stage date in a form, an import, Edit date on such an entry) is stored at noon UTC and means
 * that day wherever the account is. Everything logged as it happens (a move, a note) is an instant.
 */
export const isWholeDay = (at: Date | string) => new Date(at).getTime() % DAY_MS === DAY_MS / 2;

/**
 * The zone to read a recorded day in (a stage date, the application date, when it was sent or closed): UTC for a whole
 * day as stored, else the account's timezone. The app, the export and the server read these days through it, so they
 * agree.
 */
export const recordedZone = (at: Date | string, timeZone: string) => (isWholeDay(at) ? "UTC" : timeZone);

// One formatter per zone: the board and the counts ask once per card.
const formats = new Map<string, Intl.DateTimeFormat | null>();

function dayFormat(timeZone: string) {
	if (!formats.has(timeZone)) {
		let format: Intl.DateTimeFormat | null;
		try {
			format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
		} catch {
			format = null;
		}
		formats.set(timeZone, format);
	}
	return formats.get(timeZone) ?? null;
}

/** The calendar day (YYYY-MM-DD) a moment falls on in a timezone. An unknown zone reads as UTC. */
export function dayKey(at: Date | string, timeZone: string): string {
	const date = new Date(at);
	const format = dayFormat(timeZone) ?? dayFormat("UTC");
	const parts = Object.fromEntries(format?.formatToParts(date).map(({ type, value }) => [type, value]) ?? []);
	return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The calendar day a moment falls on in a timezone, as days since 1 January 1970: one more for each day after. */
export const dayNumber = (at: Date | string, timeZone: string) => Date.parse(dayKey(at, timeZone)) / DAY_MS;

/** Calendar days from one moment's day to another's in a timezone: 0 the same day, 1 the next, -1 the day before. */
export const daysBetween = (from: Date | string, to: Date | string, timeZone: string) =>
	dayNumber(to, timeZone) - dayNumber(from, timeZone);

/** The calendar day (YYYY-MM-DD) of a recorded day, read through `recordedZone`. */
export const recordedDay = (at: Date | string, timeZone: string) => dayKey(at, recordedZone(at, timeZone));

/** Calendar days from a recorded day (read through `recordedZone`) to the day `now` falls on in the account's timezone. */
export const daysSinceRecorded = (at: Date | string, now: Date | string, timeZone: string) =>
	dayNumber(now, timeZone) - Date.parse(recordedDay(at, timeZone)) / DAY_MS;
