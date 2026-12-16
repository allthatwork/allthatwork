import type { OutcomeSource } from "@reactive-resume/schema/applications/outcomes";
import { applicationSentAt, furthestStage } from "@reactive-resume/schema/applications/outcomes";
export { computeOutcomes, countSources } from "@reactive-resume/schema/applications/outcomes";
import type { ApplicationStatus } from "@reactive-resume/schema/applications/data";
import { STAGES } from "@reactive-resume/schema/applications/data";
import { dayNumber, recordedZone } from "@reactive-resume/schema/applications/recorded-day";
import { PIPELINE } from "./stages";
import { formatInZone } from "@/features/career/shared";

export type StageCount = { status: ApplicationStatus; count: number };

// The forward pipeline (closed is a terminal outcome, handled separately).
const FORWARD: ApplicationStatus[] = ["saved", "applied", "screening", "interview", "offer"];

export type Insights = {
	total: number;
	tiles: { label: string; value: string; sub: string }[];
	funnel: {
		status: ApplicationStatus;
		label: string;
		color: string;
		count: number;
		reached: number;
		pct: number;
		conv: string;
	}[];
	closed: number;
};

// Pure function of the raw per-stage counts, so it's trivially testable and shared by every
// chart in the Insights view. "reached[i]" assumes the pipeline is monotonic for currently
// active applications (an app at Interview has passed through Screening).
export function computeInsights(byStage: StageCount[], locale: string): Insights {
	const format = new Intl.NumberFormat(locale);
	const counts = new Map<ApplicationStatus, number>(byStage.map((row) => [row.status, row.count]));
	const at = (status: ApplicationStatus) => counts.get(status) ?? 0;
	const closed = at("closed");
	const total = byStage.reduce((sum, row) => sum + row.count, 0) - closed;

	// reached[i] = active apps that got at least as far as FORWARD[i].
	const reached = FORWARD.map((_, i) => FORWARD.slice(i).reduce((sum, s) => sum + at(s), 0));
	const appliedOn = reached[1] ?? 0; // everything that made it past "saved"

	const funnel = FORWARD.map((status, i) => {
		const stage = STAGES.find((s) => s.value === status);
		const reachedCount = reached[i] ?? 0;
		const prev = i === 0 ? reachedCount : (reached[i - 1] ?? reachedCount);
		return {
			status,
			label: stage?.label ?? status,
			color: stage?.color ?? "var(--stage-saved)",
			count: at(status),
			reached: reachedCount,
			pct: total > 0 ? Math.round((reachedCount / total) * 100) : 0,
			conv: prev > 0 ? `${format.format(Math.round((reachedCount / prev) * 100))}%` : "—",
		};
	});

	const interviews = at("interview") + at("offer");
	const offers = at("offer");
	const responseRate = appliedOn > 0 ? Math.round(((reached[2] ?? 0) / appliedOn) * 100) : 0;

	const tiles = [
		{ label: "Total applications", value: format.format(total), sub: "in this view" },
		{ label: "Applied", value: format.format(appliedOn), sub: "past saved" },
		{ label: "Response rate", value: `${format.format(responseRate)}%`, sub: "reached screening" },
		{ label: "Interviews", value: format.format(interviews), sub: "interview or beyond" },
		{ label: "Offers", value: format.format(offers), sub: closed > 0 ? `${format.format(closed)} closed` : "so far" },
	];

	return { total, tiles, funnel, closed };
}

export type TimelineBucket = { label: string; count: number };

// Bucket application dates into the last `weeks` calendar weeks (Monday first, as the calendar draws them) so the
// Insights view can show application velocity over time — a dimension the funnel/tiles don't capture. Weeks and the
// day each application was sent are the account's, as the dates elsewhere read.
export function computeTimeline(
	applications: readonly OutcomeSource[],
	locale: string,
	timeZone: string,
	weeks = 8,
	now = new Date(),
): TimelineBucket[] {
	const today = dayNumber(now, timeZone);
	// Day 0, 1 January 1970, was a Thursday: this counts Monday as 0.
	const monday = today - ((today + 3) % 7);
	const first = monday - (weeks - 1) * 7;

	const buckets = Array.from({ length: weeks }, (_, i) => ({
		// The week's Monday as a calendar date: its UTC midnight, read in UTC.
		label: formatInZone(new Date(Date.UTC(1970, 0, 1 + first + i * 7)), locale, "UTC", {
			day: "numeric",
			month: "short",
		}).replace(/(^|\s)Sept(?=\s|$)/u, "$1Sep"),
		count: 0,
	}));

	for (const application of applications) {
		if (furthestStage(application) < PIPELINE.indexOf("applied")) continue;
		const sent = applicationSentAt(application);
		if (!sent) continue;
		const day = dayNumber(sent, recordedZone(sent, timeZone));
		if (day < first) continue;
		const bucket = buckets[Math.min(weeks - 1, Math.floor((day - first) / 7))];
		if (bucket) bucket.count++;
	}

	return buckets;
}
