import type { ApplicationStatus } from "@reactive-resume/schema/applications/data";
import { describe, expect, it } from "vite-plus/test";
import { computeOutcomes } from "./insights";
import { computeLaneInsights } from "./lane-insights";

const at = (day: number) => new Date(Date.UTC(2026, 8, day, 12));
const stage = (stage: ApplicationStatus, day: number) => ({
	id: `${stage}${day}`,
	type: "stage" as const,
	stage,
	at: at(day),
});

type Fixture = {
	primary?: string | null;
	secondary?: string | null;
	laneId?: string;
	status?: ApplicationStatus;
	history?: ApplicationStatus[];
};

const application = ({ primary = null, secondary = null, laneId, status, history = ["saved"] }: Fixture) => ({
	targetingPrimaryLane: primary,
	targetingSecondaryLane: secondary,
	laneId: laneId ?? null,
	status: status ?? history.at(-1) ?? "saved",
	closedReason: status === "closed" ? ("not-selected" as const) : null,
	resumeId: null,
	appliedAt: at(1),
	activity: history.map((s, index) => stage(s, index + 1)),
});

describe("computeLaneInsights", () => {
	it("counts each application once, with secondary-only and blank primaries under No lane", () => {
		const applications = [
			application({ primary: "Platform" }),
			application({ primary: "  platform " }),
			application({ primary: null, secondary: "AI agents" }),
			application({ primary: "   ", secondary: "Platform" }),
			application({ primary: "AI agents" }),
		];
		const rows = computeLaneInsights(applications, [], "en-US");
		expect(rows.reduce((sum, row) => sum + row.total, 0)).toBe(applications.length);
		expect(rows.map((row) => [row.name, row.total])).toEqual([
			["Platform", 2],
			["AI agents", 1],
			[null, 2],
		]);
	});

	it("counts a closed role that reached interview in Total, Sent and Reached interview, as the funnel does", () => {
		const applications = [
			application({ primary: "Platform", status: "closed", history: ["saved", "applied", "interview", "closed"] }),
			application({ primary: "Platform", history: ["saved", "applied"] }),
			application({ primary: "Platform", history: ["saved"] }),
		];
		const [row] = computeLaneInsights(applications, [], "en-US");
		const funnel = computeOutcomes(applications, () => false);
		expect(row).toEqual({ name: "Platform", total: 3, sent: 2, interviewed: 1 });
		expect(row?.sent).toBe(funnel.sent);
		expect(row?.interviewed).toBe(funnel.funnel.find((step) => step.status === "interview")?.reached);
	});

	it("uses the profile's spelling, else a stable stored one", () => {
		const applications = [application({ primary: "ai AGENTS" }), application({ primary: "platform" })];
		expect(computeLaneInsights(applications, ["AI agents"], "en-US").map((row) => row.name)).toEqual([
			"AI agents",
			"platform",
		]);
		const spellings = [application({ primary: "platform" }), application({ primary: "Platform" })];
		const forward = computeLaneInsights(spellings, [], "en-US");
		expect(forward).toEqual(computeLaneInsights(spellings.toReversed(), [], "en-US"));
		expect(forward[0]?.name).toBe("Platform");
	});

	it("never groups by board lane", () => {
		const rows = computeLaneInsights(
			[application({ primary: "Platform", laneId: "a" }), application({ primary: "Platform", laneId: "b" })],
			[],
			"en-US",
		);
		expect(rows).toEqual([{ name: "Platform", total: 2, sent: 0, interviewed: 0 }]);
	});

	it("sorts by total, then name, with No lane last whatever its size", () => {
		const applications = [
			application({}),
			application({}),
			application({}),
			application({ primary: "Zeta" }),
			application({ primary: "Alpha" }),
			application({ primary: "Beta" }),
			application({ primary: "Beta" }),
		];
		const order = (list: typeof applications) => computeLaneInsights(list, [], "en-US").map((row) => row.name);
		expect(order(applications)).toEqual(["Beta", "Alpha", "Zeta", null]);
		expect(order(applications.toReversed())).toEqual(["Beta", "Alpha", "Zeta", null]);
	});

	it("orders names the locale calls equal the same way every time", () => {
		const applications = [application({ primary: "Plat\u00ADform" }), application({ primary: "Platform" })];
		const order = (list: typeof applications) => computeLaneInsights(list, [], "en-US").map((row) => row.name);
		expect(order(applications)).toEqual(order(applications.toReversed()));
	});

	it("shows a row for applications that are all unassigned, and nothing for none", () => {
		expect(computeLaneInsights([application({}), application({})], [], "en-US")).toEqual([
			{ name: null, total: 2, sent: 0, interviewed: 0 },
		]);
		expect(computeLaneInsights([], ["Platform"], "en-US")).toEqual([]);
	});
});
