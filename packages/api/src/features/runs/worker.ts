import type { ProcedureRegistry } from "./procedures";
import type { DbOrTx } from "@reactive-resume/db/client";
import { setTimeout as sleep } from "node:timers/promises";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { generateId } from "@reactive-resume/utils/string";
import {
	RUN_CLAIM_CANDIDATES,
	RUN_ERROR_CHARS,
	RUN_HEARTBEAT_MS,
	RUN_LEASE_MS,
	RUN_RETRY_DELAY_MS,
	RUN_STEP_ATTEMPTS,
	RUN_WORKER_IDLE_MS,
} from "./limits";
import { isPause, nextWork, runPauseOf, staleAfter, toJson, toRunPause, waitingPause } from "./procedure";
import { procedures } from "./procedures";
import { stepsOf } from "./service";

type Run = typeof tables.careerRun.$inferSelect;
type Step = typeof tables.careerRunStep.$inferSelect;
type Outcome = "done" | "paused" | "threw" | "failed" | "interrupted" | "lost";

/**
 * Claims the oldest waiting run whose owner has no other run working, the way `career/jobs.ts` claims a job: waiting
 * rows are skipped when locked, the owner is locked without waiting, and the owner's other runs are checked again
 * under that lock. A run whose lease expired (its worker died) is waiting again. Runs of banned accounts are canceled.
 */
export function claimRun() {
	return db.transaction(async (tx) => {
		const now = new Date();
		const candidates = await tx
			.select()
			.from(tables.careerRun)
			.where(
				and(
					or(
						and(
							eq(tables.careerRun.status, "queued"),
							or(isNull(tables.careerRun.runAfter), lte(tables.careerRun.runAfter, now)),
						),
						and(
							eq(tables.careerRun.status, "paused"),
							isNotNull(tables.careerRun.runAfter),
							lte(tables.careerRun.runAfter, now),
						),
						and(eq(tables.careerRun.status, "running"), lte(tables.careerRun.leaseUntil, now)),
					),
					sql`not exists (select 1 from career_run as working where working.user_id = ${tables.careerRun.userId} and working.status = 'running' and working.id <> ${tables.careerRun.id} and working.lease_until > ${now})`,
				),
			)
			.orderBy(asc(tables.careerRun.createdAt))
			.limit(RUN_CLAIM_CANDIDATES)
			.for("update", { skipLocked: true });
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
				continue;
			}
			const [working] = await tx
				.select({ id: tables.careerRun.id })
				.from(tables.careerRun)
				.where(
					and(
						eq(tables.careerRun.userId, run.userId),
						eq(tables.careerRun.status, "running"),
						sql`${tables.careerRun.id} <> ${run.id}`,
						sql`${tables.careerRun.leaseUntil} > ${now}`,
					),
				)
				.limit(1);
			if (working) continue;
			const [claimed] = await tx
				.update(tables.careerRun)
				.set({
					status: "running",
					attempts: run.attempts + 1,
					lease: generateId(),
					leaseUntil: new Date(Date.now() + RUN_LEASE_MS),
					pauseReason: null,
					runAfter: null,
				})
				.where(eq(tables.careerRun.id, run.id))
				.returning();
			if (claimed) return claimed;
		}
		return null;
	});
}

/**
 * This worker still holds the run: its lease, still running, and not expired. Once the lease has run out, another
 * worker may already work the run or the owner's other run, so the old worker neither renews nor saves anything.
 */
const heldBy = (run: Run) =>
	and(
		eq(tables.careerRun.id, run.id),
		eq(tables.careerRun.lease, run.lease ?? ""),
		eq(tables.careerRun.status, "running"),
		gt(tables.careerRun.leaseUntil, new Date()),
	);

/** Runs `write` only while this worker still holds the run; once it's canceled, taken over or expired, nothing is saved. */
function whileHeld<T>(run: Run, write: (tx: DbOrTx) => Promise<T>) {
	return db.transaction(async (tx) => {
		const [held] = await tx.select({ id: tables.careerRun.id }).from(tables.careerRun).where(heldBy(run)).for("update");
		return held ? { value: await write(tx) } : null;
	});
}

// Postgres text can't hold a NUL byte; a provider's error message with one would fail the save.
const errorText = (error: unknown) =>
	(error instanceof Error && error.message ? error.message : "The step failed.")
		.replaceAll("\u0000", "")
		.slice(0, RUN_ERROR_CHARS);

/** Releases the run with its outcome; a no-op once the run is no longer this worker's. */
const release = (run: Run, values: Partial<typeof tables.careerRun.$inferInsert>) =>
	whileHeld(run, (tx) =>
		tx
			.update(tables.careerRun)
			.set({ lease: null, leaseUntil: null, ...values })
			.where(eq(tables.careerRun.id, run.id)),
	);

/**
 * Works one claimed run: its next step, or every unfinished step of its next group side by side, each saved as it
 * finishes. The lease is renewed on a heartbeat while they work. Then the run is released: queued for its next step,
 * paused, completed or failed.
 */
export async function workRun(run: Run, registry: ProcedureRegistry = procedures, stop?: AbortSignal) {
	const procedure = registry[run.procedure];
	if (!procedure) return release(run, { status: "failed", error: "This run's procedure no longer exists." });
	const steps = await stepsOf(db, run.id);
	const keys = steps.map((step) => step.key).join("\n");
	if (keys !== procedure.steps.map((step) => step.key).join("\n"))
		return release(run, { status: "failed", error: "The procedure changed since this run started." });

	// Steps still paused wait; if nothing else is left to work, the run is paused again without running anything.
	const next = nextWork(procedure, steps, waitingKeys(steps));
	if (next.kind !== "work") return settle(run, procedure, []);
	const runnable = next.keys;

	const lost = new AbortController();
	const signal = stop ? AbortSignal.any([lost.signal, stop]) : lost.signal;
	const heartbeat = setInterval(() => {
		void db
			.update(tables.careerRun)
			.set({ leaseUntil: new Date(Date.now() + RUN_LEASE_MS) })
			.where(heldBy(run))
			.returning({ id: tables.careerRun.id })
			.then((held) => {
				if (!held.length) lost.abort();
			})
			// A missed beat is retried on the next one; the lease outlasts several.
			.catch(() => {});
	}, RUN_HEARTBEAT_MS);
	heartbeat.unref();

	const byKey = new Map(steps.map((step) => [step.key, step]));
	// Every sibling ends before the heartbeat stops, even when one of them fails to save: the others keep the run.
	let settled: PromiseSettledResult<Outcome>[];
	try {
		settled = await Promise.allSettled(
			runnable.map((key) => workStep(run, procedure, byKey, key, { signal, lost: lost.signal, stop })),
		);
	} finally {
		clearInterval(heartbeat);
	}
	const broken = settled.find((result) => result.status === "rejected");
	// The run keeps its lease until it runs out; the next claim starts the unsaved step again.
	if (broken) throw broken.reason;
	const outcomes = settled.map((result) => (result as PromiseFulfilledResult<Outcome>).value);
	if (outcomes.includes("lost")) return null;
	return settle(run, procedure, outcomes);
}

type Signals = { signal: AbortSignal; lost: AbortSignal; stop: AbortSignal | undefined };

async function workStep(
	run: Run,
	procedure: NonNullable<ProcedureRegistry[string]>,
	steps: ReadonlyMap<string, Step>,
	key: string,
	{ signal, lost, stop }: Signals,
): Promise<Outcome> {
	const definition = procedure.steps.find((step) => step.key === key);
	const step = steps.get(key);
	if (!definition || !step) return "failed";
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

	const inputs = Object.fromEntries((definition.reads ?? []).map((read) => [read, steps.get(read)?.output ?? null]));
	try {
		const result = await definition.run({
			run: { id: run.id, userId: run.userId, applicationId: run.applicationId },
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
					.set({ status: "pending", attempts: step.attempts, pauseReason: toRunPause(result.pause, key) })
					.where(eq(tables.careerRunStep.id, step.id)),
			);
			return saved ? "paused" : "lost";
		}
		const output = toJson(result.output);
		const saved = await whileHeld(run, async (tx) => {
			const current = await stepsOf(tx, run.id);
			const stale = staleAfter(procedure, current, key, step.output, output);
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
			if (stale.length)
				await tx
					.update(tables.careerRunStep)
					// A new input: a reader that had failed gets its tries back.
					.set({ status: "stale", attempts: 0, error: null })
					.where(and(eq(tables.careerRunStep.runId, run.id), inArray(tables.careerRunStep.key, stale)));
		});
		return saved ? "done" : "lost";
	} catch (error) {
		if (lost.aborted) return "lost";
		// Stopped by a shutdown: the step starts again on the next claim, and the interrupted try doesn't count.
		const interrupted = Boolean(stop?.aborted);
		const failed = !interrupted && step.attempts + 1 >= RUN_STEP_ATTEMPTS;
		const saved = await whileHeld(run, (tx) =>
			tx
				.update(tables.careerRunStep)
				.set(
					interrupted
						? { status: "pending", attempts: step.attempts }
						: {
								status: failed ? "failed" : "pending",
								error: errorText(error),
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
 * Releases the run from what its steps say, read again from the database: queued while a step is left to work,
 * paused once every step left is waiting on a pause, completed or failed.
 */
async function settle(run: Run, procedure: NonNullable<ProcedureRegistry[string]>, outcomes: readonly Outcome[]) {
	const steps = await stepsOf(db, run.id);
	const now = new Date();
	const next = nextWork(procedure, steps, waitingKeys(steps, now));
	if (next.kind === "complete") return release(run, { status: "completed", error: null, pauseReason: null });
	if (next.kind === "failed") {
		const failed = steps.find((step) => next.keys.includes(step.key) && step.error);
		return release(run, { status: "failed", error: failed?.error ?? "A step failed.", pauseReason: null });
	}
	const pause =
		next.kind === "waiting"
			? runPauseOf(steps.flatMap((step) => (next.keys.includes(step.key) ? (waitingPause(step, now) ?? []) : [])))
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
	const run = await claimRun();
	if (!run) return false;
	await workRun(run, registry, stop);
	return true;
}

/**
 * The worker's loop: one run at a time, a pause when there's nothing to do. It ends after the current claim once
 * `stop` is aborted; a step still working sees the abort on its signal.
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
