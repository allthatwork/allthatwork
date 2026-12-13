import type { OutcomeSource } from "@reactive-resume/schema/applications/outcomes";
import { computeOutcomes } from "./insights";
import { laneKey } from "./lane-marks";

type LaneSource = OutcomeSource & { targetingPrimaryLane: string | null };

/** One lane's row on Insights; `name` is null for applications without a primary lane. */
export type LaneInsight = { name: string | null; total: number; sent: number; interviewed: number };

/**
 * Applications grouped by primary lane (trimmed, case-insensitive), each counted once, closed ones included. Sent and
 * Reached interview are the Insights funnel's own counts for the group. The name is the profile's spelling when it
 * has the lane, else the first stored spelling in code-point order. Most applications first, then by name, No lane
 * last. The board lane and the secondary lane never group.
 */
export function computeLaneInsights(
	applications: readonly LaneSource[],
	preferredLanes: readonly string[],
	locale: string,
): LaneInsight[] {
	const preferred = new Map<string, string>();
	for (const lane of preferredLanes) {
		const name = lane.trim();
		if (name && !preferred.has(laneKey(name))) preferred.set(laneKey(name), name);
	}

	// "" is No lane: a lane key is never empty.
	const groups = new Map<string, { names: string[]; applications: LaneSource[] }>();
	for (const application of applications) {
		const name = application.targetingPrimaryLane?.trim() ?? "";
		const key = laneKey(name);
		const group = groups.get(key) ?? { names: [], applications: [] };
		group.names.push(name);
		group.applications.push(application);
		groups.set(key, group);
	}

	return [...groups]
		.map(([key, group]) => {
			const outcomes = computeOutcomes(group.applications, () => false);
			return {
				name: key ? (preferred.get(key) ?? group.names.reduce((a, b) => (b < a ? b : a))) : null,
				total: group.applications.length,
				sent: outcomes.sent,
				interviewed: outcomes.funnel.find((row) => row.status === "interview")?.reached ?? 0,
			};
		})
		.toSorted(
			(a, b) =>
				Number(a.name === null) - Number(b.name === null) ||
				b.total - a.total ||
				(a.name ?? "").localeCompare(b.name ?? "", locale) ||
				// Names the locale calls equal (a pasted soft hyphen) still get one order.
				Number((a.name ?? "") > (b.name ?? "")) - Number((a.name ?? "") < (b.name ?? "")),
		);
}
