/**
 * The hour and minute as a clock in this language writes them: no leading zero on a 12-hour clock ("9:05 AM"), two
 * digits on a 24-hour one ("09:05"). For times on screen; form values keep their own `hourCycle: "h23"`.
 */
export const clockParts = (locale: string): Intl.DateTimeFormatOptions => ({
	hour: new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 ? "numeric" : "2-digit",
	minute: "2-digit",
});
