import type { stageRecord } from "./records";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { ApplicationClosedReason, ApplicationStatus } from "@reactive-resume/schema/applications/data";
import type { ApplicationLane } from "@reactive-resume/schema/applications/lanes";
import type z from "zod";
import { and, eq, isNull } from "drizzle-orm";
import * as schema from "@reactive-resume/db/schema";
import { MAX_APPLICATION_LANES } from "@reactive-resume/schema/applications/lanes";
import { generateId } from "@reactive-resume/utils/string";
import { ensureApplicationPipeline, nextPipelineRevision } from "../applications/lanes";

type Stage = z.infer<typeof stageRecord>;
type Mode = "append" | "replace";

const labelKey = (label: string | null) => label?.toLocaleLowerCase();

/**
 * The account's stages after the import, in order, and which one each imported stage became. Adding keeps every stage
 * as it is and puts the missing ones after the last of their category; replacing keeps only the built-in ones, with
 * the export's names, colors and order.
 */
export function planStages(current: readonly ApplicationLane[], stages: readonly Stage[], mode: Mode) {
	const replace = mode === "replace";
	const lanes = current
		.filter((lane) => !replace || lane.systemKey)
		.toSorted((a, b) => a.position - b.position || a.id.localeCompare(b.id));
	const own = [...lanes];
	const ids = new Map<string, string>();
	const created: string[] = [];
	const rank = new Map<string, number>();
	// Both count stages in use, as the choices before an import do; removed ones only name old history.
	let added = 0;
	let exists = 0;
	let limited = 0;

	const ordered = stages.toSorted((a, b) => a.position - b.position);
	// The ones in use first, so a removed stage never takes the place of one that applications need.
	for (const stage of [...ordered.filter((item) => !item.retiredAt), ...ordered.filter((item) => item.retiredAt)]) {
		if (ids.has(stage.id)) continue;
		if (stage.systemKey) {
			const index = lanes.findIndex((lane) => lane.systemKey === stage.systemKey);
			const lane = lanes[index];
			if (!lane) continue;
			ids.set(stage.id, lane.id);
			if (replace && !rank.has(lane.id)) {
				lanes[index] = { ...lane, label: stage.label, color: stage.color };
				rank.set(lane.id, ordered.indexOf(stage));
			}
			continue;
		}
		if (!replace) {
			const same = own.filter(
				(lane) => lane.category === stage.category && labelKey(lane.label) === labelKey(stage.label),
			);
			// An application can't be in a removed stage, so only a removed one may become one.
			const match =
				same.find((lane) => !lane.retiredAt === !stage.retiredAt) ?? (stage.retiredAt ? same[0] : undefined);
			if (match) {
				ids.set(stage.id, match.id);
				if (!stage.retiredAt) exists++;
				continue;
			}
		}
		// The limit is on stages in use. Removed ones come in while there's room for both.
		const taken = stage.retiredAt ? lanes.length : lanes.filter((lane) => !lane.retiredAt).length;
		if (taken >= MAX_APPLICATION_LANES) {
			limited++;
			continue;
		}
		const id = generateId();
		const after = lanes.findLastIndex((lane) => lane.category === stage.category && !lane.retiredAt);
		lanes.splice(after + 1, 0, { ...stage, id });
		ids.set(stage.id, id);
		created.push(id);
		if (!stage.retiredAt) added++;
		rank.set(id, ordered.indexOf(stage));
	}
	if (replace) lanes.sort((a, b) => (rank.get(a.id) ?? stages.length) - (rank.get(b.id) ?? stages.length));
	return { lanes: lanes.map((lane, position) => ({ ...lane, position })), ids, created, added, exists, limited };
}

/** Adds the export's stages, or replaces the account's with them. Call with the owner lock held. */
export async function importStages(tx: DbOrTx, userId: string, stages: readonly Stage[], mode: Mode) {
	const { lanes: current } = await ensureApplicationPipeline(tx, userId);
	const plan = planStages(current, stages, mode);
	if (mode === "append" && plan.created.length === 0) return plan;
	if (mode === "replace")
		await tx
			.delete(schema.applicationLane)
			.where(and(eq(schema.applicationLane.userId, userId), isNull(schema.applicationLane.systemKey)));
	const created = plan.lanes.filter((lane) => plan.created.includes(lane.id));
	if (created.length > 0) await tx.insert(schema.applicationLane).values(created.map((lane) => ({ ...lane, userId })));
	for (const { id, label, color, position } of plan.lanes) {
		const before = current.find((lane) => lane.id === id);
		if (!before || (before.label === label && before.color === color && before.position === position)) continue;
		await tx
			.update(schema.applicationLane)
			.set({ label, color, position })
			.where(and(eq(schema.applicationLane.id, id), eq(schema.applicationLane.userId, userId)));
	}
	await nextPipelineRevision(tx, userId);
	return plan;
}

/**
 * The stage an application comes back in: its own, or its status's built-in one when that stage didn't come in, was
 * removed, or counts as another status or outcome. The database refuses an application anywhere else.
 */
export function stageFor(
	lanes: readonly ApplicationLane[],
	laneId: string | undefined,
	{ status, closedReason }: { status: ApplicationStatus; closedReason: ApplicationClosedReason | null },
) {
	const lane = lanes.find((item) => item.id === laneId);
	const fits =
		lane?.category === status && !lane.retiredAt && (!lane.closedReason || lane.closedReason === closedReason);
	return fits ? lane.id : lanes.find((item) => item.systemKey === status)?.id;
}
