import type { UpcomingApplicationEvent } from "@reactive-resume/schema/applications/upcoming";
import { plural, t } from "@lingui/core/macro";

/** Today's four parts of the day, in the account's timezone: they pick the landscape's palette. */
export type DayPeriod = "morning" | "afternoon" | "evening" | "night";

/** The hour (0 to 23) on the account's clock. */
function accountHour(now: Date, timeZone: string) {
	const hour = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" })
		.formatToParts(now)
		.find((part) => part.type === "hour")?.value;
	return Number(hour) % 24;
}

/** Morning 05:00 to before 12:00, afternoon 12:00 to before 17:00, evening 17:00 to before 21:00, night otherwise. */
export function dayPeriod(now: Date, timeZone: string): DayPeriod {
	const hour = accountHour(now, timeZone);
	if (hour >= 5 && hour < 12) return "morning";
	if (hour >= 12 && hour < 17) return "afternoon";
	if (hour >= 17 && hour < 21) return "evening";
	return "night";
}

const ymdFormats = new Map<string, Intl.DateTimeFormat>();

/** Calendar days from `now` to `value` in the account's timezone: 0 today, 1 tomorrow, -1 yesterday. */
export function dayDistance(value: Date | string, now: Date, timeZone: string) {
	// en-CA writes the calendar date as YYYY-MM-DD, which parses as that day's UTC midnight. One formatter per zone:
	// New roles and the counts ask once per row.
	let ymd = ymdFormats.get(timeZone);
	if (!ymd) {
		ymd = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
		ymdFormats.set(timeZone, ymd);
	}
	const format = ymd;
	const key = (date: Date | string) => Date.parse(format.format(new Date(date)));
	return Math.round((key(value) - key(now)) / 86_400_000);
}

type Event<T> = UpcomingApplicationEvent<T>;
type InterviewEvent<T> = Extract<Event<T>, { kind: "interview" }>;

/**
 * Interviews on the account's current day that haven't ended: the upcoming events already leave out finished calls and
 * closed applications, and each interview counts once.
 */
export function interviewsToday<T>(events: readonly Event<T>[], now: Date, timeZone: string) {
	const ids = new Set<string>();
	for (const event of events)
		if (event.kind === "interview" && dayDistance(event.at, now, timeZone) === 0) ids.add(event.interview.id);
	return ids.size;
}

/** Next up: within a week, the interview you have a briefing for leads; otherwise the soonest one. */
export function featuredInterview<T>(
	events: readonly Event<T>[],
	now: Date,
	timeZone: string,
	hasBriefing: (interviewId: string) => boolean,
): InterviewEvent<T> | undefined {
	const interviews = events.flatMap((event) =>
		event.kind === "interview" && dayDistance(event.at, now, timeZone) <= 7 ? [event] : [],
	);
	return interviews.find((event) => hasBriefing(event.interview.id)) ?? interviews[0];
}

export type BriefCounts = {
	/** Interviews today; 0 when interview reminders are off. */
	interviews: number;
	/** Applications in Needs you. */
	attention: number;
	/** Schedule results not read yet. */
	unread: number;
};

/** "1 interview · 2 need attention": the nonzero counts under the date. Undefined while any count is still loading. */
export function briefSummary(counts: BriefCounts | undefined) {
	if (!counts) return undefined;
	const { interviews, attention, unread } = counts;
	const parts = [
		interviews ? plural(interviews, { one: "# interview", other: "# interviews" }) : null,
		attention ? plural(attention, { one: "# needs attention", other: "# need attention" }) : null,
		unread ? plural(unread, { one: "# unread result", other: "# unread results" }) : null,
	].filter((part): part is string => part !== null);
	return parts.length ? parts.join(" · ") : t`Nothing due today`;
}
