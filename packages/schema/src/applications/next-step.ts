import type { ApplicationStatus, ApplicationTimelineEntry, InterviewTimelineEntry } from "./data";
import { POSTING_CLOSES_SOON_DAYS } from "@reactive-resume/utils/reminders";
import { latestStageEntryId } from "./data";
import { followUpInstant } from "./follow-up";
import { dayKey, daysBetween, daysSinceRecorded, recordedDay } from "./recorded-day";

const DAY_MS = 86_400_000;
/** Default days of silence before a follow-up is suggested; each account can change it (0 turns it off). */
const FOLLOW_UP_AFTER_DAYS = 10;

export type ApplicationStageSource = {
	status: ApplicationStatus;
	activity: readonly ApplicationTimelineEntry[];
	appliedAt: Date | string;
};
/** The person a Saved application suggests asking for a referral. `connectedOn` is a day, YYYY-MM-DD. */
export type ReferralContact = { id: string; name: string; position: string; connectedOn: string | null };
type NextStepSource = ApplicationStageSource & {
	followUpAt: Date | string | null;
	followUpNote: string | null;
	followUpDateOnly?: boolean | undefined;
	/** When the posting stops taking applications. Optional for callers (and older servers) that don't send it. */
	closesAt?: Date | string | null | undefined;
	/** Picked by the server for a Saved application. Optional for callers (and older servers) that don't send it. */
	referralContact?: ReferralContact | null | undefined;
};

/**
 * What an application needs next: an offer decision or deadline at Offer; otherwise the earliest upcoming
 * interview, follow-up date, then what its stage awaits. Closed applications need nothing.
 */
export type OfferHint = { respondBy: string | null };

/** A newest offer with no deadline deliberately clears the older deadline. */
export function latestOfferHints(
	items: readonly {
		applicationId: string | null;
		createdAt: Date | string;
		data: { kind: string; respondBy?: string | null | undefined };
	}[],
): ReadonlyMap<string, OfferHint> {
	const hints = new Map<string, OfferHint & { at: number }>();
	for (const item of items) {
		if (item.data.kind !== "offer" || !item.applicationId) continue;
		const at = new Date(item.createdAt).getTime();
		const known = hints.get(item.applicationId);
		if (!known || at > known.at) hints.set(item.applicationId, { respondBy: item.data.respondBy ?? null, at });
	}
	return hints;
}

export type NextStep =
	| { kind: "interview"; interview: InterviewTimelineEntry; at: Date }
	| { kind: "follow-up"; at: Date; note: string; overdue: boolean }
	/** Silence past the follow-up mark: since applying or the screen, or (`after: "interview"`) since the last interview. */
	| { kind: "no-reply"; days: number; after?: "interview" }
	| { kind: "waiting"; days: number | null }
	/** Interview stage with every recorded interview behind it: the employer's answer is due. */
	| { kind: "interview-feedback"; days: number | null }
	/** Interview stage with no interview recorded yet. */
	| { kind: "no-interview"; days: number | null }
	/** Offer stage: the user decides. */
	| { kind: "offer"; days: number | null; respondBy: Date | null; overdue: boolean; terms: boolean }
	| { kind: "not-applied" }
	/** Saved, someone they know works there and nobody was asked yet: takes the place of `not-applied`. */
	| { kind: "referral"; contact: ReferralContact }
	/** Saved, and the posting closes today or within the next few calendar days (`days`: 0 is today). */
	| { kind: "closing"; at: Date; days: number }
	| { kind: "closed" };

/** The latest canonical category entry. Lane-only moves never restart the employer-reply clock. */
export function applicationStageSince(application: ApplicationStageSource): Date | null {
	const entries = application.activity.filter(
		(entry) => entry.type === "stage" && entry.stage === application.status && entry.canonicalTransition !== false,
	);
	const latest = entries.toSorted((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())[0];
	if (latest?.type === "stage" && latest.dateUnknown) return null;
	return new Date(latest?.at ?? application.appliedAt);
}

/** A Saved application's posting deadline, when it hasn't passed and falls within the closing-soon days. */
function closingSoon(application: NextStepSource, now: Date, timeZone: string): NextStep | null {
	if (application.status !== "saved" || !application.closesAt) return null;
	const at = new Date(application.closesAt);
	if (Number.isNaN(at.getTime()) || at.getTime() < now.getTime()) return null;
	const days = daysBetween(now, at, timeZone);
	return days <= POSTING_CLOSES_SOON_DAYS ? { kind: "closing", at, days } : null;
}

/**
 * Calendar days since the application entered its current stage, in the account's timezone: "Applied today" until
 * midnight there, then "1 day ago", as the dates beside it read. Moving between lanes of that stage doesn't count.
 */
const daysInStage = (application: ApplicationStageSource, now: Date, timeZone: string) => {
	const since = applicationStageSince(application);
	return since ? Math.max(0, daysSinceRecorded(since, now, timeZone)) : null;
};

/** Whether at least `days` whole days have passed since `since`: when a reminder appears is elapsed time, not dates. */
const quietFor = (since: number, now: Date, days: number) => now.getTime() - since >= days * DAY_MS;

export function getNextStep(
	application: NextStepSource,
	now = new Date(),
	timeZone = "UTC",
	offer?: OfferHint | null,
	/** The account's days without a reply before "no reply" is suggested; 0 never suggests it. */
	noReplyDays = FOLLOW_UP_AFTER_DAYS,
): NextStep {
	if (application.status === "closed") return { kind: "closed" };
	if (application.status === "offer") {
		if (!offer?.respondBy && application.followUpAt) {
			const at = followUpInstant(application, timeZone) ?? new Date(application.followUpAt);
			return { kind: "follow-up", at, note: application.followUpNote ?? "", overdue: at.getTime() < now.getTime() };
		}
		const respondBy = offer?.respondBy ? new Date(offer.respondBy) : null;
		return {
			kind: "offer",
			days: daysInStage(application, now, timeZone),
			respondBy,
			overdue: respondBy !== null && respondBy.getTime() < now.getTime(),
			terms: offer !== null,
		};
	}

	const upcoming = application.activity
		.filter((entry): entry is InterviewTimelineEntry => entry.type === "interview")
		.map((interview) => ({ interview, at: new Date(interview.at) }))
		.filter(({ interview, at }) => at.getTime() + interview.durationMinutes * 60_000 >= now.getTime())
		.sort((a, b) => a.at.getTime() - b.at.getTime())[0];
	if (upcoming) return { kind: "interview", ...upcoming };

	const closing = closingSoon(application, now, timeZone);
	if (application.followUpAt) {
		const at = followUpInstant(application, timeZone) ?? new Date(application.followUpAt);
		if (!closing || at.getTime() - now.getTime() <= DAY_MS)
			return { kind: "follow-up", at, note: application.followUpNote ?? "", overdue: at.getTime() < now.getTime() };
	}
	if (closing) return closing;

	if (application.status === "saved")
		return application.referralContact
			? { kind: "referral", contact: application.referralContact }
			: { kind: "not-applied" };

	const days = daysInStage(application, now, timeZone);
	const since = applicationStageSince(application)?.getTime();
	const stageEntryId = latestStageEntryId(
		application.activity.filter((entry) => entry.type === "stage" && entry.canonicalTransition !== false),
	);
	// Write order identifies a visit even when its display date is backdated.
	const visit = application.activity.find((entry) => entry.id === stageEntryId);
	const visitSince = visit?.type === "stage" ? (visit.dateUnknown ? undefined : new Date(visit.at).getTime()) : since;
	const contacted = application.activity.reduce((latest, entry) => {
		if (entry.type !== "note" || entry.followedUp?.stageEntryId !== stageEntryId) return latest;
		const at = new Date(entry.at).getTime();
		// A whole-day stage date is stored at noon UTC; contact earlier that day, in the account's timezone, still counts.
		return at <= now.getTime() &&
			(visitSince === undefined || dayKey(new Date(at), timeZone) >= recordedDay(new Date(visitSince), timeZone))
			? Math.max(latest, at)
			: latest;
	}, -Infinity);
	// Going quiet after a screen is as common as after applying: both get the same nudge. When it appears is elapsed
	// time; the days it names are calendar days, counted from the contact or the stage's day.
	if (
		(application.status === "applied" || application.status === "screening") &&
		noReplyDays > 0 &&
		(Number.isFinite(contacted) || visitSince !== undefined)
	) {
		const quiet = Number.isFinite(contacted)
			? { since: contacted, days: daysBetween(new Date(contacted), now, timeZone) }
			: { since: visitSince ?? 0, days: daysSinceRecorded(new Date(visitSince ?? 0), now, timeZone) };
		if (quietFor(quiet.since, now, noReplyDays)) return { kind: "no-reply", days: Math.max(0, quiet.days) };
	}
	if (application.status === "interview") {
		// Interviews of this stage, by when they ended (one that began before the stage still counts if it ended after).
		const ended =
			visitSince === undefined
				? []
				: application.activity
						.filter((entry): entry is InterviewTimelineEntry => entry.type === "interview")
						.map((entry) => new Date(entry.at).getTime() + entry.durationMinutes * 60_000)
						.filter((end) => end >= visitSince);
		if (ended.length === 0) return { kind: "no-interview", days };
		// No word since the last interview ended, counted from then.
		const last = Math.max(...ended, contacted);
		return noReplyDays > 0 && quietFor(last, now, noReplyDays)
			? { kind: "no-reply", days: Math.max(0, daysBetween(new Date(last), now, timeZone)), after: "interview" }
			: { kind: "interview-feedback", days };
	}
	return { kind: "waiting", days };
}

/**
 * How many days an application at Applied has been quiet once it's past the account's stalled days, or null when it
 * isn't stalled. It reads the no-reply clock, so a recorded follow-up starts it again, and a follow-up date or an
 * interview still to come means it isn't stalled. 0 days turns it off.
 */
export function stalledFor(
	application: NextStepSource,
	now: Date,
	timeZone: string,
	stalledDays: number,
): number | null {
	if (application.status !== "applied") return null;
	const step = getNextStep(application, now, timeZone, undefined, stalledDays);
	return step.kind === "no-reply" ? step.days : null;
}

/** Interviews this close count as needing the user now (preparation), not just as coming up. */
const INTERVIEW_ATTENTION_MS = 7 * DAY_MS;

/**
 * Whether a next step needs the user: an interview within a week, a follow-up due within a day or overdue, no reply
 * after the account's no-reply days, an offer to decide, or a saved job whose posting is about to close. Career → Today and the Applications banner both read this.
 */
export function needsAttention(step: NextStep, now = new Date()): boolean {
	switch (step.kind) {
		case "interview":
			return step.at.getTime() - now.getTime() <= INTERVIEW_ATTENTION_MS;
		case "follow-up":
			return step.at.getTime() - now.getTime() <= DAY_MS;
		case "closing":
			return step.at.getTime() >= now.getTime();
		case "no-reply":
		case "offer":
			return true;
		default:
			return false;
	}
}

/** Whether a set follow-up is overdue or due within a day, read in the account's timezone: logging contact finishes it. */
export function isFollowUpDue(
	application: { followUpAt: Date | string | null; followUpDateOnly?: boolean | undefined },
	timeZone: string,
	now = new Date(),
) {
	if (!application.followUpAt) return false;
	const at = followUpInstant(application, timeZone) ?? new Date(application.followUpAt);
	return needsAttention({ kind: "follow-up", at, note: "", overdue: false }, now);
}

/** Whether Followed up can be logged: on any open application, and on a saved one only to finish a due follow-up. */
export const canLogFollowUp = (
	application: Parameters<typeof isFollowUpDue>[0] & { status: ApplicationStatus },
	timeZone: string,
	now = new Date(),
) => application.status !== "closed" && (application.status !== "saved" || isFollowUpDue(application, timeZone, now));

/** A follow-up the user owes: one that is due, or a reply that's late by the account's no-reply days. */
export const needsFollowUp = (step: NextStep, now = new Date()) =>
	(step.kind === "follow-up" || step.kind === "no-reply") && needsAttention(step, now);

/**
 * Sort key for "Next step": dated steps first, soonest first; then the rest by when they entered their stage, so the
 * longest wait comes first. Compare the rank, then the time; callers break ties by ID so the order is stable.
 */
export function nextStepSortKey(
	application: NextStepSource,
	now = new Date(),
	timeZone = "UTC",
	offer?: OfferHint | null,
	noReplyDays = FOLLOW_UP_AFTER_DAYS,
): [rank: number, time: number] {
	const step = getNextStep(application, now, timeZone, offer, noReplyDays);
	if (step.kind === "interview" || step.kind === "follow-up" || step.kind === "closing") return [0, step.at.getTime()];
	if (step.kind === "offer" && step.respondBy) return [0, step.respondBy.getTime()];
	return [1, applicationStageSince(application)?.getTime() ?? Infinity];
}

/** Stable ordering shared by both lists and Today; reversing the date order keeps ID ties stable. */
export function compareNextStepSortKeys(
	a: readonly [number, number],
	b: readonly [number, number],
	aId: string,
	bId: string,
	direction: "asc" | "desc" = "asc",
) {
	return (direction === "asc" ? 1 : -1) * (a[0] - b[0] || a[1] - b[1]) || aId.localeCompare(bId);
}
