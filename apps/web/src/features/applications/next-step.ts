import type { ApplicationSummary } from "./types";
import type { ApplicationStageSource, NextStep, OfferHint } from "@reactive-resume/schema/applications/next-step";
export type { NextStep, OfferHint } from "@reactive-resume/schema/applications/next-step";
import type { InterviewKind } from "@reactive-resume/schema/applications/data";
import type { IconName } from "@reactive-resume/ui/components/icon";
import { plural, t } from "@lingui/core/macro";
import { useRouteContext } from "@tanstack/react-router";
import { hasApplicationSubmission } from "@reactive-resume/schema/applications/data";
import {
	getNextStep,
	needsAttention,
	needsFollowUp as owesFollowUp,
	stalledFor,
} from "@reactive-resume/schema/applications/next-step";
import { applicationSentAt } from "@reactive-resume/schema/applications/outcomes";
import { daysSinceRecorded } from "@reactive-resume/schema/applications/recorded-day";
import { NO_REPLY_DAYS, STALLED_DAYS } from "@reactive-resume/utils/reminders";
import { dayKey, interviewKindOf } from "./interviews";
import { isCurrentLaneEvent } from "./lanes";
import { getClosedReasonLabel } from "./stages";
import { recordedZone } from "./timeline-date";
import { formatInZone } from "@/features/career/shared";
import { clockParts } from "@/libs/clock";

type StageSource = ApplicationStageSource & {
	laneId?: string | null | undefined;
};

export {
	canLogFollowUp,
	getNextStep,
	needsAttention,
	nextStepSortKey,
	compareNextStepSortKeys,
	stalledFor,
} from "@reactive-resume/schema/applications/next-step";

export function useNoReplyDays() {
	const { session } = useRouteContext({ strict: false });
	return session?.user.noReplyDays ?? NO_REPLY_DAYS.default;
}

export function useStalledDays() {
	const { session } = useRouteContext({ strict: false });
	return session?.user.stalledDays ?? STALLED_DAYS.default;
}

/** The next step as a screen shows it: a stalled application keeps the no-reply step, marked. */
export type ShownStep = NextStep & { stalled?: true };

/** A follow-up the user owes, for the nudge: a stalled application is past the point of one. */
export const needsFollowUp = (step: ShownStep, now = new Date()) => !step.stalled && owesFollowUp(step, now);

/** Reads an application's next step with the account's no-reply and stalled days. */
export function useShownStep() {
	const noReplyDays = useNoReplyDays();
	const stalledDays = useStalledDays();
	return (
		application: Parameters<typeof getNextStep>[0],
		now: Date | undefined,
		timeZone: string,
		offer?: OfferHint | null,
	): ShownStep => {
		const at = now ?? new Date();
		const days = stalledFor(application, at, timeZone, stalledDays);
		return days === null
			? getNextStep(application, at, timeZone, offer, noReplyDays)
			: { kind: "no-reply", days, stalled: true };
	};
}

/** Calendar days in the current lane in the account's timezone, including lane-only moves: 0 is "since today". */
export const daysInLane = (application: StageSource, now: Date, timeZone: string) => {
	const entry = application.activity
		.filter((entry) => isCurrentLaneEvent(entry, application))
		.toSorted((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())[0];
	if (entry?.type === "stage" && entry.dateUnknown) return null;
	return Math.max(0, daysSinceRecorded(entry?.at ?? application.appliedAt, now, timeZone));
};

export type NextStepText = { icon: IconName; title: string; sub: string; tone: "normal" | "warn" | "muted" };

export const closingTitle = (days: number) =>
	days <= 0
		? t`Posting closes today`
		: days === 1
			? t`Posting closes tomorrow`
			: plural(days, { one: "Posting closes in # day", other: "Posting closes in # days" });

const noReplyIn = (step: { days: number }) =>
	plural(step.days, { one: "No reply in # day", other: "No reply in # days" });

const formatWhen = (date: Date, locale: string, timeZone: string, withTime: boolean) =>
	date.toLocaleString(locale, {
		weekday: "short",
		day: "numeric",
		month: "short",
		timeZone,
		...(withTime ? clockParts(locale) : {}),
	});

const referralTitle = ({ contact: { name } }: Extract<NextStep, { kind: "referral" }>) =>
	t`Ask ${name} for a referral before you apply`;

/** How a next step reads in the list, on cards and in the detail sheet. */
export function describeNextStep(
	step: ShownStep,
	application: Pick<ApplicationSummary, "status" | "closedReason">,
	locale: string,
	timeZone: string,
): NextStepText {
	switch (step.kind) {
		case "interview": {
			const kind = interviewKindOf(step.interview.kind)?.label ?? step.interview.kind;
			const where = step.interview.location ? ` · ${step.interview.location}` : "";
			return {
				icon: "calendar-dot",
				title: t`${kind} interview`,
				sub: `${formatWhen(step.at, locale, timeZone, true)}${where}`,
				tone: "normal",
			};
		}
		case "offer":
			return step.respondBy
				? {
						icon: step.overdue ? "clock" : "calendar-dot",
						title: t`Reply to the offer`,
						sub: t`By ${formatWhen(step.respondBy, locale, timeZone, true)}`,
						tone: step.overdue ? "warn" : "normal",
					}
				: step.terms
					? { icon: "scales", title: t`Decide on the offer`, sub: t`Compare it with your other offers`, tone: "normal" }
					: {
							icon: "scales",
							title: t`Add the offer's terms`,
							sub: t`Pay, deadline and conditions, so you can compare and decide`,
							tone: "normal",
						};
		case "follow-up":
			return {
				icon: step.overdue ? "clock" : "calendar-dot",
				title: step.note || t`Follow up`,
				sub: formatWhen(step.at, locale, timeZone, false),
				tone: step.overdue ? "warn" : "normal",
			};
		case "no-reply":
			if (step.stalled) return { icon: "clock", title: t`Stalled`, sub: noReplyIn(step), tone: "warn" };
			return {
				icon: "clock",
				title:
					step.after === "interview"
						? plural(step.days, {
								one: "No word since your interview # day ago",
								other: "No word since your interview # days ago",
							})
						: noReplyIn(step),
				sub: t`A short follow-up is usually fine now`,
				tone: "warn",
			};
		case "waiting":
			return application.status === "applied"
				? {
						icon: "hourglass",
						title:
							step.days === null
								? t`Waiting to hear back`
								: step.days === 0
									? t`Applied today`
									: plural(step.days, { one: "Applied # day ago", other: "Applied # days ago" }),
						sub: "",
						tone: "normal",
					}
				: {
						icon: "hourglass",
						title: t`Waiting to hear back`,
						sub:
							step.days === null
								? ""
								: step.days === 0
									? t`Since today`
									: plural(step.days, { one: "For # day", other: "For # days" }),
						tone: "normal",
					};
		case "interview-feedback":
			return {
				icon: "hourglass",
				title: t`Waiting for interview feedback`,
				sub:
					step.days === null
						? ""
						: step.days === 0
							? t`Since today`
							: plural(step.days, { one: "For # day", other: "For # days" }),
				tone: "normal",
			};
		case "no-interview":
			return {
				icon: "calendar-dot",
				title: t`No interview scheduled`,
				sub: t`Add the date when you have it`,
				tone: "normal",
			};
		case "not-applied":
			return { icon: "bookmark-simple", title: t`Not applied yet`, sub: "", tone: "muted" };
		case "referral":
			return { icon: "chat-text", title: referralTitle(step), sub: step.contact.position, tone: "normal" };
		case "closing":
			return {
				icon: "clock",
				title: closingTitle(step.days),
				sub: formatWhen(step.at, locale, timeZone, false),
				tone: "warn",
			};
		case "closed":
			return {
				icon: "check",
				title: application.closedReason ? getClosedReasonLabel(application.closedReason) : t`Closed`,
				sub: "",
				tone: "muted",
			};
	}
}

/**
 * "Needs you" on Applications: a step the user owes (a due follow-up, a late reply, an offer to answer). An interview
 * this week is on the calendar; it is not something owed.
 */
export const needsYou = (step: NextStep, now = new Date()) => step.kind !== "interview" && needsAttention(step, now);

export type NextStepLine = {
	title: string;
	sub: string;
	/** The row wears the "Needs you" badge. */
	needsYou: boolean;
	/** Nothing to do: the title is quiet. */
	muted: boolean;
};

type LineSource = Pick<ApplicationSummary, "status" | "closedReason" | "createdAt" | "appliedAt" | "activity">;

/** "9 Nov", "Mon 9 Nov" or "Monday 9 Nov" in the account's timezone. */
export function stepDate(date: Date | string, locale: string, timeZone: string, weekday?: "short" | "long") {
	return formatInZone(date, locale, timeZone, { weekday, day: "numeric", month: "short" });
}
/** "5:30 PM" or "17:30" in the account's timezone: the account's language decides the clock, as on Today. */
export function stepTime(date: Date | string, locale: string, timeZone: string) {
	return formatInZone(date, locale, timeZone, clockParts(locale));
}

/**
 * "Dec 5", with the year when it isn't this year's. `valueZone` reads the date in another zone than the account's (a
 * day picked by hand, in UTC); this year is always the account's.
 */
export function deadlineDate(
	value: Date | string,
	locale: string,
	timeZone: string,
	now = new Date(),
	valueZone = timeZone,
) {
	const year = (date: Date | string, zone: string) => dayKey(date, zone).slice(0, 4);
	return formatInZone(value, locale, valueZone, {
		day: "numeric",
		month: "short",
		...(year(value, valueZone) === year(now, timeZone) ? {} : { year: "numeric" }),
	});
}

/** What an interview is called in a next step: "Screening call", "Technical interview". */
export const interviewStepTitle = (kind: InterviewKind) => {
	if (kind === "screening") return t`Screening call`;
	const label = interviewKindOf(kind)?.label ?? kind;
	return t`${label} interview`;
};

/**
 * The next step as the list and the board write it: what to do, then when. `weekday` is long in the list and short on
 * a board card.
 */
export function describeNextStepLine(
	step: ShownStep,
	application: LineSource,
	locale: string,
	timeZone: string,
	now = new Date(),
	weekday: "short" | "long" = "long",
): NextStepLine {
	const day = (date: Date | string, withWeekday = false) =>
		stepDate(date, locale, timeZone, withWeekday ? weekday : undefined);
	const owed = needsYou(step, now);
	// Recorded days (applied, closed) keep a day picked by hand, as the timeline and the stage history show them.
	const recorded = (date: Date | string) => stepDate(date, locale, recordedZone(date, timeZone));
	const sentAt = applicationSentAt({ ...application, resumeId: null });
	const sent = sentAt ? recorded(sentAt) : "";

	switch (step.kind) {
		case "interview":
			return {
				title: interviewStepTitle(step.interview.kind),
				sub: `${day(step.at, true)}, ${stepTime(step.at, locale, timeZone)}`,
				needsYou: false,
				muted: false,
			};
		case "follow-up": {
			const due = day(step.at, true);
			return {
				title: step.note || t`Send a follow-up`,
				sub: step.overdue ? (sent ? t`Overdue · applied ${sent}` : t`Overdue · was due ${due}`) : due,
				needsYou: owed,
				muted: false,
			};
		}
		case "no-reply":
			return {
				title: step.stalled ? t`Stalled` : t`Send a follow-up`,
				sub:
					step.after === "interview"
						? plural(step.days, { one: "No word for # day", other: "No word for # days" })
						: noReplyIn(step),
				needsYou: true,
				muted: false,
			};
		case "offer":
			if (step.respondBy) {
				const by = day(step.respondBy, true);
				return {
					title: t`Reply to the offer`,
					sub: step.overdue ? t`Overdue · was due ${by}` : t`By ${by}`,
					needsYou: true,
					muted: false,
				};
			}
			break;
		case "not-applied":
		case "referral":
			return {
				title: step.kind === "referral" ? referralTitle(step) : t`Not applied yet`,
				sub: t`Saved ${day(application.createdAt)}`,
				needsYou: false,
				muted: step.kind === "not-applied",
			};
		case "closing":
			return { title: closingTitle(step.days), sub: day(step.at, true), needsYou: owed, muted: false };
		case "closed": {
			const closedAt = application.activity
				.filter((entry) => entry.type === "stage" && entry.stage === "closed" && !entry.dateUnknown)
				.toSorted((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())[0]?.at;
			const closed = closedAt ? recorded(closedAt) : "";
			return {
				title: application.closedReason ? getClosedReasonLabel(application.closedReason) : t`Closed`,
				sub: sent && closed ? t`Applied ${sent} · closed ${closed}` : closed ? t`Closed ${closed}` : "",
				needsYou: false,
				muted: true,
			};
		}
	}
	const text = describeNextStep(step, application, locale, timeZone);
	return { title: text.title, sub: text.sub, needsYou: owed, muted: text.tone === "muted" };
}

/**
 * One line for a Split row: the step, then its account-local day ("Today" or "Dec 14") when it has one, and the time
 * for an interview. "Recruiter call · Today, 10:30 AM". A late follow-up or offer reply keeps its due day: "Send a
 * follow-up · Overdue · was due Dec 10".
 */
export function describeNextStepBrief(
	step: ShownStep,
	application: LineSource,
	locale: string,
	timeZone: string,
	now = new Date(),
) {
	const { title, sub } = describeNextStepLine(step, application, locale, timeZone, now);
	// A quiet role says how long it has been ("No reply in 12 days").
	if (step.kind === "no-reply") return `${title} · ${sub}`;
	// A late step says so, with the day it was due ("Overdue · was due Dec 3").
	const late =
		step.kind === "follow-up" ? step.overdue && step.at : step.kind === "offer" && step.overdue && step.respondBy;
	if (late) {
		const due = stepDate(late, locale, timeZone);
		return `${title} · ${t`Overdue · was due ${due}`}`;
	}
	const at =
		step.kind === "interview" || step.kind === "follow-up" || step.kind === "closing"
			? step.at
			: step.kind === "offer"
				? step.respondBy
				: null;
	if (!at) return title;
	// "Posting closes today" already names the day.
	if (step.kind === "closing" && step.days <= 0) return title;
	const day = dayKey(at, timeZone) === dayKey(now, timeZone) ? t`Today` : stepDate(at, locale, timeZone);
	return step.kind === "interview" ? `${title} · ${day}, ${stepTime(at, locale, timeZone)}` : `${title} · ${day}`;
}

export type SentLine = { text: string; sent: boolean };

/** The Sent column in words: "Resume, letter · 2 Nov", or "Not sent" before the job is applied to. */
export function describeSent(
	application: LineSource & Pick<ApplicationSummary, "resumeId" | "coverLetterId" | "resumeFileUrl" | "coverLetterUrl">,
	locale: string,
	timeZone: string,
): SentLine {
	if (!hasApplicationSubmission(application)) return { text: t`Not sent`, sent: false };
	const resume = Boolean(application.resumeId || application.resumeFileUrl);
	const letter = Boolean(application.coverLetterId || application.coverLetterUrl);
	const what = resume && letter ? t`Resume, letter` : resume ? t`Resume` : letter ? t`Letter` : t`No documents`;
	const sentAt = applicationSentAt(application);
	return { text: sentAt ? `${what} · ${stepDate(sentAt, locale, recordedZone(sentAt, timeZone))}` : what, sent: true };
}
