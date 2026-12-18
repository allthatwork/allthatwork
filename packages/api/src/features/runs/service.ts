import type { ProcedureRegistry } from "./procedures";
import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { ACTIVE_RUN_STATUSES } from "@reactive-resume/schema/runs";
import { isUniqueViolation } from "../../db-errors";
import { activeApplications } from "../applications/access";
import { lockUser } from "../documents/ownership";
import { currentOutputs, nextWork, toJson } from "./procedure";
import { procedures } from "./procedures";

const busy = () =>
	new ORPCError("CONFLICT", {
		message: "This application already has a run in progress. Wait for it to finish, or cancel it first.",
		data: { reason: "run-active" },
	});

/** The run, locked, when it belongs to the account; NOT_FOUND otherwise. */
async function ownedRun(tx: DbOrTx, userId: string, runId: string) {
	const [run] = await tx
		.select()
		.from(tables.careerRun)
		.where(and(eq(tables.careerRun.id, runId), eq(tables.careerRun.userId, userId)))
		.for("update");
	if (!run) throw new ORPCError("NOT_FOUND");
	return run;
}

/** A run's steps in the procedure's order. */
export const stepsOf = (client: DbOrTx, runId: string) =>
	client
		.select()
		.from(tables.careerRunStep)
		.where(eq(tables.careerRunStep.runId, runId))
		.orderBy(asc(tables.careerRunStep.position));

function procedureNamed(registry: ProcedureRegistry, name: string) {
	const procedure = registry[name];
	if (!procedure) throw new ORPCError("BAD_REQUEST", { message: `There is no procedure called ${name}.` });
	return procedure;
}

/** Writes through the run's own transaction; a unique violation means another run took the application first. */
async function holdingApplication<T>(work: () => Promise<T>) {
	try {
		return await work();
	} catch (error) {
		if (isUniqueViolation(error)) throw busy();
		throw error;
	}
}

export const runsService = {
	/** Queues a run of the procedure, with all its steps pending. One active run per application. */
	startRun: (
		input: { userId: string; procedure: string; applicationId?: string | null },
		registry: ProcedureRegistry = procedures,
	) => {
		const applicationId = input.applicationId ?? null;
		return holdingApplication(() =>
			db.transaction(async (tx) => {
				const procedure = procedureNamed(registry, input.procedure);
				await lockUser(tx, input.userId);
				if (applicationId) {
					const [application] = await tx
						.select({ id: tables.application.id })
						.from(tables.application)
						.where(and(eq(tables.application.id, applicationId), activeApplications(input.userId)));
					if (!application) throw new ORPCError("NOT_FOUND");
					const [active] = await tx
						.select({ id: tables.careerRun.id })
						.from(tables.careerRun)
						.where(
							and(
								eq(tables.careerRun.applicationId, applicationId),
								inArray(tables.careerRun.status, [...ACTIVE_RUN_STATUSES]),
							),
						)
						.limit(1);
					if (active) throw busy();
				}
				const [run] = await tx
					.insert(tables.careerRun)
					.values({ userId: input.userId, applicationId, procedure: procedure.name })
					.returning();
				if (!run) throw new Error("The run wasn't saved.");
				const steps = await tx
					.insert(tables.careerRunStep)
					.values(procedure.steps.map((step, position) => ({ runId: run.id, key: step.key, position })))
					.returning();
				return { ...run, steps: steps.sort((a, b) => a.position - b.position) };
			}),
		);
	},

	/**
	 * The run with its steps in order. A step's `output` is shown only while it counts (`currentOutputs`): a step that
	 * isn't done, or stands on an input that changed, shows none.
	 */
	getRun: async (userId: string, runId: string, registry: ProcedureRegistry = procedures) => {
		const [run] = await db
			.select()
			.from(tables.careerRun)
			.where(and(eq(tables.careerRun.id, runId), eq(tables.careerRun.userId, userId)));
		if (!run) throw new ORPCError("NOT_FOUND");
		const steps = await stepsOf(db, run.id);
		const current = currentOutputs(registry[run.procedure], steps);
		return {
			...run,
			steps: steps.map((step) => ({ ...step, output: current.has(step.key) ? current.get(step.key) : null })),
		};
	},

	/**
	 * Continues a paused run at the step it shows as paused. The input, when there is one, is given to that step. A
	 * provider-limit pause goes on by itself once its time has passed; resuming it early tries that step again now.
	 */
	resumeRun: (userId: string, runId: string, input?: unknown) =>
		db.transaction(async (tx) => {
			await lockUser(tx, userId);
			const run = await ownedRun(tx, userId, runId);
			if (run.status !== "paused" || !run.pauseReason)
				throw new ORPCError("CONFLICT", { message: "Only a paused run can be resumed." });
			// Only the step the run shows as paused goes on; a sibling still waiting on its own pause pauses the run again.
			await tx
				.update(tables.careerRunStep)
				.set(input === undefined ? { pauseReason: null } : { pauseReason: null, input: toJson(input) })
				.where(and(eq(tables.careerRunStep.runId, run.id), eq(tables.careerRunStep.key, run.pauseReason.step)));
			await tx
				.update(tables.careerRun)
				.set({ status: "queued", pauseReason: null, runAfter: null })
				.where(eq(tables.careerRun.id, run.id));
		}),

	/** Continues a failed run at the step (or the group's steps) it failed at; finished steps stay as they are. */
	retryRun: (userId: string, runId: string, registry: ProcedureRegistry = procedures) =>
		holdingApplication(() =>
			db.transaction(async (tx) => {
				await lockUser(tx, userId);
				const run = await ownedRun(tx, userId, runId);
				if (run.status !== "failed") throw new ORPCError("CONFLICT", { message: "Only a failed run can be retried." });
				const procedure = procedureNamed(registry, run.procedure);
				const steps = await stepsOf(tx, run.id);
				// A paused sibling left behind in a group that went on doesn't hide the steps the run failed at.
				const paused = new Set(steps.filter((step) => step.pauseReason).map((step) => step.key));
				const next = nextWork(procedure, steps, paused);
				if (next.kind === "failed" && next.keys.length)
					await tx
						.update(tables.careerRunStep)
						.set({ status: "pending", attempts: 0, error: null })
						.where(and(eq(tables.careerRunStep.runId, run.id), inArray(tables.careerRunStep.key, next.keys)));
				await tx
					.update(tables.careerRun)
					.set({ status: "queued", error: null, runAfter: null })
					.where(eq(tables.careerRun.id, run.id));
			}),
		),

	/** Stops an active run. A worker still on one of its steps loses the run and saves nothing more. */
	cancelRun: (userId: string, runId: string) =>
		db.transaction(async (tx) => {
			await lockUser(tx, userId);
			const run = await ownedRun(tx, userId, runId);
			if (!(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status))
				throw new ORPCError("CONFLICT", { message: "This run has already finished." });
			await tx
				.update(tables.careerRunStep)
				.set({ status: "pending" })
				.where(and(eq(tables.careerRunStep.runId, run.id), eq(tables.careerRunStep.status, "running")));
			await tx
				.update(tables.careerRun)
				.set({ status: "canceled", lease: null, leaseUntil: null, runAfter: null, pauseReason: null })
				.where(eq(tables.careerRun.id, run.id));
		}),
};
