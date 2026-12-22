import type { RunModel } from "../../dto/runs";
import type { ProcedureRegistry } from "./procedures";
import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { ACTIVE_RUN_STATUSES } from "@reactive-resume/schema/runs";
import { isUniqueViolation } from "../../db-errors";
import { liveSubject } from "../agent/live";
import { activeApplications } from "../applications/access";
import { RESUME_PACKAGE } from "../build/procedure";
import { lockUser } from "../documents/ownership";
import { reportRun } from "../dorel/reports";
import { ROLE_SEARCH } from "../search/procedure";
import { newerSearch } from "../search/retry";
import { presentRun } from "./display";
import { RUNS_FOR_APPLICATION_MAX } from "./limits";
import { chosenConnection, reviewRound, switchModel } from "./model-switch";
import { currentOutputs, nextWork, toJson } from "./procedure";
import { procedures } from "./procedures";
import { cardFollowsRun, isCardBuild } from "./resume-build";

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

/** Writes through the run's own transaction; a unique violation means another run of that procedure is active. */
async function holdingApplication<T>(work: () => Promise<T>) {
	try {
		return await work();
	} catch (error) {
		if (isUniqueViolation(error, "career_run_one_active_search"))
			throw new ORPCError("CONFLICT", { message: "An AI search is already running.", data: { reason: "run-active" } });
		if (isUniqueViolation(error)) throw busy();
		throw error;
	}
}

type StartInput = {
	userId: string;
	procedure: string;
	applicationId?: string | null;
	/** What every step gets as `run.input`, such as the interview the run is for. */
	input?: unknown;
};

/** `startRun` inside a transaction the caller holds, which has locked the account. */
export async function startRunIn(tx: DbOrTx, input: StartInput, registry: ProcedureRegistry = procedures) {
	const applicationId = input.applicationId ?? null;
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
					eq(tables.careerRun.procedure, procedure.name),
					inArray(tables.careerRun.status, [...ACTIVE_RUN_STATUSES]),
				),
			)
			.limit(1);
		if (active) throw busy();
	}
	const [run] = await tx
		.insert(tables.careerRun)
		.values({
			userId: input.userId,
			applicationId,
			procedure: procedure.name,
			...(input.input == null ? {} : { input: toJson(input.input) }),
		})
		.returning();
	if (!run) throw new Error("The run wasn't saved.");
	const steps = await tx
		.insert(tables.careerRunStep)
		.values(procedure.steps.map((step, position) => ({ runId: run.id, key: step.key, position })))
		.returning();
	await cardFollowsRun(tx, run, run.status);
	return { ...run, steps: steps.sort((a, b) => a.position - b.position) };
}

/** Another model for the role the run stopped at, with the connection it names as `chosenConnection` read it. */
type Switch = { model: RunModel; to: Awaited<ReturnType<typeof chosenConnection>> };

/** `retryRun` inside a transaction the caller holds. */
export async function retryRunIn(
	tx: DbOrTx,
	userId: string,
	runId: string,
	registry: ProcedureRegistry = procedures,
	switched?: Switch,
) {
	await lockUser(tx, userId);
	const run = await ownedRun(tx, userId, runId);
	if (run.status !== "failed") throw new ORPCError("CONFLICT", { message: "Only a failed run can be retried." });
	const procedure = procedureNamed(registry, run.procedure);
	const steps = await stepsOf(tx, run.id);
	if (switched) await switchModel(tx, run, steps, switched.model, switched.to);
	const deliver = await reportRun(tx, userId, runId, "retry");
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
	await cardFollowsRun(tx, run, "queued");
	return deliver;
}

/** `cancelRun` inside a transaction the caller holds. */
export async function cancelRunIn(tx: DbOrTx, userId: string, runId: string) {
	await lockUser(tx, userId);
	const run = await ownedRun(tx, userId, runId);
	if (!(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status))
		throw new ORPCError("CONFLICT", { message: "This run has already finished." });
	await tx
		.update(tables.careerRunStep)
		.set({ status: "pending" })
		.where(and(eq(tables.careerRunStep.runId, run.id), eq(tables.careerRunStep.status, "running")));
	// A run being worked keeps its lease until its worker lets go, so the account's next run doesn't start beside it.
	await tx
		.update(tables.careerRun)
		.set({ status: "canceled", runAfter: null, pauseReason: null })
		.where(eq(tables.careerRun.id, run.id));
	await cardFollowsRun(tx, run, "canceled");
}

export async function latestBuild(tx: DbOrTx, userId: string, applicationId: string, procedure = RESUME_PACKAGE) {
	const r = tables.careerRun;
	const [latest] = await tx
		.select({ id: r.id, applicationId: r.applicationId, status: r.status, pause: r.pauseReason, attempts: r.attempts })
		.from(r)
		.where(and(eq(r.userId, userId), eq(r.applicationId, applicationId), eq(r.procedure, procedure)))
		.orderBy(desc(r.createdAt), desc(r.id))
		.limit(1);
	return latest;
}

/** A run of a job in Trash sends nothing more: retrying one that failed before waits until the job is restored. */
async function assertNotInTrash(tx: DbOrTx, { userId, applicationId }: typeof tables.careerRun.$inferSelect) {
	if (!applicationId) return;
	const [job] = await tx
		.select({ id: tables.application.id })
		.from(tables.application)
		.where(and(eq(tables.application.id, applicationId), activeApplications(userId)));
	if (!job) throw new ORPCError("CONFLICT", { message: "This job is in Trash. Restore it, then retry." });
}

/**
 * A job's build run can be retried on its own only while it is the job's newest build run and the job still shows that
 * it failed: an older run would build beside the newer one, and once the job was cleared, queued again, claimed by an
 * outside agent or put in Trash, a retry would build it beside whoever has it now. An AI search is retried only while it
 * is the account's newest.
 */
async function assertCardStillFailed(tx: DbOrTx, run: typeof tables.careerRun.$inferSelect) {
	const newer = run.procedure === ROLE_SEARCH ? await newerSearch(tx, run) : null;
	// Beside an active one the retry is refused as it is queued (`holdingApplication`).
	if (newer && !(ACTIVE_RUN_STATUSES as readonly string[]).includes(newer.status))
		throw new ORPCError("CONFLICT", {
			message: "A newer AI search has run since this one. Start a new search instead.",
			data: { reason: "run-superseded" },
		});
	if (!isCardBuild(run)) return assertNotInTrash(tx, run);
	const newest = await latestBuild(tx, run.userId, run.applicationId, run.procedure);
	if (newest?.id !== run.id)
		throw new ORPCError("CONFLICT", {
			message: "This job has a newer build run than this one. Retry that one, or queue the job for a build.",
			data: { reason: "run-superseded" },
		});
	const [card] = await tx
		.select({ status: tables.application.targetingBuildStatus })
		.from(tables.application)
		.where(and(eq(tables.application.id, run.applicationId), activeApplications(run.userId)));
	if (card?.status !== "failed")
		throw new ORPCError("CONFLICT", {
			message: "This job's build status changed since this run failed. Queue the job for a build instead.",
			data: { reason: "card-moved-on" },
		});
}

/**
 * Lets a build's round paused on its limited reviewers ask them again at once instead of at the time the provider gave:
 * the person may have raised the limit. `limitedSince` and `failures` stay, so the 24 hours still count from the first.
 */
async function askLimitedReviewersNow(tx: DbOrTx, runId: string, stepKey: string) {
	const step = tables.careerRunStep;
	const [setup] = await tx
		.select({ output: step.output })
		.from(step)
		.where(and(eq(step.runId, runId), eq(step.key, "setup")));
	const round = reviewRound(stepKey, setup?.output);
	if (round === null) return;
	const review = tables.careerBuildReview;
	await tx
		.update(review)
		.set({ limitedUntil: new Date() })
		.where(and(eq(review.runId, runId), eq(review.round, round), eq(review.status, "limited")));
}

export const runsService = {
	/** Queues a run of the procedure, with all its steps pending. One active run per application and procedure. */
	startRun: (input: StartInput, registry: ProcedureRegistry = procedures) =>
		holdingApplication(() => db.transaction((tx) => startRunIn(tx, input, registry))),

	/** The run with its steps in order. A step's `output` is shown only while the step is done (`currentOutputs`). */
	getRun: (userId: string, runId: string) =>
		db.transaction(
			async (tx) => {
				const [run] = await tx
					.select()
					.from(tables.careerRun)
					.where(and(eq(tables.careerRun.id, runId), eq(tables.careerRun.userId, userId)));
				if (!run) throw new ORPCError("NOT_FOUND");
				const steps = await stepsOf(tx, run.id);
				return presentRun(tx, run, steps, currentOutputs(steps));
			},
			{ isolationLevel: "repeatable read", accessMode: "read only" },
		),

	/** An application's runs, newest first, without their steps (read one with `getRun`). NOT_FOUND unless it's the account's. */
	forApplication: async (userId: string, applicationId: string) => {
		const [application] = await db
			.select({ id: tables.application.id })
			.from(tables.application)
			.where(and(eq(tables.application.id, applicationId), eq(tables.application.userId, userId)));
		if (!application) throw new ORPCError("NOT_FOUND");
		return db
			.select()
			.from(tables.careerRun)
			.where(and(eq(tables.careerRun.applicationId, applicationId), eq(tables.careerRun.userId, userId)))
			.orderBy(desc(tables.careerRun.createdAt), desc(tables.careerRun.id))
			.limit(RUNS_FOR_APPLICATION_MAX);
	},

	/**
	 * Continues a paused run at the step it shows as paused. The input, when there is one, is given to that step. A
	 * provider-limit pause goes on by itself once its time has passed; resuming it early tries that step again now, on
	 * another connection when `model` names one.
	 */
	resumeRun: async (
		userId: string,
		runId: string,
		input?: unknown,
		conversation?: { applicationId: string; threadId: string; attempts: number },
		model?: RunModel,
	) => {
		const to = await chosenConnection(userId, model);
		return db
			.transaction(async (tx) => {
				await lockUser(tx, userId);
				const run = await ownedRun(tx, userId, runId);
				if (run.status !== "paused" || !run.pauseReason)
					throw new ORPCError("CONFLICT", { message: "Only a paused run can be resumed." });
				const pause = run.pauseReason;
				if (
					conversation &&
					(run.attempts !== conversation.attempts ||
						run.applicationId !== conversation.applicationId ||
						run.procedure !== RESUME_PACKAGE ||
						pause.kind !== "needs-input" ||
						pause.step !== "setup" ||
						(await latestBuild(tx, userId, conversation.applicationId))?.id !== runId)
				)
					throw new ORPCError("CONFLICT", { message: "The build waiting for this posting has changed." });
				let reply = input;
				if (run.procedure === RESUME_PACKAGE) {
					if (pause.kind === "needs-input" && pause.step === "setup") {
						// A posting pause takes no model: `switchModel` refuses it below, so nothing is read for it.
						if (!model) {
							const { postingForSetup } = await import("../build/posting-reply");
							reply = await postingForSetup(tx, userId, run.applicationId, input);
						}
					} else if (input !== undefined) {
						throw new ORPCError("BAD_REQUEST", { message: "This step does not take input." });
					}
				}
				// Only the step the run shows as paused goes on. A missing or changed step must not queue the run.
				const step = tables.careerRunStep;
				const [waiting] = await tx
					.select({ id: step.id, pause: step.pauseReason })
					.from(step)
					.where(and(eq(step.runId, run.id), eq(step.key, pause.step), eq(step.status, "pending")));
				if (!waiting || waiting.pause?.kind !== pause.kind || waiting.pause.step !== pause.step)
					throw new ORPCError("CONFLICT", { message: "The paused step has changed." });
				if (conversation) {
					const t = tables.agentThread;
					const [live] = await tx
						.select({ id: t.id })
						.from(t)
						.where(
							and(
								eq(t.id, conversation.threadId),
								liveSubject(userId, "application", eq(t.applicationId, conversation.applicationId)),
							),
						)
						.for("update");
					if (!live) throw new ORPCError("CONFLICT", { message: "The build conversation changed." });
				}
				// A switch asks only the reviewer it names; the others wait for their own limits.
				if (model) await switchModel(tx, run, await stepsOf(tx, run.id), model, to);
				else if (run.procedure === RESUME_PACKAGE && pause.kind === "provider-limit")
					await askLimitedReviewersNow(tx, run.id, pause.step);
				const deliver = await reportRun(tx, userId, runId, conversation ? "posting-reply" : "resume");
				await tx
					.update(step)
					.set(reply === undefined ? { pauseReason: null } : { pauseReason: null, input: toJson(reply) })
					.where(eq(step.id, waiting.id));
				await tx
					.update(tables.careerRun)
					.set({ status: "queued", pauseReason: null, runAfter: null })
					.where(eq(tables.careerRun.id, run.id));
				await cardFollowsRun(tx, run, "queued");
				return deliver;
			})
			.then((deliver) => deliver?.());
	},

	/**
	 * Continues a failed run at the step (or the group's steps) it failed at; finished steps stay as they are. A job's
	 * build run is retried only while the job still reads `failed`. With `model`, that role goes on with another connection.
	 */
	retryRun: async (userId: string, runId: string, registry: ProcedureRegistry = procedures, model?: RunModel) => {
		const to = await chosenConnection(userId, model);
		return holdingApplication(() =>
			db.transaction(async (tx) => {
				await lockUser(tx, userId);
				await assertCardStillFailed(tx, await ownedRun(tx, userId, runId));
				return retryRunIn(tx, userId, runId, registry, model && { model, to });
			}),
		).then((deliver) => deliver?.());
	},

	/** Stops an active run. A worker still on one of its steps loses the run and saves nothing more. */
	cancelRun: (userId: string, runId: string) => db.transaction((tx) => cancelRunIn(tx, userId, runId)),
};
