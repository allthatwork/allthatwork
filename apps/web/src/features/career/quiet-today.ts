import type { NextStep } from "@reactive-resume/schema/applications/next-step";
import { byScore } from "./found-role";

type ClosingStep = Extract<NextStep, { kind: "closing" }>;

/** The fields of an application the quiet day reads; the applications list's summary rows have them all. */
export type QuietApplication = {
	id: string;
	status: string;
	closesAt?: Date | string | null | undefined;
	updatedAt: Date | string;
	targetingBuildStatus?: string | null | undefined;
	sentResumeVersionId?: string | null | undefined;
	sentCoverLetterVersionId?: string | null | undefined;
	activity: readonly { type: string; stage?: string; canonicalTransition?: boolean | undefined }[];
};

type Attention<A> = { application: A; step: NextStep };

type QuietDayInput = {
	/** Unread (or shown read) schedule results lead Today. */
	resultsLead: boolean;
	/** Interviews on the account's current day. */
	interviewsToday: number;
	/** Next up's interview within the week, whether or not interview reminders show it. */
	hasFeaturedInterview: boolean;
	/** Needs you's steps: the quiet day holds closing postings only. */
	attention: readonly { step: NextStep }[];
};

/**
 * A quiet day: no schedule results to read, no interview today or this week, and nothing owed but postings about to
 * close. Today then shows Closing soon, Ready to apply and matched roles instead of Needs you.
 */
export function isQuietDay({ resultsLead, interviewsToday, hasFeaturedInterview, attention }: QuietDayInput) {
	return (
		!resultsLead &&
		interviewsToday === 0 &&
		!hasFeaturedInterview &&
		attention.every(({ step }) => step.kind === "closing")
	);
}

/** Sent already: a sent resume or letter is on record, or the timeline shows it reached Applied or later. */
function wasSubmitted(application: QuietApplication) {
	if (application.sentResumeVersionId || application.sentCoverLetterVersionId) return true;
	return application.activity.some(
		(entry) =>
			entry.type === "stage" &&
			entry.canonicalTransition !== false &&
			entry.stage !== undefined &&
			entry.stage !== "saved" &&
			entry.stage !== "closed",
	);
}

const time = (value: Date | string) => new Date(value).getTime();

/**
 * The quiet day's two task groups. Closing soon: Needs you's closing steps in its urgency order, once per application.
 * Ready to apply: Saved applications whose resume package is built, not sent, with a posting still open and not
 * already closing soon; most recently updated first, ID breaking ties.
 */
export function quietTasks<A extends QuietApplication>(
	applications: readonly A[],
	attention: readonly Attention<A>[],
	now: Date,
) {
	const seen = new Set<string>();
	const closing: { application: A; step: ClosingStep }[] = [];
	for (const { application, step } of attention) {
		if (step.kind !== "closing" || seen.has(application.id)) continue;
		seen.add(application.id);
		closing.push({ application, step });
	}
	const ready = applications
		.filter(
			(application) =>
				application.status === "saved" &&
				application.targetingBuildStatus === "built" &&
				!seen.has(application.id) &&
				!wasSubmitted(application) &&
				!(application.closesAt && time(application.closesAt) < now.getTime()),
		)
		.toSorted((a, b) => time(b.updatedAt) - time(a.updatedAt) || a.id.localeCompare(b.id));
	return { closing, ready };
}

const laneKey = (value: string) => value.trim().toLocaleLowerCase();

/** How many of the saved profile lanes a role's preference matches name exactly (trimmed, any case). */
export function matchingLaneCount(matches: readonly string[], lanes: readonly string[]) {
	const wanted = new Set(lanes.map(laneKey).filter(Boolean));
	return new Set(matches.map(laneKey).filter((match) => wanted.has(match))).size;
}

type QuietRole = Parameters<typeof byScore>[0] & {
	id: string;
	firstSeenAt: Date | string;
	matches: readonly string[];
};

/**
 * New roles on a quiet day: scored roles come first, highest score first, as on any day. Then roles whose matches name
 * more of the saved profile lanes, then the usual order (newest first, ID breaking ties). Without lanes or matches that
 * is the usual order.
 */
export function rankRolesByLanes<R extends QuietRole>(rows: readonly R[], lanes: readonly string[]) {
	return rows.toSorted(
		(a, b) =>
			byScore(a, b) ||
			matchingLaneCount(b.matches, lanes) - matchingLaneCount(a.matches, lanes) ||
			time(b.firstSeenAt) - time(a.firstSeenAt) ||
			a.id.localeCompare(b.id),
	);
}
