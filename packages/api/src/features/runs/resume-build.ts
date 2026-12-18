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
let marked: Procedure | null = null;

/** Marks the resume build (null clears the mark). Only the code that finishes the build calls it, and tests. */
export function markResumeBuild(procedure: Procedure | null) {
	marked = procedure;
}

/** The procedure marked as the resume build, or null while none is. */
export const resumeBuild = (): Procedure | null => marked;

/** The procedures runs are worked with, the marked resume build among them. */
export const runnableProcedures = (registry: ProcedureRegistry = procedures): ProcedureRegistry =>
	marked ? { ...registry, [marked.name]: marked } : registry;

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
