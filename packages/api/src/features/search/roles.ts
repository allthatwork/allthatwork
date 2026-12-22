import type { StepContext } from "../runs/procedure";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { SEARCH_POSTINGS } from "./limits";

/** What a search is started with, saved on its run. */
export const roleSearchInput = z.object({
	providerId: z.string().min(1).describe("The AI connection to use, from aiProviders.list."),
	recipientVersion: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.describe("The connection's configuration as the user approved it, from aiProviders.list."),
	postings: z
		.number()
		.int()
		.min(1)
		.max(SEARCH_POSTINGS.max)
		.default(SEARCH_POSTINGS.default)
		.describe("The most roles to read, newest first."),
});
export type RoleSearchInput = z.infer<typeof roleSearchInput>;

/** The outputs handed from step to step. */
export type SetupOutput = { roles: string[] };
export type ReadOutput = { roles: { id: string; openChecked: boolean }[]; closed: number };
export type TermsOutput = { read: number; failed: number; left: number };

export const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The picked roles still up for the search, in the order picked: those the user dismissed or tracked since are out. */
export async function pickedRoles(userId: string, ids: string[]) {
	const o = tables.careerOpportunity;
	const rows = await db
		.select()
		.from(o)
		.where(and(eq(o.userId, userId), inArray(o.id, ids), isNull(o.dismissedAt), isNull(o.trackedApplicationId)));
	const byId = new Map(rows.map((row) => [row.id, row]));
	return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Saves to roles while the worker still holds the run, so a canceled search writes nothing more. */
export async function saveRoles(
	{ run, lockRun }: StepContext,
	ids: string[],
	values: PgUpdateSetSource<typeof tables.careerOpportunity>,
) {
	if (!lockRun) throw new Error("Saving a role requires a claimed run.");
	await db.transaction(async (tx) => {
		const check = await lockRun(tx, run.userId);
		await tx
			.update(tables.careerOpportunity)
			.set(values)
			.where(and(inArray(tables.careerOpportunity.id, ids), eq(tables.careerOpportunity.userId, run.userId)));
		await check();
	});
}
