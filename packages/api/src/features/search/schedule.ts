import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { ACTIVE_RUN_STATUSES } from "@reactive-resume/schema/runs";
import { CAREER_URL } from "../career/notices";
import { careerService } from "../career/service";
import { lockUser } from "../documents/ownership";
import { startRunIn } from "../runs/service";
import { approvedConnection, usableConnection } from "./connection";
import { CONNECTION_CHANGED, NO_TARGET_ROLES } from "./errors";
import { SEARCH_POSTINGS } from "./limits";
import { isRoleSearchAvailable, ROLE_SEARCH, SEARCH_UNAVAILABLE } from "./procedure";
import { roleSearchRunInput } from "./roles";

type Schedule = typeof tables.careerSchedule.$inferSelect;
type Job = typeof tables.careerJob.$inferSelect;

/** What an AI search schedule needs before it can be on, beside its connection. */
export async function assertCanSchedule(userId: string, intervalDays: number | null) {
	if (!isRoleSearchAvailable()) throw new ORPCError("PRECONDITION_FAILED", { message: SEARCH_UNAVAILABLE });
	if (!intervalDays) throw new ORPCError("BAD_REQUEST", { message: "Choose how often to search." });
	if (!(await careerService.profile(userId)).targetRoles.length)
		throw new ORPCError("PRECONDITION_FAILED", { message: NO_TARGET_ROLES });
}

/** The version of the connection a schedule is approved for as it's turned on. The caller holds the user lock. */
export async function connectionToApprove(tx: DbOrTx, userId: string, providerId: string | null) {
	const provider = providerId ? await usableConnection(userId, providerId, tx) : null;
	if (!provider) throw new ORPCError("BAD_REQUEST", { message: "Choose a tested AI connection for the AI search." });
	return provider.recipientVersion;
}

/** One schedule covers every target role. The caller holds the user lock, so two saves can't both be the first. */
export async function assertOnlySearchSchedule(tx: DbOrTx, userId: string, id: string | undefined) {
	const s = tables.careerSchedule;
	const [other] = await tx
		.select({ id: s.id })
		.from(s)
		.where(and(eq(s.userId, userId), eq(s.kind, ROLE_SEARCH), id ? ne(s.id, id) : undefined));
	if (other) throw new ORPCError("CONFLICT", { message: "You already have an AI search schedule. Edit that one." });
}

/** Turns the schedule off with its waiting jobs, until the user approves a connection again. */
async function turnOff(tx: DbOrTx, scheduleId: string) {
	await tx
		.update(tables.careerSchedule)
		.set({ enabled: false, aiProviderVersion: null })
		.where(eq(tables.careerSchedule.id, scheduleId));
	await tx
		.update(tables.careerJob)
		.set({ status: "canceled", lease: null, leaseUntil: null })
		.where(and(eq(tables.careerJob.scheduleId, scheduleId), inArray(tables.careerJob.status, ["queued", "running"])));
}

/** One notice per job. A search retried by hand that fails again brings it back unread. */
async function noteFailure(tx: DbOrTx, { id, userId, scheduleId }: Pick<Job, "id" | "userId" | "scheduleId">) {
	const n = tables.careerNotification;
	await tx
		.insert(n)
		.values({
			userId,
			key: `failed:${id}`,
			notice: { type: "schedule-failed", reason: "failed" },
			url: `${CAREER_URL}?schedule=${encodeURIComponent(scheduleId)}`,
		})
		.onConflictDoUpdate({ target: [n.userId, n.key], set: { readAt: null, createdAt: new Date() } });
}

/** The job with its schedule as both are now. The caller holds the user lock, which every change to a schedule takes. */
async function scheduledBy(
	tx: DbOrTx,
	userId: string,
	jobId: string,
): Promise<{ job: Job; schedule: Schedule } | null> {
	const [found] = await tx
		.select({ job: tables.careerJob, schedule: tables.careerSchedule })
		.from(tables.careerJob)
		.innerJoin(tables.careerSchedule, eq(tables.careerSchedule.id, tables.careerJob.scheduleId))
		.where(and(eq(tables.careerJob.id, jobId), eq(tables.careerJob.userId, userId)))
		.for("update", { of: tables.careerJob });
	return found ?? null;
}

/**
 * Starts the search a claimed job is for, in the transaction that completes the job, so one due time starts one search
 * at most. Beside a search still going it starts nothing. Without the connection as it was approved it turns the
 * schedule off and says so.
 */
export async function startScheduledSearch({ id, userId, lease }: Job) {
	// Saving checked this; a run started where no worker is would wait for good.
	if (!isRoleSearchAvailable()) throw new Error(SEARCH_UNAVAILABLE);
	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		const found = await scheduledBy(tx, userId, id);
		if (!found) return;
		const { job, schedule } = found;
		if (job.status !== "running" || job.lease !== lease || !job.leaseUntil || job.leaseUntil < new Date()) return;

		const { aiProviderId: providerId, aiProviderVersion: recipientVersion } = schedule;
		const approved = providerId && recipientVersion ? { providerId, recipientVersion } : null;
		if (!approved || !(await approvedConnection(userId, approved, tx))) {
			await turnOff(tx, schedule.id);
			return noteFailure(tx, job);
		}
		const r = tables.careerRun;
		const [active] = await tx
			.select({ id: r.id })
			.from(r)
			.where(and(eq(r.userId, userId), eq(r.procedure, ROLE_SEARCH), inArray(r.status, [...ACTIVE_RUN_STATUSES])))
			.limit(1);
		if (!active)
			await startRunIn(tx, {
				userId,
				procedure: ROLE_SEARCH,
				input: roleSearchRunInput.parse({
					...approved,
					postings: schedule.postingsPerRun ?? SEARCH_POSTINGS.default,
					jobId: id,
				}),
			});
		await tx
			.update(tables.careerJob)
			.set({ status: "completed", lease: null, leaseUntil: null, error: null })
			.where(eq(tables.careerJob.id, id));
	});
}

/**
 * Says that a search a schedule started failed, in the transaction that ends its run, which holds the user lock. When
 * its connection changed, the schedule is turned off too, unless another version has been approved on it since.
 */
export async function scheduledSearchFailed(
	tx: DbOrTx,
	run: Pick<typeof tables.careerRun.$inferSelect, "userId" | "input">,
	error: string | null,
) {
	const { data: input } = roleSearchRunInput.safeParse(run.input);
	const found = input?.jobId ? await scheduledBy(tx, run.userId, input.jobId) : null;
	if (!input || !found) return;
	if (error === CONNECTION_CHANGED && found.schedule.aiProviderVersion === input.recipientVersion)
		await turnOff(tx, found.schedule.id);
	await noteFailure(tx, found.job);
}
