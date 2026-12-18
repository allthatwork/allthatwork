import type { Procedure } from "./procedure";
import type { ProcedureRegistry } from "./procedures";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { TargetingBuildStatus } from "@reactive-resume/schema/applications/data";
import type { RunStatus } from "@reactive-resume/schema/runs";
import { and, eq } from "drizzle-orm";
import * as tables from "@reactive-resume/db/schema";
import { procedures } from "./procedures";

/**
 * The procedure queuing a job for a build starts. None on this server yet: a procedure being in `procedures` by name
 * doesn't make it the resume build, so a half-built one can never be started by queuing a job.
 */
let marked: { procedure: Procedure; registry: ProcedureRegistry } | null = null;

/**
 * Marks the resume build (null clears the mark). Only the code that finishes the build calls it, and tests. The
 * procedure must be in the registry the worker runs (`procedures` on the server), so a marked build always runs.
 */
export function markResumeBuild(procedure: Procedure | null, registry: ProcedureRegistry = procedures) {
	if (procedure && registry[procedure.name] !== procedure)
		throw new Error(`The resume build ${procedure.name} isn't among the procedures the worker runs.`);
	marked = procedure ? { procedure, registry } : null;
}

/** The procedure marked as the resume build, or null while none is. */
export const resumeBuild = (): Procedure | null => marked?.procedure ?? null;

/** The server's procedures, with the registry the resume build was marked in. */
export const runnableProcedures = (): ProcedureRegistry =>
	marked ? { ...procedures, ...marked.registry } : procedures;

/** What a job's build status reads while its build run is in each state. */
export const CARD_FOR_RUN: Record<RunStatus, TargetingBuildStatus | null> = {
	queued: "building",
	running: "building",
	paused: "building",
	completed: "built",
	failed: "failed",
	canceled: null,
};

type RunRef = { userId: string; applicationId: string | null; procedure: string };

/** True for a run of the procedure marked as the resume build that belongs to a job. */
export const isCardBuild = (run: RunRef): run is RunRef & { applicationId: string } =>
	run.applicationId !== null && run.procedure === resumeBuild()?.name;

/**
 * The job follows its build run: called in the transaction that moves the run to `status`, so the two never disagree.
 * Runs of other procedures, and runs without a job, change nothing.
 */
export async function cardFollowsRun(tx: DbOrTx, run: RunRef, status: RunStatus) {
	if (!isCardBuild(run)) return;
	await tx
		.update(tables.application)
		.set({ targetingBuildStatus: CARD_FOR_RUN[status] })
		.where(and(eq(tables.application.id, run.applicationId), eq(tables.application.userId, run.userId)));
}
