import type { QuietApplication } from "./quiet-today";
import type { NextStep } from "@reactive-resume/schema/applications/next-step";
import type { RoleAssessment } from "@reactive-resume/schema/role-search";
import { describe, expect, it } from "vite-plus/test";
import { getNextStep, needsAttention } from "@reactive-resume/schema/applications/next-step";
import { isQuietDay, matchingLaneCount, quietTasks, rankRolesByLanes } from "./quiet-today";

// Friday 11 December 2026, 09:00 UTC.
const NOW = new Date("2026-12-11T09:00:00Z");

const saved = (id: string, extra: Partial<QuietApplication> = {}): QuietApplication => ({
	id,
	status: "saved",
	closesAt: null,
	updatedAt: new Date("2026-12-10T12:00:00Z"),
	targetingBuildStatus: "built",
	activity: [],
	...extra,
});

/** Needs you's closing steps for these applications, as the page builds them (account clock in `timeZone`). */
function closingAttention(applications: QuietApplication[], timeZone = "UTC") {
	return applications.flatMap((application) => {
		const step = getNextStep(
			{ ...application, followUpAt: null, followUpNote: null, appliedAt: NOW, closedReason: null } as never,
			NOW,
			timeZone,
		);
		return step.kind === "closing" && needsAttention(step, NOW) ? [{ application, step }] : [];
	});
}

const closingStep = (days: number): NextStep => ({ kind: "closing", at: NOW, days });

describe("isQuietDay", () => {
	const quiet = { resultsLead: false, interviewsToday: 0, hasFeaturedInterview: false, attention: [] };

	it("is quiet with nothing owed, or only postings closing", () => {
		expect(isQuietDay(quiet)).toBe(true);
		expect(isQuietDay({ ...quiet, attention: [{ step: closingStep(1) }, { step: closingStep(0) }] })).toBe(true);
	});

	it("keeps the regular flow for unread results, an interview today or this week, and any other step owed", () => {
		expect(isQuietDay({ ...quiet, resultsLead: true })).toBe(false);
		expect(isQuietDay({ ...quiet, interviewsToday: 1 })).toBe(false);
		expect(isQuietDay({ ...quiet, hasFeaturedInterview: true })).toBe(false);
		const followUp: NextStep = { kind: "follow-up", at: NOW, note: "", overdue: true };
		expect(isQuietDay({ ...quiet, attention: [{ step: closingStep(1) }, { step: followUp }] })).toBe(false);
		const offer: NextStep = { kind: "offer", days: 2, respondBy: null, overdue: false, terms: false };
		expect(isQuietDay({ ...quiet, attention: [{ step: offer }] })).toBe(false);
		expect(isQuietDay({ ...quiet, attention: [{ step: { kind: "no-reply", days: 12 } as NextStep }] })).toBe(false);
	});
});

describe("quietTasks", () => {
	it("puts a built role closing tomorrow under Closing soon only, and another built role under Ready to apply", () => {
		const willow = saved("willow", { closesAt: new Date("2026-12-12T17:00:00Z") });
		const vale = saved("vale");
		const { closing, ready } = quietTasks([willow, vale], closingAttention([willow, vale]), NOW);
		expect(closing.map(({ application, step }) => [application.id, step.days])).toEqual([["willow", 1]]);
		expect(ready.map(({ id }) => id)).toEqual(["vale"]);
	});

	it("lists each closing application once, in Needs you's order", () => {
		const a = saved("a", { closesAt: new Date("2026-12-13T17:00:00Z") });
		const b = saved("b", { closesAt: new Date("2026-12-11T20:00:00Z") });
		const attention = closingAttention([b, a]);
		const { closing } = quietTasks([a, b], [...attention, ...attention], NOW);
		expect(closing.map(({ application }) => application.id)).toEqual(["b", "a"]);
	});

	it("leaves out later stages, failed or unfinished builds, sent records and expired postings", () => {
		const applications = [
			saved("applied", { status: "applied" }),
			saved("interview", { status: "interview" }),
			saved("closed", { status: "closed" }),
			saved("failed", { targetingBuildStatus: "failed" }),
			saved("building", { targetingBuildStatus: "building" }),
			saved("not-queued", { targetingBuildStatus: null }),
			saved("sent-resume", { sentResumeVersionId: "v1" }),
			saved("sent-letter", { sentCoverLetterVersionId: "v2" }),
			saved("moved-back", { activity: [{ type: "stage", stage: "applied" }] }),
			saved("expired", { closesAt: new Date("2026-12-11T08:59:59Z") }),
			saved("open", { activity: [{ type: "stage", stage: "saved" }, { type: "note" }] }),
			saved("lane-only-move", { activity: [{ type: "stage", stage: "applied", canonicalTransition: false }] }),
		];
		expect(quietTasks(applications, [], NOW).ready.map(({ id }) => id)).toEqual(["lane-only-move", "open"]);
	});

	it("keeps a posting that closes at this very moment, and drops it a second later", () => {
		const atNow = saved("now", { closesAt: NOW });
		expect(quietTasks([atNow], [], NOW).ready).toHaveLength(1);
		expect(quietTasks([atNow], [], new Date(NOW.getTime() + 1000)).ready).toHaveLength(0);
	});

	it("orders Ready to apply by the latest update, then by ID", () => {
		const applications = [
			saved("b", { updatedAt: "2026-12-09T10:00:00Z" }),
			saved("c", { updatedAt: "2026-12-10T10:00:00Z" }),
			saved("a", { updatedAt: "2026-12-09T10:00:00Z" }),
		];
		expect(quietTasks(applications, [], NOW).ready.map(({ id }) => id)).toEqual(["c", "a", "b"]);
	});

	it("reads closing soon on the account's calendar: closing in UTC is ready to apply in Tokyo", () => {
		// 16:00 UTC on the 14th: three days ahead in UTC, but 01:00 on the 15th in Tokyo, four days ahead.
		const harbor = saved("harbor", { closesAt: new Date("2026-12-14T16:00:00Z") });
		const utc = quietTasks([harbor], closingAttention([harbor], "UTC"), NOW);
		expect(utc.closing.map(({ application }) => application.id)).toEqual(["harbor"]);
		expect(utc.ready).toEqual([]);
		const tokyo = quietTasks([harbor], closingAttention([harbor], "Asia/Tokyo"), NOW);
		expect(tokyo.closing).toEqual([]);
		expect(tokyo.ready.map(({ id }) => id)).toEqual(["harbor"]);
	});
});

describe("New roles by profile lanes", () => {
	const role = (id: string, firstSeenAt: string, matches: string[]) => ({ id, firstSeenAt, matches });

	it("counts distinct lanes a role's matches name, trimmed and in any case", () => {
		expect(matchingLaneCount([" Platform engineering ", "platform ENGINEERING"], ["platform engineering"])).toBe(1);
		expect(matchingLaneCount(["Platform", "AI agents"], ["Platform engineering", " ai agents "])).toBe(1);
		expect(matchingLaneCount(["Platform engineering"], [])).toBe(0);
		expect(matchingLaneCount(["  "], ["  "])).toBe(0);
	});

	it("puts roles matching more lanes first, then newest first, then by ID", () => {
		const rows = [
			role("newest", "2026-12-11T08:00:00Z", ["remote"]),
			role("one-b", "2026-12-09T08:00:00Z", ["platform engineering"]),
			role("one-a", "2026-12-09T08:00:00Z", ["AI Agents"]),
			role("two", "2026-12-01T08:00:00Z", ["Platform engineering", "AI agents"]),
		];
		const lanes = ["Platform engineering", "AI agents"];
		expect(rankRolesByLanes(rows, lanes).map(({ id }) => id)).toEqual(["two", "one-a", "one-b", "newest"]);
	});

	it("puts scored roles first, the highest score first, and keeps the lane order for the rest", () => {
		const scored = (id: string, score: number) => ({
			...role(id, "2026-12-01T08:00:00Z", []),
			assessment: { status: "scored", score } as RoleAssessment,
			notStated: [],
		});
		const rows = [
			role("lane", "2026-12-02T08:00:00Z", ["Platform engineering"]),
			role("newest", "2026-12-11T08:00:00Z", []),
			scored("low", 62),
			scored("high", 94),
		];
		expect(rankRolesByLanes(rows, ["Platform engineering"]).map(({ id }) => id)).toEqual([
			"high",
			"low",
			"lane",
			"newest",
		]);
	});

	it("keeps the usual order without lanes or without matches, and never reads the job title", () => {
		const rows = [
			role("b", "2026-12-09T08:00:00Z", []),
			role("a", "2026-12-09T08:00:00Z", []),
			role("new", "2026-12-11T08:00:00Z", ["remote"]),
		];
		expect(rankRolesByLanes(rows, []).map(({ id }) => id)).toEqual(["new", "a", "b"]);
		const titled = rows.map((row) => ({ ...row, role: "Platform engineering" }));
		expect(rankRolesByLanes(titled, ["Platform engineering"]).map(({ id }) => id)).toEqual(["new", "a", "b"]);
	});
});
