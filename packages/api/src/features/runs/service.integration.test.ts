import type { StepContext } from "./procedure";
import type { ProcedureRegistry } from "./procedures";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { truncateCascade } from "../../test-database";
import { defineProcedure, needsInput, providerLimit } from "./procedure";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
// Short leases so a lease can expire, and a step outlast one, within a test.
vi.mock("./limits", () => ({
	RUN_STEP_ATTEMPTS: 3,
	RUN_LEASE_MS: 1_500,
	RUN_HEARTBEAT_MS: 200,
	RUN_WORKER_IDLE_MS: 20,
	RUN_RETRY_DELAY_MS: 0,
	RUN_CLAIM_CANDIDATES: 20,
	RUN_ERROR_CHARS: 200,
}));

function getDb() {
	if (!fixture.db) throw new Error("Database unavailable");
	return fixture.db;
}
const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

/** Calls per step key, and the context each call got. */
function recorder() {
	const calls: Record<string, StepContext[]> = {};
	return {
		calls,
		count: (key: string) => calls[key]?.length ?? 0,
		track: (key: string, context: StepContext) => {
			calls[key] = [...(calls[key] ?? []), context];
		},
	};
}

describe.skipIf(!databaseUrl)("step runner", () => {
	let service: typeof import("./service").runsService;
	let worker: typeof import("./worker");
	let admin: Pool;
	let pool: Pool;
	const schemaName = `atw_runs_${randomUUID().replaceAll("-", "")}`;

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${schemaName} -c statement_timeout=10000`,
		});
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		({ runsService: service } = await import("./service"));
		worker = await import("./worker");
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	beforeEach(async () => {
		await truncateCascade(pool, ["user"]);
		// Fresh usernames: deleting an account reserves its username for a while.
		const suffix = randomUUID().slice(0, 8);
		await getDb()
			.insert(tables.user)
			.values(
				["alice", "bob"].map((id) => ({
					id,
					name: `${id} Example`,
					email: `${id}@example.test`,
					username: `${id}-${suffix}`,
					displayUsername: `${id}-${suffix}`,
				})),
			);
		await getDb()
			.insert(tables.application)
			.values([
				{ id: "alice-app", userId: "alice", company: "Fictional", role: "Engineer" },
				{ id: "alice-other", userId: "alice", company: "Imaginary", role: "Engineer" },
				{ id: "bob-app", userId: "bob", company: "Fictional", role: "Engineer" },
			]);
	});

	const stepsOf = (runId: string) =>
		getDb()
			.select()
			.from(tables.careerRunStep)
			.where(eq(tables.careerRunStep.runId, runId))
			.orderBy(asc(tables.careerRunStep.position));
	const step = async (runId: string, key: string) => {
		const found = (await stepsOf(runId)).find((row) => row.key === key);
		if (!found) throw new Error(`No step ${key}`);
		return found;
	};
	const runOf = async (runId: string) => {
		const [run] = await getDb().select().from(tables.careerRun).where(eq(tables.careerRun.id, runId));
		if (!run) throw new Error("No run");
		return run;
	};
	/** Works claims until the run stops waiting for a worker. */
	async function drive(runId: string, registry: ProcedureRegistry, claims = 30) {
		for (let i = 0; i < claims; i++) {
			const run = await runOf(runId);
			if (run.status !== "queued" && run.status !== "running") return run;
			await worker.workNextRun(registry);
		}
		throw new Error("The run didn't settle");
	}
	async function until(check: () => Promise<boolean>, ms = 20_000) {
		const end = Date.now() + ms;
		while (!(await check())) {
			if (Date.now() > end) throw new Error("Timed out");
			await sleep(25);
		}
	}
	const conflict = (message: RegExp) =>
		expect.objectContaining({ code: "CONFLICT", message: expect.stringMatching(message) });

	it("continues at step 3 after the worker stops at step 2, without running steps 1 and 2 again", async () => {
		const seen = recorder();
		let stop = new AbortController();
		const fivesteps = defineProcedure({
			name: "five",
			steps: ["s1", "s2", "s3", "s4", "s5"].map((key, index) => ({
				key,
				...(index ? { reads: [`s${index}`] } : {}),
				run: async (context: StepContext) => {
					seen.track(key, context);
					if (key === "s2") stop.abort();
					return { output: { key, at: randomUUID() }, model: "stub-model", usage: { totalTokens: index + 1 } };
				},
			})),
		});
		const registry = { five: fivesteps };
		const { id } = await service.startRun({ userId: "alice", procedure: "five", applicationId: "alice-app" }, registry);

		await worker.runWorker(stop.signal, registry);
		expect((await stepsOf(id)).map((row) => row.status)).toEqual(["done", "done", "pending", "pending", "pending"]);
		expect((await runOf(id)).status).toBe("queued");
		const before = await stepsOf(id);

		stop = new AbortController();
		const restarted = worker.runWorker(stop.signal, registry);
		await until(async () => (await runOf(id)).status === "completed");
		stop.abort();
		await restarted;

		const after = await stepsOf(id);
		expect(after.map((row) => row.status)).toEqual(["done", "done", "done", "done", "done"]);
		expect(["s1", "s2", "s3", "s4", "s5"].map(seen.count)).toEqual([1, 1, 1, 1, 1]);
		for (const index of [0, 1]) {
			expect(after[index]?.output).toEqual(before[index]?.output);
			expect(after[index]?.finishedAt).toEqual(before[index]?.finishedAt);
		}
		expect(seen.calls.s3?.[0]?.inputs).toEqual({ s2: before[1]?.output });
		expect(after[2]).toMatchObject({ model: "stub-model", usage: { totalTokens: 3 } });
	});

	it("starts a step a shutdown interrupted again on the next claim, without counting the try", async () => {
		const seen = recorder();
		const stop = new AbortController();
		const slow = defineProcedure({
			name: "slow",
			steps: [
				{
					key: "wait",
					run: async (context) => {
						seen.track("wait", context);
						if (seen.count("wait") === 1) {
							stop.abort();
							throw new Error("aborted");
						}
						return { output: "ok" };
					},
				},
			],
		});
		const { id } = await service.startRun({ userId: "alice", procedure: "slow" }, { slow });
		await worker.runWorker(stop.signal, { slow });
		expect(await step(id, "wait")).toMatchObject({ status: "pending", attempts: 0, error: null });
		expect((await drive(id, { slow })).status).toBe("completed");
		expect(seen.count("wait")).toBe(2);
	});

	describe("a draft and a group of three reviews", () => {
		const seen = recorder();
		let draft = "first draft";
		let failing = new Set<string>();
		const review = (key: string) => ({
			key,
			reads: ["draft"],
			group: "reviews",
			run: async (context: StepContext) => {
				seen.track(key, context);
				if (failing.has(key)) throw new Error(`${key} provider error`);
				return { output: { review: key, of: context.inputs.draft } };
			},
		});
		const build = defineProcedure({
			name: "build",
			steps: [
				{
					key: "draft",
					run: async (context) => {
						seen.track("draft", context);
						return { output: { text: draft } };
					},
				},
				review("review-a"),
				review("review-b"),
				review("review-c"),
			],
		});
		const registry = { build };
		beforeEach(() => {
			for (const key of Object.keys(seen.calls)) delete seen.calls[key];
			draft = "first draft";
			failing = new Set(["review-b"]);
		});
		/** Puts a completed run back to redo its draft, as a later change upstream of it would. */
		async function redoDraft(runId: string) {
			await getDb()
				.update(tables.careerRunStep)
				.set({ status: "stale" })
				.where(and(eq(tables.careerRunStep.runId, runId), eq(tables.careerRunStep.key, "draft")));
			await getDb().update(tables.careerRun).set({ status: "queued" }).where(eq(tables.careerRun.id, runId));
		}

		it("retries only the failed review against the same draft, and a changed draft makes the reviews stale", async () => {
			const { id } = await service.startRun(
				{ userId: "alice", procedure: "build", applicationId: "alice-app" },
				registry,
			);
			const failed = await drive(id, registry);
			expect(failed).toMatchObject({ status: "failed", error: "review-b provider error", lease: null });
			expect((await stepsOf(id)).map((row) => [row.key, row.status])).toEqual([
				["draft", "done"],
				["review-a", "done"],
				["review-b", "failed"],
				["review-c", "done"],
			]);
			// Siblings run side by side in one claim; the failing one was tried three times.
			expect(["draft", "review-a", "review-b", "review-c"].map(seen.count)).toEqual([1, 1, 3, 1]);
			const saved = await stepsOf(id);

			failing.clear();
			await service.retryRun("alice", id, registry);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(["draft", "review-a", "review-b", "review-c"].map(seen.count)).toEqual([1, 1, 4, 1]);
			expect(seen.calls["review-b"]?.at(-1)?.inputs).toEqual({ draft: { text: "first draft" } });
			const retried = await stepsOf(id);
			for (const index of [0, 1, 3]) expect(retried[index]?.finishedAt).toEqual(saved[index]?.finishedAt);

			draft = "second draft";
			await redoDraft(id);
			await worker.workNextRun(registry);
			expect((await stepsOf(id)).map((row) => row.status)).toEqual(["done", "stale", "stale", "stale"]);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(["draft", "review-a", "review-b", "review-c"].map(seen.count)).toEqual([2, 2, 5, 2]);
			expect((await step(id, "review-a")).output).toEqual({ review: "review-a", of: { text: "second draft" } });
		});

		it("never marks the reviews stale when the draft is done again with the same output", async () => {
			failing.clear();
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect((await drive(id, registry)).status).toBe("completed");
			await redoDraft(id);
			await worker.workNextRun(registry);
			expect((await stepsOf(id)).map((row) => row.status)).toEqual(["done", "done", "done", "done"]);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(["draft", "review-a", "review-b", "review-c"].map(seen.count)).toEqual([2, 1, 1, 1]);
		});

		it("saves each finished sibling and runs only the unfinished ones on the next claim", async () => {
			failing = new Set(["review-b", "review-c"]);
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			await worker.workNextRun(registry);
			await worker.workNextRun(registry);
			expect((await stepsOf(id)).map((row) => [row.status, row.attempts])).toEqual([
				["done", 0],
				["done", 0],
				["pending", 1],
				["pending", 1],
			]);
			failing.delete("review-c");
			await worker.workNextRun(registry);
			expect(["review-a", "review-b", "review-c"].map(seen.count)).toEqual([1, 2, 2]);
			expect((await stepsOf(id)).map((row) => row.status)).toEqual(["done", "done", "pending", "done"]);
		});

		it("goes on with two of three reviews when the procedure says two are enough", async () => {
			const twoOfThree = { build: defineProcedure({ ...build, groups: { reviews: { needed: 2 } } }) };
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, twoOfThree);
			expect((await drive(id, twoOfThree)).status).toBe("completed");
			expect((await step(id, "review-b")).status).toBe("failed");
		});
	});

	it("pauses with a reason, holds no lease, and resumes at the same step with the input", async () => {
		const seen = recorder();
		const ask = defineProcedure({
			name: "ask",
			steps: [
				{
					key: "before",
					run: async (context) => {
						seen.track("before", context);
						return { output: "before" };
					},
				},
				{
					key: "ask",
					run: async (context) => {
						seen.track("ask", context);
						return context.input ? { output: context.input } : needsInput("the salary range");
					},
				},
				{
					key: "after",
					reads: ["ask"],
					run: async (context) => {
						seen.track("after", context);
						return { output: "after" };
					},
				},
			],
		});
		const registry = { ask };
		const { id } = await service.startRun({ userId: "alice", procedure: "ask", applicationId: "alice-app" }, registry);
		const paused = await drive(id, registry);
		expect(paused).toMatchObject({
			status: "paused",
			pauseReason: { kind: "needs-input", needs: "the salary range", step: "ask" },
			lease: null,
			leaseUntil: null,
		});
		expect((await service.getRun("alice", id)).pauseReason).toEqual(paused.pauseReason);
		expect(await step(id, "ask")).toMatchObject({ status: "pending", attempts: 0 });
		// Nothing to claim while it waits for the user.
		expect(await worker.workNextRun(registry)).toBe(false);
		await expect(service.resumeRun("bob", id, { min: 1 })).rejects.toMatchObject({ code: "NOT_FOUND" });

		await service.resumeRun("alice", id, { min: 100, max: 120 });
		expect((await drive(id, registry)).status).toBe("completed");
		expect(["before", "ask", "after"].map(seen.count)).toEqual([1, 2, 1]);
		expect(seen.calls.ask?.[1]?.input).toEqual({ min: 100, max: 120 });
		expect(seen.calls.after?.[0]?.inputs).toEqual({ ask: { min: 100, max: 120 } });
		await expect(service.resumeRun("alice", id)).rejects.toEqual(conflict(/Only a paused run/));
	});

	it("goes on by itself after a provider-limit pause's time has passed", async () => {
		let limited = true;
		const calls = vi.fn();
		const limit = defineProcedure({
			name: "limit",
			steps: [
				{
					key: "write",
					run: async () => {
						calls();
						if (!limited) return { output: "written" };
						limited = false;
						return providerLimit(new Date(Date.now() + 700));
					},
				},
			],
		});
		const registry = { limit };
		const { id } = await service.startRun({ userId: "alice", procedure: "limit" }, registry);
		const paused = await drive(id, registry);
		expect(paused).toMatchObject({
			status: "paused",
			pauseReason: { kind: "provider-limit", step: "write" },
			lease: null,
		});
		expect(paused.runAfter?.toISOString()).toBe(
			paused.pauseReason?.kind === "provider-limit" && paused.pauseReason.until,
		);
		expect(await worker.workNextRun(registry)).toBe(false);
		await sleep(800);
		expect(await worker.workNextRun(registry)).toBe(true);
		expect(await runOf(id)).toMatchObject({ status: "completed", pauseReason: null });
		expect(calls).toHaveBeenCalledTimes(2);
	});

	it("runs a group's steps side by side, and a sibling that pauses keeps the finished ones", async () => {
		const seen = recorder();
		let arrived = 0;
		const together = Promise.withResolvers<void>();
		const sibling = (key: string) => ({
			key,
			group: "checks",
			run: async (context: StepContext) => {
				seen.track(key, context);
				// Both siblings must be running at once for either to get past this.
				if (seen.count(key) === 1) {
					arrived += 1;
					if (arrived === 2) together.resolve();
					await together.promise;
				}
				return key === "ask" && !context.input ? needsInput("a contact name") : { output: key };
			},
		});
		const pair = defineProcedure({ name: "pair", steps: [sibling("check"), sibling("ask")] });
		const registry = { pair };
		const { id } = await service.startRun({ userId: "alice", procedure: "pair" }, registry);
		expect(await drive(id, registry)).toMatchObject({
			status: "paused",
			pauseReason: { kind: "needs-input", needs: "a contact name", step: "ask" },
		});
		expect((await stepsOf(id)).map((row) => [row.key, row.status])).toEqual([
			["check", "done"],
			["ask", "pending"],
		]);
		await service.resumeRun("alice", id, "Sam");
		expect((await drive(id, registry)).status).toBe("completed");
		expect([seen.count("check"), seen.count("ask")]).toEqual([1, 2]);
	});

	it("refuses a second active run for the same application", async () => {
		const one = defineProcedure({ name: "one", steps: [{ key: "only", run: async () => ({ output: 1 }) }] });
		const registry = { one };
		const first = await service.startRun({ userId: "alice", procedure: "one", applicationId: "alice-app" }, registry);
		await expect(
			service.startRun({ userId: "alice", procedure: "one", applicationId: "alice-app" }, registry),
		).rejects.toEqual(conflict(/already has a run in progress/));
		// Other applications, and runs without one, aren't held up.
		await service.startRun({ userId: "alice", procedure: "one", applicationId: "alice-other" }, registry);
		await service.startRun({ userId: "alice", procedure: "one" }, registry);
		await service.startRun({ userId: "alice", procedure: "one" }, registry);
		// Another account's application can't be used.
		await expect(
			service.startRun({ userId: "bob", procedure: "one", applicationId: "alice-app" }, registry),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		// Two at once: exactly one gets the application.
		await service.cancelRun("alice", first.id);
		const raced = await Promise.allSettled([
			service.startRun({ userId: "alice", procedure: "one", applicationId: "alice-app" }, registry),
			service.startRun({ userId: "alice", procedure: "one", applicationId: "alice-app" }, registry),
		]);
		expect(raced.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(raced.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(ORPCError);
	});

	it("refuses to retry a failed run while another run holds its application", async () => {
		const broken = defineProcedure({
			name: "broken",
			steps: [{ key: "only", run: async () => Promise.reject(new Error("always")) }],
		});
		const registry = { broken };
		const failed = await service.startRun(
			{ userId: "alice", procedure: "broken", applicationId: "alice-app" },
			registry,
		);
		expect((await drive(failed.id, registry)).status).toBe("failed");
		await service.startRun({ userId: "alice", procedure: "broken", applicationId: "alice-app" }, registry);
		await expect(service.retryRun("alice", failed.id, registry)).rejects.toEqual(conflict(/already has a run/));
		expect((await runOf(failed.id)).status).toBe("failed");
	});

	it("lets another worker take a run whose lease expired, and keeps a long step's run on the heartbeat", async () => {
		const seen = recorder();
		const long = defineProcedure({
			name: "long",
			steps: [
				{
					key: "first",
					run: async (context) => {
						seen.track("first", context);
						return { output: "first" };
					},
				},
				{
					key: "long",
					run: async (context) => {
						seen.track("long", context);
						await sleep(4_000);
						return { output: "long" };
					},
				},
			],
		});
		const registry = { long };
		// No chat thread and no application: a run stands on its own.
		const { id } = await service.startRun({ userId: "alice", procedure: "long" }, registry);
		expect(await worker.workNextRun(registry)).toBe(true);

		// Worker A claims the long step, marks it started, and dies.
		const dead = await worker.claimRun();
		expect(dead?.id).toBe(id);
		await getDb()
			.update(tables.careerRunStep)
			.set({ status: "running", attempts: 1, startedAt: new Date() })
			.where(and(eq(tables.careerRunStep.runId, id), eq(tables.careerRunStep.key, "long")));
		expect(await worker.claimRun()).toBeNull();
		await until(async () => ((await runOf(id)).leaseUntil?.getTime() ?? 0) < Date.now());

		// Worker B takes it over and runs the step from its beginning, longer than one lease.
		const taken = worker.workNextRun(registry);
		await until(async () => seen.count("long") === 1);
		const claimed = await runOf(id);
		expect(claimed).toMatchObject({ status: "running", attempts: 3 });
		expect(claimed.lease).not.toBe(dead?.lease);
		const firstLeaseEnd = claimed.leaseUntil?.getTime() ?? 0;
		// A third worker keeps trying while the step outlasts the first lease; the heartbeat keeps the run with B.
		await until(async () => Date.now() > firstLeaseEnd + 500, 10_000);
		expect(await worker.claimRun()).toBeNull();
		expect((await runOf(id)).leaseUntil?.getTime()).toBeGreaterThan(firstLeaseEnd);
		await taken;

		expect(await runOf(id)).toMatchObject({ status: "completed", lease: null });
		expect(seen.count("first")).toBe(1);
		expect(seen.count("long")).toBe(1);
		expect(await step(id, "long")).toMatchObject({ status: "done", output: "long", attempts: 0 });
	}, 30_000);

	it("keeps renewing the lease for a group's other steps when one step's save fails", async () => {
		const client = getDb();
		const transaction = client.transaction.bind(client);
		let breakNext = false;
		const spy = vi.spyOn(client, "transaction").mockImplementation(((...args: Parameters<typeof transaction>) => {
			if (!breakNext) return transaction(...args);
			breakNext = false;
			return Promise.reject(new Error("connection lost"));
		}) as typeof transaction);
		const calls = { slow: 0, quick: 0 };
		const pair = defineProcedure({
			name: "pair",
			steps: [
				{
					key: "slow",
					group: "g",
					run: async () => {
						calls.slow += 1;
						await sleep(4_000);
						return { output: "slow" };
					},
				},
				{
					key: "quick",
					group: "g",
					run: async () => {
						calls.quick += 1;
						if (calls.quick > 1) return { output: "quick" };
						// The save of this step's error is the write that fails.
						breakNext = true;
						throw new Error("provider error");
					},
				},
			],
		});
		const registry = { pair };
		const { id } = await service.startRun({ userId: "alice", procedure: "pair" }, registry);
		try {
			const working = worker.workNextRun(registry);
			await until(async () => calls.quick === 1 && !breakNext);
			const leaseEnd = (await runOf(id)).leaseUntil?.getTime() ?? 0;
			await until(async () => Date.now() > leaseEnd + 500, 10_000);
			// The slow step is still working past the lease it had when its sibling broke: nobody else may take the run.
			expect(await worker.claimRun()).toBeNull();
			await expect(working).rejects.toThrow("connection lost");
		} finally {
			spy.mockRestore();
		}
		expect(await step(id, "slow")).toMatchObject({ status: "done", output: "slow" });
		expect(await step(id, "quick")).toMatchObject({ status: "running" });

		// Once the lease runs out, the next claim starts only the unsaved step again.
		await until(async () => ((await runOf(id)).leaseUntil?.getTime() ?? 0) < Date.now());
		expect((await drive(id, registry)).status).toBe("completed");
		expect(calls).toEqual({ slow: 1, quick: 2 });
	}, 30_000);

	it("fails a step whose workers keep dying once its tries are used up", async () => {
		const calls = vi.fn();
		const crash = defineProcedure({
			name: "crash",
			steps: [
				{
					key: "only",
					run: async () => {
						calls();
						return { output: 1 };
					},
				},
			],
		});
		const { id } = await service.startRun({ userId: "alice", procedure: "crash" }, { crash });
		await getDb()
			.update(tables.careerRunStep)
			.set({ status: "running", attempts: 3 })
			.where(eq(tables.careerRunStep.runId, id));
		expect((await drive(id, { crash })).status).toBe("failed");
		expect(await step(id, "only")).toMatchObject({
			status: "failed",
			error: "The worker stopped while running this step.",
		});
		expect(calls).not.toHaveBeenCalled();
	});

	it("works one run per account at a time, and other accounts' runs meanwhile", async () => {
		const one = defineProcedure({ name: "one", steps: [{ key: "only", run: async () => ({ output: 1 }) }] });
		const registry = { one };
		const first = await service.startRun({ userId: "alice", procedure: "one" }, registry);
		await service.startRun({ userId: "alice", procedure: "one" }, registry);
		const bobs = await service.startRun({ userId: "bob", procedure: "one" }, registry);
		expect((await worker.claimRun())?.id).toBe(first.id);
		expect((await worker.claimRun())?.id).toBe(bobs.id);
		expect(await worker.claimRun()).toBeNull();
	});

	it("drops a canceled run's late results, and checks the account on every call", async () => {
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const late = defineProcedure({
			name: "late",
			steps: [
				{
					key: "slow",
					run: async () => {
						started.resolve();
						await gate.promise;
						return { output: "late" };
					},
				},
			],
		});
		const registry = { late };
		const { id } = await service.startRun({ userId: "alice", procedure: "late", applicationId: "alice-app" }, registry);
		const working = worker.workNextRun(registry);
		await started.promise;

		for (const call of [
			() => service.getRun("bob", id),
			() => service.cancelRun("bob", id),
			() => service.retryRun("bob", id, registry),
			() => service.resumeRun("bob", id),
		])
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });

		await service.cancelRun("alice", id);
		gate.resolve();
		await working;
		expect(await runOf(id)).toMatchObject({ status: "canceled", lease: null });
		expect(await step(id, "slow")).toMatchObject({ status: "pending", output: null });
		await expect(service.cancelRun("alice", id)).rejects.toEqual(conflict(/already finished/));
		await expect(service.retryRun("alice", id, registry)).rejects.toEqual(conflict(/Only a failed run/));
	});

	it("deletes runs and their steps with their application and with their account", async () => {
		const one = defineProcedure({ name: "one", steps: [{ key: "only", run: async () => ({ output: 1 }) }] });
		const registry = { one };
		const withApp = await service.startRun({ userId: "alice", procedure: "one", applicationId: "alice-app" }, registry);
		const bobs = await service.startRun({ userId: "bob", procedure: "one" }, registry);
		await getDb().delete(tables.application).where(eq(tables.application.id, "alice-app"));
		await getDb().delete(tables.user).where(eq(tables.user.id, "bob"));
		expect(await getDb().select().from(tables.careerRun)).toEqual([]);
		expect((await stepsOf(withApp.id)).length + (await stepsOf(bobs.id)).length).toBe(0);
	});

	it("fails a run whose procedure is gone, and refuses to start an unknown one", async () => {
		const one = defineProcedure({ name: "one", steps: [{ key: "only", run: async () => ({ output: 1 }) }] });
		const { id } = await service.startRun({ userId: "alice", procedure: "one" }, { one });
		expect((await drive(id, {})).error).toBe("This run's procedure no longer exists.");
		await expect(service.startRun({ userId: "alice", procedure: "missing" }, { one })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});
});
