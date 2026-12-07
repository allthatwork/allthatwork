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

/** The calendar day (YYYY-MM-DD) of a recorded day, read through `recordedZone`. */
export const recordedDay = (at: Date | string, timeZone: string) =>
	new Intl.DateTimeFormat("en-CA", { timeZone: recordedZone(at, timeZone) }).format(new Date(at));
