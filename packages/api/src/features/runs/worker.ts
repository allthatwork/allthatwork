import type { Procedure } from "./procedure";
import type { ProcedureRegistry } from "./procedures";
import type { DbOrTx } from "@reactive-resume/db/client";
import { setTimeout as sleep } from "node:timers/promises";
import { ORPCError } from "@orpc/client";
import { and, asc, eq, getColumns, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { modelOverridesSchema } from "@reactive-resume/schema/runs";
import { generateId } from "@reactive-resume/utils/string";
import { reportRun } from "../dorel/reports";
import { INTERVIEW_PREP } from "../interview-prep/procedure";
import { ROLE_SEARCH } from "../search/procedure";
import { scheduledSearchFailed } from "../search/schedule";
import {
	RUN_CLAIM_CANDIDATES,
	RUN_ERROR_CHARS,
	RUN_HEARTBEAT_MS,
	RUN_LEASE_MS,
	RUN_RETRY_DELAY_MS,
	RUN_STEP_ATTEMPTS,
	RUN_WORKER_IDLE_MS,
} from "./limits";
import {
	currentOutputs,
	inputsFrom,
	isPause,
	missingSteps,
	nextWork,
	OVERRIDES_UNREADABLE,
	runPauseOf,
	StepFailed,
	sameOutput,
	stepsToReset,
	toJson,
	toRunPause,
	waitingPause,
} from "./procedure";
import { procedures } from "./procedures";
import { cardFollowsRun } from "./resume-build";
import { stepsOf } from "./service";

type Run = typeof tables.careerRun.$inferSelect;
type Step = typeof tables.careerRunStep.$inferSelect;
type Outcome = "done" | "paused" | "threw" | "failed" | "interrupted" | "lost";

/**
 * Leases are judged on the database's clock, read when it's needed (`clock_timestamp()`, not the transaction's
 * start), so every worker and server instance uses the same one. Wake times (`run_after`, a provider limit's end)
 * stay on the server's clock, the one a step reads a provider's reset time with.
 */
const dbNow = sql`clock_timestamp()`;
const newLeaseEnd = sql`clock_timestamp() + ${RUN_LEASE_MS}::float8 * interval '1 millisecond'`;

/**
 * Claims a waiting run whose owner has no other run working. The account whose last step started longest ago goes
 * first (one that never had a step before all others), and within an account a waiting interview review, then its
 * oldest run. Claims go one at a time, for every loop and server: a claim locks more waiting rows than it takes, and
 * another one skipping those would take a run out of turn. Otherwise it works the way `career/jobs.ts` claims a job:
 * waiting rows are skipped when locked, the owner is locked without waiting, and the owner's other runs are checked
 * again under that lock. A worker writing for one of the owner's runs holds the owner's lock (see `whileHeld`), so the
 * claim skips the owner then. A run whose lease expired (its worker died) is waiting again. A canceled run counts as
 * working until its worker let go of it. Runs of banned accounts are canceled. Nothing is claimed once `stop` is
 * aborted.
 */
export function claimRun(stop?: AbortSignal) {
	return db.transaction(async (tx) => {
		// A server lost in the middle of a claim can leave its lock behind for a while: fail and try again, so the waiting
		// loops don't keep their connections.
		await tx.execute(sql`set local lock_timeout = '5s'`);
		await tx.execute(sql`select pg_advisory_xact_lock('career_run'::regclass::oid::bigint)`);
		if (stop?.aborted) return null;
		const now = new Date();
		const waiting = or(
			and(
				eq(tables.careerRun.status, "queued"),
				or(isNull(tables.careerRun.runAfter), lte(tables.careerRun.runAfter, now)),
			),
			and(
				eq(tables.careerRun.status, "paused"),
				isNotNull(tables.careerRun.runAfter),
				lte(tables.careerRun.runAfter, now),
			),
			and(eq(tables.careerRun.status, "running"), lte(tables.careerRun.leaseUntil, dbNow)),
		);
		// Joined, not a subquery in the order, so PostgreSQL looks an account up once however many runs it has waiting.
		// The steps are read per run, through their index: only those of accounts with a waiting run.
		const lastWork = tx
			.select({
				startedAt:
					sql`max((select max(step.started_at) from career_run_step as step where step.run_id = worked.id))`.as(
						"started_at",
					),
			})
			.from(sql`career_run as worked`)
			.where(sql`worked.user_id = ${tables.careerRun.userId}`)
			.as("last_work");
		const candidates = await tx
			.select(getColumns(tables.careerRun))
			.from(tables.careerRun)
			.crossJoinLateral(lastWork)
			.where(
				and(
					waiting,
					sql`not exists (select 1 from career_run as working where working.user_id = ${tables.careerRun.userId} and working.status in ('running', 'canceled') and working.id <> ${tables.careerRun.id} and working.lease_until > clock_timestamp())`,
				),
			)
			.orderBy(sql`${lastWork.startedAt} asc nulls first`, asc(tables.careerRun.createdAt))
			.limit(RUN_CLAIM_CANDIDATES)
			.for("update", { of: tables.careerRun, skipLocked: true });
		for (const run of candidates) {
			// Account writers take the user lock before a run's; never wait for that lock in reverse order.
			const [owner] = await tx
				.select({ id: tables.user.id, banned: tables.user.banned, banExpires: tables.user.banExpires })
				.from(tables.user)
				.where(eq(tables.user.id, run.userId))
				.for("no key update", { skipLocked: true });
			if (!owner) continue;
			if (owner.banned && (!owner.banExpires || owner.banExpires > now)) {
				await tx
					.update(tables.careerRun)
					.set({ status: "canceled", lease: null, leaseUntil: null, runAfter: null })
					.where(eq(tables.careerRun.id, run.id));
				await cardFollowsRun(tx, run, "canceled");
				continue;
			}
			const [working] = await tx
				.select({ id: tables.careerRun.id })
				.from(tables.careerRun)
				.where(
					and(
						eq(tables.careerRun.userId, run.userId),
						inArray(tables.careerRun.status, ["running", "canceled"]),
						sql`${tables.careerRun.id} <> ${run.id}`,
						// Read after the owner's lock is held, so no write for that run can renew it meanwhile.
						sql`${tables.careerRun.leaseUntil} > clock_timestamp()`,
					),
				)
				.limit(1);
			if (working) continue;
			// It is this account's turn. An interview has a date, so its review goes first; a build comes back to the queue
			// after each step, so the review waits for one step at most.
			const [review] = await tx
				.select()
				.from(tables.careerRun)
				.where(and(eq(tables.careerRun.userId, run.userId), eq(tables.careerRun.procedure, INTERVIEW_PREP), waiting))
				.orderBy(asc(tables.careerRun.createdAt))
				.limit(1)
				.for("update", { skipLocked: true });
			const next = review ?? run;
			const [claimed] = await tx
				.update(tables.careerRun)
				.set({
					status: "running",
					attempts: next.attempts + 1,
					lease: generateId(),
					leaseUntil: newLeaseEnd,
					pauseReason: null,
					runAfter: null,
				})
				.where(eq(tables.careerRun.id, next.id))
				.returning();
			if (claimed) return claimed;
		}
		return null;
	});
}

/** Lock in account order. Compare the token in memory so query errors never include it as a parameter. */
async function lockClaim(tx: DbOrTx, run: Run) {
	const [owner] = await tx
		.select({ id: tables.user.id })
		.from(tables.user)
		.where(eq(tables.user.id, run.userId))
		.for("no key update");
	if (!owner || !run.lease) return null;
	const table = tables.careerRun;
	const [current] = await tx
		.select({ lease: table.lease })
		.from(table)
		.where(and(eq(table.id, run.id), eq(table.userId, run.userId), eq(table.status, "running")))
		.for("update");
	if (current?.lease !== run.lease) return null;
	// No one else can change the claim until commit. Its clock can still run out.
	const live = async () => {
		const [held] = await tx
			.select({ id: table.id })
			.from(table)
			.where(and(eq(table.id, run.id), sql`${table.leaseUntil} > clock_timestamp()`));
		return !!held;
	};
	return (await live()) ? live : null;
}

/** Step writes share the worker's claim without giving steps the token or opening another transaction. */
function stepLock(run: Run) {
	return async (tx: DbOrTx, userId: string) => {
		const live = userId === run.userId ? await lockClaim(tx, run) : null;
		if (!live) throw new ORPCError("CONFLICT");
		return async () => {
			if (!(await live())) throw new ORPCError("CONFLICT");
		};
	};
}

/** Saves the worker's step state, heartbeat or release only while it owns the run. */
function whileHeld<T>(run: Run, write: (tx: DbOrTx, live: () => Promise<boolean>) => Promise<T>) {
	return db.transaction(async (tx) => {
		const live = await lockClaim(tx, run);
		return live ? { value: await write(tx, live) } : null;
	});
}

/** One heartbeat: extends the lease while this worker still holds it; null once it doesn't. */
const renewLease = (run: Run) =>
	whileHeld(run, (tx) =>
		tx.update(tables.careerRun).set({ leaseUntil: newLeaseEnd }).where(eq(tables.careerRun.id, run.id)),
	);

// Postgres text can't hold a NUL byte; a provider's error message with one would fail the save.
const errorText = (error: unknown, procedure: Procedure) =>
	(procedure.stepError?.(error) ?? (error instanceof Error && error.message ? error.message : "The step failed."))
		.replaceAll("\u0000", "")
		.slice(0, RUN_ERROR_CHARS);

/**
 * Releases the run with its outcome; a no-op once the run is no longer this worker's. A run that ends moves its job's
 * build status in the same transaction (`cardFollowsRun`); queued and paused leave the job `building`. A scheduled AI
 * search that fails leaves its notice there too.
 */
const release = async (
	run: Run,
	outcome: Partial<typeof tables.careerRun.$inferInsert>,
	completionError?: Procedure["completionError"],
) => {
	const released = await whileHeld(run, async (tx, live) => {
		let values = outcome;
		const outputs =
			values.status === "completed" || values.status === "failed"
				? currentOutputs(await stepsOf(tx, run.id))
				: new Map<string, unknown>();
		if (values.status === "completed" && completionError) {
			const ref = { id: run.id, userId: run.userId, applicationId: run.applicationId, input: run.input };
			const error = await completionError(tx, ref, outputs);
			if (!(await live())) return;
			if (error) values = { ...values, status: "failed", error };
		}
		const afterCommit =
			values.status === "completed" || values.status === "failed"
				? await cardFollowsRun(tx, run, values.status, { error: values.error ?? null, outputs })
				: undefined;
		if (values.status === "failed" && run.procedure === ROLE_SEARCH)
			await scheduledSearchFailed(tx, run, values.error ?? null);
		const deliver =
			values.status === "paused" || values.status === "completed" || values.status === "failed"
				? await reportRun(tx, run.userId, run.id, {
						status: values.status,
						error: values.error ?? null,
						pauseReason: values.pauseReason ?? null,
					})
				: undefined;
		// A lock wait during publication can also outlast the lease. Roll back every write for takeover.
		if (!(await live())) throw new Error("The run lease expired during release.");
		await tx
			.update(tables.careerRun)
			.set({ lease: null, leaseUntil: null, ...values })
			.where(eq(tables.careerRun.id, run.id));
		return async () => {
			try {
				await afterCommit?.();
			} finally {
				await deliver?.();
			}
		};
	});
	await released?.value?.();
	return released;
};

/**
 * Works one claimed run: its next step, or every unfinished step of its next group side by side, each saved as it
 * finishes. The lease is renewed on a heartbeat while they work. Then the run is released: queued for its next step,
 * paused, completed or failed.
 */
export async function workRun(run: Run, registry: ProcedureRegistry = procedures, stop?: AbortSignal) {
	const claimedAt = performance.now();
	const procedure = registry[run.procedure];
	if (!procedure) return release(run, { status: "failed", error: "This run's procedure no longer exists." });
	let steps = await stepsOf(db, run.id);
	const missing = missingSteps(procedure, steps);
	if (!missing) return release(run, { status: "failed", error: "The procedure changed since this run started." });
	if (missing.length) {
		const added = await whileHeld(run, (tx) => addSteps(tx, run, procedure));
		if (!added) return null;
		steps = added.value;
	}

	// Steps still paused wait; if nothing else is left to work, the run is paused again without running anything.
	const next = nextWork(procedure, steps, waitingKeys(steps));
	if (next.kind !== "work") return settle(run, procedure, []);
	const runnable = next.keys;

	const lost = new AbortController();
	const signal = stop ? AbortSignal.any([lost.signal, stop]) : lost.signal;
	// Once the lease ran out without a renewal (the database was out of reach), another worker may have the run.
	let lapse: NodeJS.Timeout | undefined;
	const heldFrom = (at: number) => {
		clearTimeout(lapse);
		lapse = setTimeout(() => lost.abort(), at + RUN_LEASE_MS - performance.now()).unref();
	};
	heldFrom(claimedAt);
	// One beat at a time: a beat waiting on a lock doesn't pile more up behind it.
	let beating = false;
	const heartbeat = setInterval(() => {
		if (beating) return;
		beating = true;
		const sentAt = performance.now();
		void renewLease(run)
			.then((held) => {
				if (held) heldFrom(sentAt);
				else lost.abort();
			})
			// A missed beat is retried on the next one; the lease outlasts several.
			.catch(() => {})
			.finally(() => {
				beating = false;
			});
	}, RUN_HEARTBEAT_MS);
	heartbeat.unref();

	const byKey = new Map(steps.map((step) => [step.key, step]));
	const current = currentOutputs(steps);
	// Every sibling ends before the heartbeat stops, even when one of them fails to save: the others keep the run.
	let settled: PromiseSettledResult<Outcome>[];
	try {
		settled = await Promise.allSettled(
			runnable.map((key) => workStep(run, procedure, byKey, current, key, { signal, lost: lost.signal, stop })),
		);
	} finally {
		clearInterval(heartbeat);
		clearTimeout(lapse);
	}
	const broken = settled.find((result) => result.status === "rejected");
	// The run keeps its lease until it runs out; the next claim starts the unsaved step again.
	if (broken) throw broken.reason;
	const outcomes = settled.map((result) => (result as PromiseFulfilledResult<Outcome>).value);
	if (outcomes.includes("lost")) return null;
	return settle(run, procedure, outcomes);
}

/** Adds the steps the run lacks, pending, and numbers them all in the procedure's order. */
async function addSteps(tx: DbOrTx, run: Run, procedure: Procedure) {
	const step = tables.careerRunStep;
	await tx
		.insert(step)
		.values(procedure.steps.map(({ key }, position) => ({ runId: run.id, key, position })))
		.onConflictDoUpdate({ target: [step.runId, step.key], set: { position: sql`excluded.position` } });
	return stepsOf(tx, run.id);
}

type Signals = { signal: AbortSignal; lost: AbortSignal; stop: AbortSignal | undefined };

async function workStep(
	run: Run,
	procedure: NonNullable<ProcedureRegistry[string]>,
	steps: ReadonlyMap<string, Step>,
	current: ReadonlyMap<string, unknown>,
	key: string,
	{ signal, lost, stop }: Signals,
): Promise<Outcome> {
	const definition = procedure.steps.find((step) => step.key === key);
	const step = steps.get(key);
	if (!definition || !step) return "failed";
	// Only outputs of done steps are handed on.
	const inputs = inputsFrom(definition, current);
	// Tries already used up, by workers that died on this step: it fails without running again.
	const exhausted = step.attempts >= RUN_STEP_ATTEMPTS;
	const started = await whileHeld(run, (tx) =>
		tx
			.update(tables.careerRunStep)
			.set(
				exhausted
					? { status: "failed", error: "The worker stopped while running this step.", finishedAt: new Date() }
					: {
							status: "running",
							attempts: step.attempts + 1,
							error: null,
							pauseReason: null,
							startedAt: new Date(),
							finishedAt: null,
						},
			)
			.where(eq(tables.careerRunStep.id, step.id)),
	);
	if (!started) return "lost";
	if (exhausted) return "failed";

	try {
		const overrides = modelOverridesSchema.nullable().safeParse(run.modelOverrides);
		if (!overrides.success) throw new StepFailed(OVERRIDES_UNREADABLE);
		const result = await definition.run({
			lockRun: stepLock(run),
			run: {
				id: run.id,
				userId: run.userId,
				applicationId: run.applicationId,
				input: run.input,
				modelOverrides: overrides.data,
			},
			inputs,
			input: step.input ?? null,
			signal,
		});
		if (lost.aborted) return "lost";
		if (isPause(result)) {
			// Saved with the step, so the pause holds even if this worker dies before it releases the run. A pause isn't a
			// failed try.
			const saved = await whileHeld(run, (tx) =>
				tx
					.update(tables.careerRunStep)
					.set({
						status: "pending",
						attempts: step.attempts,
						pauseReason: toRunPause(result.pause, key),
						// A new question: the answer to the last one is dropped, so the step never takes it for the new one. A
						// provider limit keeps it.
						...(result.pause.kind === "needs-input" ? { input: null } : {}),
					})
					.where(eq(tables.careerRunStep.id, step.id)),
			);
			return saved ? "paused" : "lost";
		}
		const output = toJson(result.output);
		const saved = await whileHeld(run, async (tx) => {
			await tx
				.update(tables.careerRunStep)
				.set({
					status: "done",
					attempts: 0,
					output,
					model: result.model ?? null,
					usage: result.usage ?? null,
					error: null,
					finishedAt: new Date(),
				})
				.where(eq(tables.careerRunStep.id, step.id));
			// A changed output: every later step that started is reset, in the same transaction.
			if (!sameOutput(step.output, output)) await resetAfter(tx, run, procedure, key);
		});
		return saved ? "done" : "lost";
	} catch (error) {
		if (lost.aborted) return "lost";
		// Stopped by a shutdown: the step starts again on the next claim, and the interrupted try doesn't count.
		const interrupted = Boolean(stop?.aborted);
		const failed = !interrupted && (error instanceof StepFailed || step.attempts + 1 >= RUN_STEP_ATTEMPTS);
		const saved = await whileHeld(run, (tx) =>
			tx
				.update(tables.careerRunStep)
				.set(
					interrupted
						? { status: "pending", attempts: step.attempts }
						: {
								status: failed ? "failed" : "pending",
								error: errorText(error, procedure),
								finishedAt: failed ? new Date() : null,
							},
				)
				.where(eq(tables.careerRunStep.id, step.id)),
		);
		if (!saved) return "lost";
		return interrupted ? "interrupted" : failed ? "failed" : "threw";
	}
}

/**
 * After `key` is done with a changed output, resets every later step that started (`stepsToReset`). A reset step
 * keeps nothing: no output, model or usage, error, tries, pause, resume input, start or finish time, so it runs again
 * from scratch and asks again for anything it needs. Same transaction as the step's own save.
 */
async function resetAfter(tx: DbOrTx, run: Run, procedure: NonNullable<ProcedureRegistry[string]>, key: string) {
	const reset = stepsToReset(procedure, await stepsOf(tx, run.id), key);
	if (reset.length)
		await tx
			.update(tables.careerRunStep)
			.set({
				status: "stale",
				output: null,
				model: null,
				usage: null,
				error: null,
				attempts: 0,
				pauseReason: null,
				input: null,
				// Its `stale` status still marks it as started (`hasStarted`), so a further change resets it again.
				startedAt: null,
				finishedAt: null,
			})
			.where(and(eq(tables.careerRunStep.runId, run.id), inArray(tables.careerRunStep.key, reset)));
}

/**
 * Releases the run from what its steps say, read again from the database: queued while a step is left to work,
 * paused once every step left is waiting on a pause, completed or failed.
 */
async function settle(run: Run, procedure: NonNullable<ProcedureRegistry[string]>, outcomes: readonly Outcome[]) {
	const steps = await stepsOf(db, run.id);
	const now = new Date();
	const next = nextWork(procedure, steps, waitingKeys(steps, now));
	if (next.kind === "complete")
		return release(run, { status: "completed", error: null, pauseReason: null }, procedure.completionError);
	if (next.kind === "failed") {
		const failed = steps.find((step) => next.keys.includes(step.key) && step.error);
		return release(run, { status: "failed", error: failed?.error ?? "A step failed.", pauseReason: null });
	}
	const holding = steps.flatMap((step) => waitingPause(step, now) ?? []);
	const pause =
		next.kind === "waiting"
			? runPauseOf(
					holding.filter((pause) => next.keys.includes(pause.step)),
					holding,
				)
			: null;
	if (pause) return release(run, { status: "paused", ...pause });
	// A step threw, or paused on a provider limit whose time has already passed: wait before trying it again, so a
	// limit reported as over can't call the provider again in a tight loop.
	const wait =
		outcomes.includes("threw") ||
		steps.some((step) => step.pauseReason?.kind === "provider-limit" && !waitingPause(step, now));
	return release(run, {
		status: "queued",
		pauseReason: null,
		runAfter: wait ? new Date(Date.now() + RUN_RETRY_DELAY_MS) : null,
	});
}

/** The steps still held by a pause. */
const waitingKeys = (steps: readonly Step[], now = new Date()) =>
	new Set(steps.filter((step) => waitingPause(step, now)).map((step) => step.key));

/** Claims and works one run. False when there was nothing to claim. */
export async function workNextRun(registry: ProcedureRegistry = procedures, stop?: AbortSignal) {
	const run = await claimRun(stop);
	if (!run) return false;
	try {
		await workRun(run, registry, stop);
	} finally {
		// Canceled meanwhile: the run kept its lease so no other run of the account started beside it. Nothing works it now.
		await db
			.update(tables.careerRun)
			.set({ lease: null, leaseUntil: null })
			.where(and(eq(tables.careerRun.id, run.id), eq(tables.careerRun.status, "canceled")));
	}
	return true;
}

/**
 * One worker loop: one run at a time, a pause when there's nothing to do. A server starts several. It ends after the
 * current claim once `stop` is aborted; a step still working sees the abort on its signal.
 */
export async function runWorker(stop: AbortSignal, registry: ProcedureRegistry = procedures) {
	while (!stop.aborted) {
		let worked = false;
		try {
			worked = await workNextRun(registry, stop);
		} catch {
			// No run details: they can hold the account's data. The run's lease brings it back later.
			console.error("[runs] A run could not be worked. It will be tried again.");
		}
		if (!worked && !stop.aborted) await sleep(RUN_WORKER_IDLE_MS, undefined, { signal: stop }).catch(() => {});
	}
}
