import type { StepContext, StepResult } from "./procedure";
import type { ProcedureRegistry } from "./procedures";
import type { RunFailureCode, RunFailureValues, RunSummary } from "@reactive-resume/schema/runs";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { RUN_FAILURE_CODES, runSummarySchema } from "@reactive-resume/schema/runs";
import { runsDto } from "../../dto/runs";
import { truncateCascade } from "../../test-database";
import { RESUME_PACKAGE } from "../build/procedure";
import { INTERVIEW_PREP } from "../interview-prep/procedure";
import { ROLE_SEARCH } from "../search/procedure";
import { defineProcedure, needsInput, OVERRIDES_UNREADABLE, providerLimit, StepFailed } from "./procedure";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
// Short leases so a lease can expire, and a step outlast one, within a test. Tests never wait on these by sleeping:
// they wait for the state they need, judging leases by the database's clock as the code does.
vi.mock("./limits", () => ({
	RUN_STEP_ATTEMPTS: 3,
	RUN_LEASE_MS: 3_000,
	RUN_HEARTBEAT_MS: 200,
	RUN_WORKER_IDLE_MS: 20,
	RUN_RETRY_DELAY_MS: 0,
	RUN_CLAIM_CANDIDATES: 20,
	RUN_ERROR_CHARS: 200,
	RUNS_FOR_APPLICATION_MAX: 50,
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
	/** Waits for a state, not for a time; `ms` only bounds a test that hangs (on the real clock, even under `appClock`). */
	async function until(check: () => boolean | Promise<boolean>, ms = 30_000) {
		const end = performance.now() + ms;
		while (!(await check())) {
			if (performance.now() > end) throw new Error("Timed out");
			await sleep(25);
		}
	}
	/** The database's clock is past `moment`: leases are judged by it, as in the code. */
	async function dbPast(moment: Date | null | undefined) {
		const at = (moment ?? new Date(0)).toISOString();
		const { rows } = await getDb().execute<{ past: boolean }>(
			sql`select clock_timestamp() > ${at}::timestamptz as past`,
		);
		return Boolean(rows[0]?.past);
	}
	/** The run's lease is over by the database's clock. */
	async function leaseOver(runId: string) {
		const { rows } = await getDb().execute<{ over: boolean }>(
			sql`select lease_until <= clock_timestamp() as over from career_run where id = ${runId}`,
		);
		return Boolean(rows[0]?.over);
	}
	/** Runs being worked: running with a lease that isn't over by the database's clock. */
	async function liveRunIds() {
		const { rows } = await getDb().execute<{ id: string }>(
			sql`select id from career_run where status = 'running' and lease_until > clock_timestamp() order by id`,
		);
		return rows.map((row) => row.id);
	}
	/** A connection is waiting for a row lock on this suite's `career_run`: a worker write is blocked. */
	async function writerBlocked() {
		const { rows } = await getDb().execute<{ blocked: boolean }>(sql`select exists (
			select 1 from pg_locks tuple join pg_locks waiting on waiting.pid = tuple.pid and not waiting.granted
			where tuple.locktype = 'tuple' and tuple.relation = 'career_run'::regclass
		) as blocked`);
		return Boolean(rows[0]?.blocked);
	}
	/**
	 * Puts the server's clock, which wake times (provider limits, retries) are judged by, under the test's control: it
	 * runs on from now, and `passTo` moves it just past a moment, so a deadline far ahead is reached exactly, without
	 * waiting for it. Leases stay on the database's clock.
	 */
	function appClock() {
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		return { passTo: (moment: Date) => vi.setSystemTime(moment.getTime() + 1) };
	}
	afterEach(() => {
		vi.useRealTimers();
	});
	/**
	 * Another worker's claim, once it gets one. A claim skips an owner whose lock is held for a moment (a heartbeat or a
	 * save), so a single try can find nothing; this waits until the claim succeeds.
	 */
	async function claimWhenFree() {
		const claimed: { run: Awaited<ReturnType<typeof worker.claimRun>> } = { run: null };
		await until(async () => (claimed.run = await worker.claimRun()) !== null);
		return claimed.run;
	}
	/** Ends the run's lease now by the database's clock, as if its worker had stalled past it. */
	const expire = (runId: string) =>
		getDb()
			.update(tables.careerRun)
			.set({ leaseUntil: sql`clock_timestamp() - interval '1 second'` })
			.where(eq(tables.careerRun.id, runId));
	/** A heartbeat's write (the worker's `renewLease`), which runs on its own timer, so tests can leave it out. */
	const isHeartbeat = () => Boolean(new Error("where from").stack?.includes("renewLease"));
	/**
	 * Makes the worker's database transaction numbered `nth` from now fail, as a crash or an outage there would.
	 * Heartbeats are not counted (nor broken): they run on a timer and land anywhere in the order on a busy machine.
	 */
	function breakTransaction(nth: number) {
		const client = getDb();
		const transaction = client.transaction.bind(client);
		let count = 0;
		return vi.spyOn(client, "transaction").mockImplementation(((...args: Parameters<typeof transaction>) => {
			if (isHeartbeat()) return transaction(...args);
			count += 1;
			return count === nth ? Promise.reject(new Error("connection lost")) : transaction(...args);
		}) as typeof transaction);
	}
	/**
	 * Puts a finished run back to do one step again, keeping that step's saved output: it stands in for a "do this step
	 * again" action, which doesn't exist yet. A real reset after an upstream change also clears the output.
	 */
	async function redo(runId: string, key: string) {
		await getDb()
			.update(tables.careerRunStep)
			.set({ status: "stale" })
			.where(and(eq(tables.careerRunStep.runId, runId), eq(tables.careerRunStep.key, key)));
		await getDb().update(tables.careerRun).set({ status: "queued" }).where(eq(tables.careerRun.id, runId));
	}
	const conflict = (message: RegExp) =>
		expect.objectContaining({ code: "CONFLICT", message: expect.stringMatching(message) });

	it("keeps the claim private and refuses another owner inside a step transaction", async () => {
		const procedure = defineProcedure({
			name: "private-claim",
			steps: [
				{
					key: "check",
					run: async (context) => {
						const { lockRun } = context;
						if (!lockRun) throw new Error("Missing run guard");
						const { db } = await import("@reactive-resume/db/client");
						await expect(db.transaction((tx) => lockRun(tx, "bob"))).rejects.toMatchObject({ code: "CONFLICT" });
						return { output: JSON.parse(JSON.stringify(context)) };
					},
				},
			],
		});
		const registry = { [procedure.name]: procedure };
		const { id } = await service.startRun(
			{ userId: "alice", applicationId: "alice-app", procedure: procedure.name },
			registry,
		);
		const claimed = await worker.claimRun();
		if (!claimed?.lease) throw new Error("No claim");
		const detail = runsDto.get.output.parse(await service.getRun("alice", id));
		const list = runsDto.forApplication.output.parse(await service.forApplication("alice", "alice-app"));
		expect(JSON.stringify([detail, list]).includes(claimed.lease)).toBe(false);
		await worker.workRun(claimed, registry);
		expect((await runOf(id)).status).toBe("completed");
		expect(JSON.stringify(await stepsOf(id)).includes(claimed.lease)).toBe(false);
	});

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
			await redo(id, "draft");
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
			await redo(id, "draft");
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

	describe("a reader, when its input changes", () => {
		it("reopens a review that failed under two of three, with fresh tries for the new draft", async () => {
			const seen = recorder();
			let draft = "first";
			let failing = true;
			const review = (key: string) => ({
				key,
				reads: ["draft"],
				group: "reviews",
				run: async (context: StepContext) => {
					seen.track(key, context);
					if (key === "review-b" && failing) throw new Error("review-b provider error");
					return { output: { key, of: context.inputs.draft } };
				},
			});
			const registry = {
				build: defineProcedure({
					name: "build",
					steps: [
						{ key: "draft", run: async () => ({ output: draft }) },
						review("review-a"),
						review("review-b"),
						review("review-c"),
					],
					groups: { reviews: { needed: 2 } },
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(await step(id, "review-b")).toMatchObject({ status: "failed", attempts: 3 });

			draft = "second";
			failing = false;
			await redo(id, "draft");
			await worker.workNextRun(registry);
			expect((await stepsOf(id)).map((row) => [row.key, row.status, row.attempts, row.error])).toEqual([
				["draft", "done", 0, null],
				["review-a", "stale", 0, null],
				["review-b", "stale", 0, null],
				["review-c", "stale", 0, null],
			]);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(await step(id, "review-b")).toMatchObject({ status: "done", output: { key: "review-b", of: "second" } });
		});

		it("reopens a single failed step that reads it, with fresh tries", async () => {
			let source = "first";
			const reads = vi.fn();
			const registry = {
				chain: defineProcedure({
					name: "chain",
					steps: [
						{ key: "source", run: async () => ({ output: source }) },
						{
							key: "reader",
							reads: ["source"],
							run: async (context) => {
								reads(context.inputs.source);
								if (context.inputs.source === "first") throw new Error("can't use the first source");
								return { output: "read" };
							},
						},
					],
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "chain" }, registry);
			expect((await drive(id, registry)).status).toBe("failed");
			expect(reads).toHaveBeenCalledTimes(3);

			source = "second";
			await redo(id, "source");
			await worker.workNextRun(registry);
			expect(await step(id, "reader")).toMatchObject({ status: "stale", attempts: 0, error: null });
			expect((await drive(id, registry)).status).toBe("completed");
			expect(reads).toHaveBeenLastCalledWith("second");
		});
	});

	describe("a reader that paused, was left running or had thrown, when its input changes", () => {
		it("drops a review's needs-input pause from the old draft and runs it against the new one", async () => {
			const seen = recorder();
			let draft = "first";
			const review = (key: string) => ({
				key,
				reads: ["draft"],
				group: "reviews",
				run: async (context: StepContext) => {
					seen.track(key, context);
					if (key === "review-b" && context.inputs.draft === "first") return needsInput("which tone");
					return { output: { key, of: context.inputs.draft } };
				},
			});
			const registry = {
				build: defineProcedure({
					name: "build",
					steps: [{ key: "draft", run: async () => ({ output: draft }) }, review("review-a"), review("review-b")],
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect(await drive(id, registry)).toMatchObject({ status: "paused", pauseReason: { step: "review-b" } });

			draft = "second";
			await redo(id, "draft");
			await worker.workNextRun(registry);
			expect((await stepsOf(id)).map((row) => [row.key, row.status, row.pauseReason])).toEqual([
				["draft", "done", null],
				["review-a", "stale", null],
				["review-b", "stale", null],
			]);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(await step(id, "review-b")).toMatchObject({ output: { key: "review-b", of: "second" } });
		});

		it.each([
			[
				"paused for a provider limit",
				{
					status: "pending",
					startedAt: new Date(),
					pauseReason: { kind: "provider-limit", until: "2099-01-01T00:00:00.000Z", step: "reader" },
				},
			],
			["left running by a dead worker", { status: "running", attempts: 2 }],
			[
				"pending after a throw",
				{ status: "pending", startedAt: new Date(), attempts: 1, error: "can't use the first source" },
			],
		] as const)("resets a single reader %s and runs it against the new output", async (_, state) => {
			let source = "first";
			const reads = vi.fn();
			const registry = {
				chain: defineProcedure({
					name: "chain",
					steps: [
						{ key: "source", run: async () => ({ output: source }) },
						{
							key: "reader",
							reads: ["source"],
							run: async (context) => {
								reads(context.inputs.source);
								return { output: `read ${String(context.inputs.source)}` };
							},
						},
					],
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "chain" }, registry);
			await worker.workNextRun(registry);
			// The reader as the old source left it.
			await getDb()
				.update(tables.careerRunStep)
				.set(state)
				.where(and(eq(tables.careerRunStep.runId, id), eq(tables.careerRunStep.key, "reader")));

			source = "second";
			await redo(id, "source");
			await worker.workNextRun(registry);
			expect(await step(id, "reader")).toMatchObject({ status: "stale", attempts: 0, error: null, pauseReason: null });
			expect((await drive(id, registry)).status).toBe("completed");
			expect(reads.mock.calls).toEqual([["second"]]);
		});
	});

	describe("nothing old survives a change", () => {
		/** A draft, three reviews of it (two of three needed) and a summary of the reviews. */
		const buildRun = (behave: {
			draft: () => string;
			review: (key: string, draft: unknown, call: number) => StepResult;
		}) => {
			const seen = recorder();
			const review = (key: string) => ({
				key,
				reads: ["draft"],
				group: "reviews",
				run: async (context: StepContext) => {
					seen.track(key, context);
					return behave.review(key, context.inputs.draft, seen.count(key));
				},
			});
			const procedure = defineProcedure({
				name: "build",
				steps: [
					{ key: "draft", run: async () => ({ output: behave.draft() }) },
					review("review-a"),
					review("review-b"),
					review("review-c"),
					{
						key: "summary",
						reads: ["review-a", "review-b", "review-c"],
						run: async (context: StepContext) => {
							seen.track("summary", context);
							return { output: Object.values(context.inputs).filter(Boolean).length };
						},
					},
				],
				groups: { reviews: { needed: 2 } },
			});
			return { seen, registry: { build: procedure } };
		};

		it("never hands the summary a review of the old draft when that review fails on the new one (a group's leftover output)", async () => {
			let draft = "v1";
			const { seen, registry } = buildRun({
				draft: () => draft,
				review: (key, of) => {
					if (key === "review-c" && of === "v2") throw new Error("review-c failed");
					return { output: `${key} of ${String(of)}` };
				},
			});
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect((await drive(id, registry)).status).toBe("completed");

			draft = "v2";
			await redo(id, "draft");
			expect((await drive(id, registry)).status).toBe("completed");
			// The reset cleared review-c's old review; it failed on the new draft, so it has none.
			expect(await step(id, "review-c")).toMatchObject({ status: "failed", output: null });
			expect(seen.calls.summary?.at(-1)?.inputs).toEqual({
				"review-a": "review-a of v2",
				"review-b": "review-b of v2",
				"review-c": null,
			});
			const shown = await service.getRun("alice", id);
			expect(shown.steps.map((row) => [row.key, row.output])).toEqual([
				["draft", "v2"],
				["review-a", "review-a of v2"],
				["review-b", "review-b of v2"],
				["review-c", null],
				["summary", 2],
			]);
		});

		it("asks a just-resumed step again when an earlier step's output changes before it runs (a saved approval)", async () => {
			const clock = appClock();
			const deadline = new Date(Date.now() + 60_000);
			const seen = recorder();
			const review = (key: string) => ({
				key,
				group: "reviews",
				run: async (context: StepContext) => {
					seen.track(key, context);
					return key === "review-c" && seen.count(key) === 1 ? providerLimit(deadline) : { output: `${key} done` };
				},
			});
			const registry = {
				approve: defineProcedure({
					name: "approve",
					steps: [
						review("review-a"),
						review("review-b"),
						review("review-c"),
						{
							key: "approve",
							reads: ["review-a", "review-b", "review-c"],
							run: async (context: StepContext) => {
								seen.track("approve", context);
								return context.input ? { output: context.input } : needsInput("approval of the reviews");
							},
						},
					],
					groups: { reviews: { needed: 2 } },
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "approve" }, registry);
			expect(await drive(id, registry)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "needs-input", step: "approve" },
				runAfter: deadline,
			});
			expect(seen.calls.approve?.[0]?.inputs["review-c"]).toBeNull();

			// The user approves just as review-c becomes due; review-c runs first and brings a review.
			await service.resumeRun("alice", id, "approved");
			expect(await step(id, "approve")).toMatchObject({ status: "pending", input: "approved", pauseReason: null });
			clock.passTo(deadline);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect(seen.count("review-c")).toBe(2);
			expect(await step(id, "approve")).toMatchObject({
				status: "stale",
				input: null,
				pauseReason: null,
				output: null,
			});

			// The approval was for the reviews without review-c: it's asked for again, with all three.
			expect(await drive(id, registry)).toMatchObject({ status: "paused", pauseReason: { step: "approve" } });
			expect(seen.calls.approve?.at(-1)?.input).toBeNull();
			expect(seen.calls.approve?.at(-1)?.inputs["review-c"]).toBe("review-c done");
			await service.resumeRun("alice", id, "approved again");
			expect((await drive(id, registry)).status).toBe("completed");
			expect((await step(id, "approve")).output).toBe("approved again");
		});

		it("resets later steps that don't read the changed step too, and a reset keeps nothing", async () => {
			let source = "first";
			const tail = vi.fn();
			const registry = {
				chain: defineProcedure({
					name: "chain",
					steps: [
						{ key: "source", run: async () => ({ output: source }) },
						{
							key: "middle",
							reads: ["source"],
							run: async (context) => ({ output: `read ${String(context.inputs.source)}` }),
						},
						{
							key: "tail",
							run: async () => {
								tail();
								return { output: "tail", model: "stub-model", usage: { totalTokens: 7 } };
							},
						},
					],
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "chain" }, registry);
			expect((await drive(id, registry)).status).toBe("completed");
			// Something the tail kept from before: a resume input.
			await getDb()
				.update(tables.careerRunStep)
				.set({ input: "kept" })
				.where(and(eq(tables.careerRunStep.runId, id), eq(tables.careerRunStep.key, "tail")));

			source = "second";
			await redo(id, "source");
			await worker.workNextRun(registry);
			for (const key of ["middle", "tail"])
				expect(await step(id, key)).toMatchObject({
					status: "stale",
					output: null,
					model: null,
					usage: null,
					error: null,
					attempts: 0,
					pauseReason: null,
					input: null,
					startedAt: null,
					finishedAt: null,
				});
			expect((await service.getRun("alice", id)).steps[2]).toMatchObject({ startedAt: null, finishedAt: null });

			// A second change before they run again: still started by their stale status, they're reset again.
			await getDb()
				.update(tables.careerRunStep)
				.set({ input: "kept again" })
				.where(and(eq(tables.careerRunStep.runId, id), eq(tables.careerRunStep.key, "tail")));
			source = "third";
			await redo(id, "source");
			await worker.workNextRun(registry);
			expect(await step(id, "tail")).toMatchObject({ status: "stale", input: null, startedAt: null });
			expect((await drive(id, registry)).status).toBe("completed");
			expect(tail).toHaveBeenCalledTimes(2);
			expect((await step(id, "middle")).output).toBe("read third");
		});

		it("shows in getRun only the outputs of steps that are done", async () => {
			const { registry } = buildRun({
				draft: () => "v1",
				review: (key, of) => ({ output: `${key} of ${String(of)}` }),
			});
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect((await drive(id, registry)).status).toBe("completed");
			await redo(id, "draft");
			const shown = await service.getRun("alice", id);
			expect(await step(id, "draft")).toMatchObject({ status: "stale", output: "v1" });
			expect(shown.steps.map((row) => row.output)).toEqual([
				null,
				"review-a of v1",
				"review-b of v1",
				"review-c of v1",
				3,
			]);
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

	it("never hands a step the answer to its earlier question when it asks again", async () => {
		const seen = recorder();
		const registry = {
			twice: defineProcedure({
				name: "twice",
				steps: [
					{
						key: "ask",
						run: async (context: StepContext) => {
							seen.track("ask", context);
							const call = seen.count("ask");
							if (call === 1) return needsInput("the salary range");
							if (call === 2) return needsInput("the location");
							return { output: context.input ?? "no location given" };
						},
					},
				],
			}),
		};
		const { id } = await service.startRun({ userId: "alice", procedure: "twice" }, registry);
		expect(await drive(id, registry)).toMatchObject({ status: "paused" });
		await service.resumeRun("alice", id, { min: 100 });
		expect(await drive(id, registry)).toMatchObject({ pauseReason: { needs: "the location" } });
		expect(await step(id, "ask")).toMatchObject({ input: null });
		// Resumed without an answer this time: the step gets none, not the salary range.
		await service.resumeRun("alice", id);
		expect((await drive(id, registry)).status).toBe("completed");
		expect(seen.calls.ask?.map((call) => call.input)).toEqual([null, { min: 100 }, null]);
		expect((await step(id, "ask")).output).toBe("no location given");
	});

	it("keeps the answer through a provider-limit pause that follows it", async () => {
		const clock = appClock();
		const deadline = new Date(Date.now() + 60_000);
		const seen = recorder();
		const registry = {
			limit: defineProcedure({
				name: "limit",
				steps: [
					{
						key: "ask",
						run: async (context: StepContext) => {
							seen.track("ask", context);
							const call = seen.count("ask");
							if (call === 1) return needsInput("a name");
							if (call === 2) return providerLimit(deadline);
							return { output: context.input };
						},
					},
				],
			}),
		};
		const { id } = await service.startRun({ userId: "alice", procedure: "limit" }, registry);
		await drive(id, registry);
		await service.resumeRun("alice", id, "Sam");
		expect(await drive(id, registry)).toMatchObject({ pauseReason: { kind: "provider-limit" } });
		clock.passTo(deadline);
		expect(await worker.workNextRun(registry)).toBe(true);
		expect((await step(id, "ask")).output).toBe("Sam");
	});

	it("goes on by itself after a provider-limit pause's time has passed", async () => {
		const clock = appClock();
		const deadline = new Date(Date.now() + 60_000);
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
						return providerLimit(deadline);
					},
				},
			],
		});
		const registry = { limit };
		const { id } = await service.startRun({ userId: "alice", procedure: "limit" }, registry);
		const paused = await drive(id, registry);
		expect(paused.runAfter).toEqual(deadline);
		expect(paused).toMatchObject({
			status: "paused",
			pauseReason: { kind: "provider-limit", step: "write" },
			lease: null,
		});
		expect(paused.runAfter?.toISOString()).toBe(
			paused.pauseReason?.kind === "provider-limit" && paused.pauseReason.until,
		);
		expect(await worker.workNextRun(registry)).toBe(false);
		clock.passTo(deadline);
		expect(await worker.workNextRun(registry)).toBe(true);
		expect(await runOf(id)).toMatchObject({ status: "completed", pauseReason: null });
		expect(calls).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ step: "review_1", by: "hand", asked: ["3-B"] },
		{ step: "review_2", by: "hand", asked: ["4-B"] },
		{ step: "review_1", by: "itself", asked: [] },
		{ step: "triage_1", by: "hand", asked: [] },
	])(
		"lets only the paused round's limited reviewers be asked now: $step, resumed by $by",
		async ({ step, by, asked }) => {
			const clock = appClock();
			const deadline = new Date(Date.now() + 60_000);
			let paused = false;
			const registry = {
				[RESUME_PACKAGE]: defineProcedure({
					name: RESUME_PACKAGE,
					steps: ["setup", "review_1", "triage_1", "review_2"].map((key) => ({
						key,
						run: async () => {
							if (key !== step || paused) return { output: { firstReviewRound: 3 } };
							paused = true;
							return providerLimit(deadline);
						},
					})),
				}),
			};
			const { id } = await service.startRun(
				{ userId: "alice", procedure: RESUME_PACKAGE, applicationId: "alice-app" },
				registry,
			);
			await drive(id, registry);
			const review = tables.careerBuildReview;
			const later = new Date(Date.now() + 3_600_000);
			const since = new Date(Date.now() - 3_600_000);
			await getDb()
				.insert(review)
				.values(
					[2, 3, 4].flatMap((round) =>
						(["ran", "limited", "failed"] as const).map((status, n) => ({
							userId: "alice",
							runId: id,
							round,
							letter: "ABC".charAt(n),
							model: "made-up",
							independent: true,
							status,
							pdfSha256: "made-up",
							limitedUntil: later,
							limitedSince: since,
							failures: n,
						})),
					),
				);
			const before = Date.now();
			if (by === "hand") await service.resumeRun("alice", id);
			else clock.passTo(deadline);
			expect((await drive(id, registry)).status).toBe(by === "hand" ? "completed" : "paused");
			if (by === "itself") expect(await worker.workNextRun(registry)).toBe(true);
			const rows = await getDb().select().from(review).where(eq(review.runId, id));
			const changed = rows.filter((row) => row.limitedUntil?.getTime() !== later.getTime());
			expect(changed.map((row) => `${row.round}-${row.letter}`)).toEqual(asked);
			for (const row of changed) {
				expect(row.limitedUntil?.getTime()).toBeGreaterThanOrEqual(before);
				expect(row.limitedUntil?.getTime()).toBeLessThanOrEqual(Date.now());
			}
			expect(rows.every((row) => row.limitedSince?.getTime() === since.getTime())).toBe(true);
			expect(rows.map((row) => row.failures).sort()).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2]);
		},
	);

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

	describe("a worker whose lease ran out", () => {
		const one = (run: (context: StepContext) => Promise<StepResult>) =>
			defineProcedure({ name: "one", steps: [{ key: "only", run }] });

		it.each([
			["an output", async () => ({ output: "late" })],
			["a needs-input pause", async () => needsInput("a name")],
			["a provider-limit pause", async () => providerLimit(new Date(Date.now() + 60_000))],
			["a throw", async () => Promise.reject(new Error("late failure"))],
		] as const)("saves nothing when its step ends with %s after another worker took the run", async (_, end) => {
			const taken: { run: Awaited<ReturnType<typeof worker.claimRun>> } = { run: null };
			const registry = {
				one: one(async () => {
					await expire(id);
					taken.run = await claimWhenFree();
					return end();
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			await worker.workNextRun(registry);
			expect(taken.run).toMatchObject({ id, status: "running" });
			// The step stays as the old worker started it; the run is the new worker's, untouched.
			expect(await step(id, "only")).toMatchObject({ status: "running", output: null, pauseReason: null, error: null });
			expect(await runOf(id)).toMatchObject({ status: "running", lease: taken.run?.lease, pauseReason: null });
		});

		it("doesn't start a step once its lease has run out", async () => {
			const calls = vi.fn();
			const registry = {
				one: one(async () => {
					calls();
					return { output: 1 };
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			const claimed = await worker.claimRun();
			await expire(id);
			if (!claimed) throw new Error("Not claimed");
			await worker.workRun(claimed, registry);
			expect(calls).not.toHaveBeenCalled();
			expect(await step(id, "only")).toMatchObject({ status: "pending", attempts: 0 });
		});

		it("doesn't release the run once its lease has run out", async () => {
			const registry = { one: one(async () => ({ output: 1 })) };
			const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			const claimed = await worker.claimRun();
			await expire(id);
			if (!claimed) throw new Error("Not claimed");
			// A missing procedure fails the run at release; the expired worker can't.
			await worker.workRun(claimed, {});
			expect(await runOf(id)).toMatchObject({ status: "running", error: null });
		});

		it("can't renew its lease after the owner's other run was claimed, so only one run of the account works", async () => {
			let signal: AbortSignal | undefined;
			const other = Promise.withResolvers<Awaited<ReturnType<typeof worker.claimRun>>>();
			const registry = {
				one: one(async (context) => {
					signal = context.signal;
					await expire(first.id);
					// The owner's other run was waiting for its retry time; it's due now.
					await getDb().update(tables.careerRun).set({ runAfter: null }).where(eq(tables.careerRun.id, second.id));
					other.resolve(await claimWhenFree());
					// The step keeps working until a heartbeat finds the lease over and the worker loses the run.
					await until(() => context.signal.aborted);
					return { output: "late" };
				}),
			};
			const second = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			await getDb()
				.update(tables.careerRun)
				.set({ runAfter: new Date(Date.now() + 60_000) })
				.where(eq(tables.careerRun.id, second.id));
			const first = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			const working = worker.workNextRun(registry);
			expect((await other.promise)?.id).toBe(second.id);
			await working;

			expect(signal?.aborted).toBe(true);
			expect(await liveRunIds()).toEqual([second.id]);
			expect(await step(first.id, "only")).toMatchObject({ status: "running", output: null });
		});
	});

	describe("a worker whose lease ran out, judged after waiting for a lock", () => {
		const blocked = () => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const state: { signal?: AbortSignal } = {};
			const procedure = defineProcedure({
				name: "one",
				steps: [
					{
						key: "only",
						run: async (context) => {
							state.signal = context.signal;
							started.resolve();
							await finish.promise;
							return { output: "late" };
						},
					},
				],
			});
			return { started, finish, state, registry: { one: procedure } };
		};
		/** Holds the run's row lock from another connection, as a slow writer would, until `release` is called. */
		async function holdRow(runId: string) {
			const holder = await pool.connect();
			await holder.query("BEGIN");
			await holder.query("select id from career_run where id = $1 for update", [runId]);
			return async () => {
				await holder.query("COMMIT");
				holder.release();
			};
		}

		it("can't renew a lease that ran out while its heartbeat waited on the run's lock, and the owner's other run waits", async () => {
			const { started, finish, state, registry } = blocked();
			const second = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			await getDb()
				.update(tables.careerRun)
				.set({ runAfter: new Date(Date.now() + 60_000) })
				.where(eq(tables.careerRun.id, second.id));
			const first = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			const working = worker.workNextRun(registry);
			await started.promise;

			const release = await holdRow(first.id);
			const leaseEnd = (await runOf(first.id)).leaseUntil;
			try {
				// The owner's other run comes due while the lease runs out and a heartbeat waits on the row.
				await getDb().update(tables.careerRun).set({ runAfter: null }).where(eq(tables.careerRun.id, second.id));
				// A heartbeat is waiting on the row (holding the owner), and the lease has run out meanwhile.
				await until(writerBlocked);
				await until(() => dbPast(leaseEnd));
				// The waiting beat holds the owner, so no other run of this account can be claimed meanwhile.
				expect(await worker.claimRun()).toBeNull();
			} finally {
				await release();
			}
			// Once it has the lock, the beat finds the lease over: nothing is renewed and the worker loses the run.
			await until(async () => state.signal?.aborted === true);
			expect((await runOf(first.id)).leaseUntil).toEqual(leaseEnd);
			finish.resolve();
			await working;
			expect(await step(first.id, "only")).toMatchObject({ status: "running", output: null });
			expect((await claimWhenFree())?.id).toBe(second.id);
			expect(await liveRunIds()).toEqual([second.id]);
		}, 30_000);

		it("saves nothing when the lease ran out while the step's save waited on the run's lock", async () => {
			const { started, finish, registry } = blocked();
			const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			const working = worker.workNextRun(registry);
			await started.promise;
			const release = await holdRow(id);
			const leaseEnd = (await runOf(id)).leaseUntil;
			try {
				finish.resolve();
				// The step's save is waiting on the row, and the lease runs out meanwhile.
				await until(writerBlocked);
				await until(() => dbPast(leaseEnd));
			} finally {
				await release();
			}
			await working;
			expect(await step(id, "only")).toMatchObject({ status: "running", output: null });
			expect((await runOf(id)).status).toBe("running");
		}, 30_000);

		it.each([
			["an output", async () => ({ output: "late" })],
			["a needs-input pause", async () => needsInput("a name")],
			["a provider-limit pause", async () => providerLimit(new Date(Date.now() + 60_000))],
			["a throw", async () => Promise.reject(new Error("late failure"))],
		] as const)(
			"saves nothing when its step ends with %s after its lease ran out, with nobody taking over",
			async (_, end) => {
				const registry = {
					one: defineProcedure({
						name: "one",
						steps: [
							{
								key: "only",
								run: async () => {
									await expire(id);
									return end();
								},
							},
						],
					}),
				};
				const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
				const claimed = await worker.claimRun();
				if (!claimed) throw new Error("Not claimed");
				await worker.workRun(claimed, registry);
				expect(await step(id, "only")).toMatchObject({
					status: "running",
					output: null,
					pauseReason: null,
					error: null,
				});
				expect(await runOf(id)).toMatchObject({ status: "running", lease: claimed.lease });
			},
		);
	});

	describe("a pause, when the worker dies before releasing the run", () => {
		it.each([
			["needs input", () => needsInput("a name")],
			["a provider limit", () => providerLimit(new Date(Date.now() + 60_000))],
		] as const)("keeps a single step's pause for %s, and never runs it early", async (kind, pause) => {
			const clock = appClock();
			const calls = vi.fn();
			const registry = {
				one: defineProcedure({
					name: "one",
					steps: [
						{
							key: "only",
							run: async (context) => {
								calls();
								return calls.mock.calls.length === 1 ? pause() : { output: context.input ?? "after the limit" };
							},
						},
					],
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
			// The worker's transactions, heartbeats aside: the claim, the step's start, its pause, then the release, which fails.
			const broken = breakTransaction(4);
			try {
				await expect(worker.workNextRun(registry)).rejects.toThrow("connection lost");
			} finally {
				broken.mockRestore();
			}
			const saved = await step(id, "only");
			expect(saved).toMatchObject({ status: "pending", attempts: 0 });
			expect(saved.pauseReason?.kind).toBe(kind === "needs input" ? "needs-input" : "provider-limit");
			expect((await runOf(id)).status).toBe("running");

			// The next worker takes the run when the lease runs out and pauses it again without running the step.
			await expire(id);
			expect(await worker.workNextRun(registry)).toBe(true);
			const paused = await runOf(id);
			expect(paused).toMatchObject({ status: "paused", pauseReason: saved.pauseReason, lease: null });
			expect(calls).toHaveBeenCalledOnce();
			expect(await worker.workNextRun(registry)).toBe(false);

			const limit = saved.pauseReason?.kind === "provider-limit" ? new Date(saved.pauseReason.until) : null;
			if (limit) {
				expect(paused.runAfter).toEqual(limit);
				clock.passTo(limit);
				// Its time has passed: a worker takes it by itself.
				expect(await worker.workNextRun(registry)).toBe(true);
			} else await service.resumeRun("alice", id, "Sam");
			expect((await drive(id, registry)).status).toBe("completed");
			expect(calls).toHaveBeenCalledTimes(2);
			expect((await step(id, "only")).output).toBe(kind === "needs input" ? "Sam" : "after the limit");
		});

		it("keeps each paused sibling's own reason and deadline across recovery", async () => {
			const seen = recorder();
			const clock = appClock();
			const until1 = new Date(Date.now() + 60_000);
			const sibling = (key: string, first: () => StepResult) => ({
				key,
				group: "g",
				run: async (context: StepContext) => {
					seen.track(key, context);
					return seen.count(key) === 1 ? first() : { output: context.input ?? key };
				},
			});
			const registry = {
				trio: defineProcedure({
					name: "trio",
					steps: [
						sibling("done", () => ({ output: "done" })),
						sibling("ask", () => needsInput("a name")),
						sibling("limit", () => providerLimit(until1)),
					],
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "trio" }, registry);
			// The claim, three starts, three saves, then the release, which fails.
			const broken = breakTransaction(8);
			try {
				await expect(worker.workNextRun(registry)).rejects.toThrow("connection lost");
			} finally {
				broken.mockRestore();
			}
			await expire(id);
			await worker.workNextRun(registry);
			// Shown as waiting for input, but due again when the limited sibling's time ends.
			expect(await runOf(id)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "needs-input", needs: "a name", step: "ask" },
				runAfter: until1,
			});
			expect((await stepsOf(id)).map((row) => [row.key, row.status, row.pauseReason])).toEqual([
				["done", "done", null],
				["ask", "pending", { kind: "needs-input", needs: "a name", step: "ask" }],
				["limit", "pending", { kind: "provider-limit", until: until1.toISOString(), step: "limit" }],
			]);

			// Input given: the asking step runs; the limited one still waits for its time, so the run pauses on it.
			await service.resumeRun("alice", id, "Sam");
			await worker.workNextRun(registry);
			expect(await runOf(id)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "provider-limit", step: "limit" },
				runAfter: until1,
			});
			expect((await step(id, "ask")).output).toBe("Sam");
			expect(await worker.workNextRun(registry)).toBe(false);

			clock.passTo(until1);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect((await drive(id, registry)).status).toBe("completed");
			expect(["done", "ask", "limit"].map(seen.count)).toEqual([1, 2, 2]);
		});
	});

	describe("when a paused run wakes", () => {
		const twoStep = (
			a: { key: string; first: () => StepResult },
			b: { key: string; first: () => StepResult },
			seen: ReturnType<typeof recorder>,
			needed?: number,
		) =>
			defineProcedure({
				name: "pair",
				steps: [a, b].map(({ key, first }) => ({
					key,
					group: "g",
					run: async (context: StepContext) => {
						seen.track(key, context);
						return seen.count(key) === 1 ? first() : { output: context.input ?? key };
					},
				})),
				...(needed ? { groups: { g: { needed } } } : {}),
			});

		it("wakes at a sibling's provider limit while another still waits for input, in a group that needs both", async () => {
			const seen = recorder();
			const clock = appClock();
			const deadline = new Date(Date.now() + 60_000);
			const registry = {
				pair: twoStep(
					{ key: "ask", first: () => needsInput("a name") },
					{ key: "limit", first: () => providerLimit(deadline) },
					seen,
				),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "pair" }, registry);
			expect(await drive(id, registry)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "needs-input", step: "ask" },
				runAfter: deadline,
			});
			expect(await worker.workNextRun(registry)).toBe(false);
			expect(seen.count("limit")).toBe(1);

			// The limit ends before anyone answers: the limited step runs, and the run waits for input again.
			clock.passTo(deadline);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect([seen.count("ask"), seen.count("limit")]).toEqual([1, 2]);
			expect(await runOf(id)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "needs-input", step: "ask" },
				runAfter: null,
			});
			await service.resumeRun("alice", id, "Sam");
			expect((await drive(id, registry)).status).toBe("completed");
			expect((await step(id, "ask")).output).toBe("Sam");
		});

		it("wakes at each of two provider limits in turn, never running either early", async () => {
			const seen = recorder();
			const clock = appClock();
			const sooner = new Date(Date.now() + 60_000);
			const later = new Date(Date.now() + 120_000);
			const registry = {
				pair: twoStep(
					{ key: "soon", first: () => providerLimit(sooner) },
					{ key: "late", first: () => providerLimit(later) },
					seen,
				),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "pair" }, registry);
			expect(await drive(id, registry)).toMatchObject({ pauseReason: { step: "soon" }, runAfter: sooner });
			clock.passTo(sooner);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect([seen.count("soon"), seen.count("late")]).toEqual([2, 1]);
			expect(await runOf(id)).toMatchObject({ status: "paused", pauseReason: { step: "late" }, runAfter: later });
			expect(await worker.workNextRun(registry)).toBe(false);
			clock.passTo(later);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect((await runOf(id)).status).toBe("completed");
			expect([seen.count("soon"), seen.count("late")]).toEqual([2, 2]);
		});

		it("retries a sibling that threw while the other waits for its limit, which runs only at its time", async () => {
			const seen = recorder();
			const clock = appClock();
			const deadline = new Date(Date.now() + 60_000);
			const registry = {
				pair: twoStep(
					{ key: "limit", first: () => providerLimit(deadline) },
					{
						key: "flaky",
						first: () => {
							throw new Error("flaky");
						},
					},
					seen,
				),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "pair" }, registry);
			expect(await drive(id, registry)).toMatchObject({ status: "paused", runAfter: deadline });
			expect([seen.count("limit"), seen.count("flaky")]).toEqual([1, 2]);
			expect(await step(id, "flaky")).toMatchObject({ status: "done" });
			clock.passTo(deadline);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect((await runOf(id)).status).toBe("completed");
		});

		it("waits on a limited sibling instead of failing when a failed one leaves too few done, then goes on", async () => {
			const seen = recorder();
			const clock = appClock();
			const deadline = new Date(Date.now() + 60_000);
			const registry = {
				trio: defineProcedure({
					name: "trio",
					steps: [
						{ key: "a", group: "g", run: async () => ({ output: "a" }) },
						{ key: "b", group: "g", run: async () => Promise.reject(new Error("b always fails")) },
						{
							key: "c",
							group: "g",
							run: async (context: StepContext) => {
								seen.track("c", context);
								return seen.count("c") === 1 ? providerLimit(deadline) : { output: "c" };
							},
						},
					],
					groups: { g: { needed: 2 } },
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "trio" }, registry);
			expect(await drive(id, registry)).toMatchObject({
				status: "paused",
				pauseReason: { step: "c" },
				runAfter: deadline,
			});
			expect(await step(id, "b")).toMatchObject({ status: "failed" });
			clock.passTo(deadline);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect((await runOf(id)).status).toBe("completed");
		});

		it("wakes for a sibling left waiting in a group that went on, while the run waits for input further on", async () => {
			const seen = recorder();
			const clock = appClock();
			const deadline = new Date(Date.now() + 60_000);
			const registry = {
				build: defineProcedure({
					name: "build",
					steps: [
						{ key: "a", group: "g", run: async () => ({ output: "a" }) },
						{ key: "b", group: "g", run: async () => ({ output: "b" }) },
						{
							key: "c",
							group: "g",
							run: async (context: StepContext) => {
								seen.track("c", context);
								return seen.count("c") === 1 ? providerLimit(deadline) : { output: "c" };
							},
						},
						{
							key: "ask",
							run: async (context: StepContext) => (context.input ? { output: context.input } : needsInput("a name")),
						},
					],
					groups: { g: { needed: 2 } },
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect(await drive(id, registry)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "needs-input", step: "ask" },
				runAfter: deadline,
			});
			clock.passTo(deadline);
			expect(await worker.workNextRun(registry)).toBe(true);
			expect(seen.count("c")).toBe(2);
			// c's new output resets the later step that had paused, so it asks again.
			expect(await step(id, "ask")).toMatchObject({ status: "stale", pauseReason: null });
			expect(await drive(id, registry)).toMatchObject({
				status: "paused",
				pauseReason: { step: "ask" },
				runAfter: null,
			});
			await service.resumeRun("alice", id, "Sam");
			expect((await drive(id, registry)).status).toBe("completed");
		});
	});

	describe("a paused step in a group that has enough done", () => {
		it.each([
			["needs input", () => needsInput("a name")],
			["a provider limit", () => providerLimit(new Date(Date.now() + 60_000))],
		] as const)("lets a two-of-three group go on while its third step waits for %s", async (_, pause) => {
			const finish = vi.fn();
			const review = (key: string) => ({
				key,
				group: "reviews",
				run: async () => (key === "review-c" ? pause() : { output: key }),
			});
			const registry = {
				build: defineProcedure({
					name: "build",
					steps: [
						review("review-a"),
						review("review-b"),
						review("review-c"),
						{
							key: "finish",
							reads: ["review-a", "review-b", "review-c"],
							run: async (context: StepContext) => {
								finish(context.inputs);
								return { output: "finished" };
							},
						},
					],
					groups: { reviews: { needed: 2 } },
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect(await drive(id, registry)).toMatchObject({ status: "completed", pauseReason: null });
			expect(finish).toHaveBeenCalledWith({ "review-a": "review-a", "review-b": "review-b", "review-c": null });
			expect(await step(id, "review-c")).toMatchObject({ status: "pending", pauseReason: { step: "review-c" } });
		});

		it("lets a retry find the failed step past a group whose sibling still waits", async () => {
			const registry = {
				build: defineProcedure({
					name: "build",
					steps: [
						{ key: "a", group: "g", run: async () => ({ output: "a" }) },
						{ key: "b", group: "g", run: async () => ({ output: "b" }) },
						{ key: "c", group: "g", run: async () => needsInput("a name") },
						{ key: "final", run: async () => Promise.reject(new Error("final failed")) },
					],
					groups: { g: { needed: 2 } },
				}),
			};
			const { id } = await service.startRun({ userId: "alice", procedure: "build" }, registry);
			expect((await drive(id, registry)).status).toBe("failed");
			await service.retryRun("alice", id, registry);
			expect(await step(id, "final")).toMatchObject({ status: "pending", attempts: 0, error: null });
		});
	});

	it("waits before running a step again whose provider limit was already over when it paused", async () => {
		const calls = vi.fn();
		const registry = {
			one: defineProcedure({
				name: "one",
				steps: [
					{
						key: "only",
						run: async () => {
							calls();
							return calls.mock.calls.length === 1 ? providerLimit(new Date(Date.now() - 1_000)) : { output: 1 };
						},
					},
				],
			}),
		};
		const { id } = await service.startRun({ userId: "alice", procedure: "one" }, registry);
		await worker.workNextRun(registry);
		// Queued again with a wait (the retry delay, zero in this suite), never claimed straight back with none.
		const queued = await runOf(id);
		expect(queued).toMatchObject({ status: "queued", pauseReason: null });
		expect(queued.runAfter).not.toBeNull();
		expect((await drive(id, registry)).status).toBe("completed");
		expect(calls).toHaveBeenCalledTimes(2);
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

	it("runs different procedures of one application side by side, each started, canceled and retried on its own", async () => {
		const step = { key: "only", run: async () => ({ output: 1 }) };
		const registry = {
			one: defineProcedure({ name: "one", steps: [step] }),
			[INTERVIEW_PREP]: defineProcedure({ name: INTERVIEW_PREP, steps: [step] }),
		};
		const start = (procedure: string) =>
			service.startRun({ userId: "alice", procedure, applicationId: "alice-app" }, registry);
		const review = await start(INTERVIEW_PREP);
		for (const status of ["queued", "running", "paused", "failed"] as const) {
			await getDb().update(tables.careerRun).set({ status }).where(eq(tables.careerRun.id, review.id));
			const build = await start("one");
			await expect(start("one")).rejects.toEqual(conflict(/already has a run in progress/));
			if (status !== "failed") await expect(start(INTERVIEW_PREP)).rejects.toEqual(conflict(/already has a run/));
			await getDb().update(tables.careerRun).set({ status: "failed" }).where(eq(tables.careerRun.id, build.id));
			await service.retryRun("alice", build.id, registry);
			expect((await runOf(build.id)).status).toBe("queued");
			await service.cancelRun("alice", build.id);
			expect((await runOf(review.id)).status).toBe(status);
		}
		// The index holds the rule even for a row written around the service.
		await getDb().update(tables.careerRun).set({ status: "queued" }).where(eq(tables.careerRun.id, review.id));
		await expect(
			getDb()
				.insert(tables.careerRun)
				.values({ userId: "alice", applicationId: "alice-app", procedure: INTERVIEW_PREP }),
		).rejects.toThrow();
	});

	it("gives every step what the run was started with, after a pause and on another worker too", async () => {
		const seen = recorder();
		const reader = (key: string) => ({
			key,
			run: async (context: StepContext) => {
				seen.track(key, context);
				return key === "ask" && context.input === null ? needsInput("Something") : { output: key };
			},
		});
		const registry = { asks: defineProcedure({ name: "asks", steps: [reader("ask"), reader("end")] }) };
		const input = { interviewId: "interview-1", resumeId: null, text: "a\u0000b" };
		const { id } = await service.startRun({ userId: "alice", procedure: "asks", input }, registry);
		expect((await drive(id, registry)).status).toBe("paused");
		await service.resumeRun("alice", id, "answer");
		expect((await drive(id, registry)).status).toBe("completed");
		// Kept apart from what the user gives a paused step, and without the NUL jsonb refuses.
		const kept = { ...input, text: "ab" };
		expect(seen.calls.ask?.map((context) => [context.run.input, context.input])).toEqual([
			[kept, null],
			[kept, "answer"],
		]);
		expect(seen.calls.end?.map((context) => context.run.input)).toEqual([kept]);

		const plain = await service.startRun({ userId: "alice", procedure: "asks" }, registry);
		expect((await runOf(plain.id)).input).toBeNull();
		await drive(plain.id, registry);
		expect(seen.calls.ask?.at(-1)?.run.input).toBeNull();
	});

	it("allows one active AI search per account, and leaves every other procedure alone", async () => {
		const only = [{ key: "only", run: async () => ({ output: 1 }) }];
		const registry = {
			"role-search": defineProcedure({ name: "role-search", steps: only }),
			one: defineProcedure({ name: "one", steps: only }),
		};
		const start = (userId = "alice", procedure = "role-search") => service.startRun({ userId, procedure }, registry);
		const raced = await Promise.allSettled([start(), start()]);
		expect(raced.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(raced.find((result) => result.status === "rejected")?.reason).toEqual(
			conflict(/^An AI search is already running\.$/),
		);
		await start("bob");
		await start("alice", "one");
		await start("alice", "one");
		const [active] = await getDb()
			.select({ id: tables.careerRun.id })
			.from(tables.careerRun)
			.where(and(eq(tables.careerRun.userId, "alice"), eq(tables.careerRun.procedure, "role-search")));
		if (!active) throw new Error("No search");
		const set = (status: "running" | "paused" | "completed") =>
			getDb().update(tables.careerRun).set({ status }).where(eq(tables.careerRun.id, active.id));
		for (const status of ["running", "paused"] as const) {
			await set(status);
			await expect(start()).rejects.toMatchObject({ code: "CONFLICT" });
		}
		await set("completed");
		await start();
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
		const finishLong = Promise.withResolvers<void>();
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
						// Works until the test has seen it outlast a lease.
						await finishLong.promise;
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
		await until(() => leaseOver(id));

		// Worker B takes it over and runs the step from its beginning, longer than one lease.
		const taken = worker.workNextRun(registry);
		await until(async () => seen.count("long") === 1);
		const claimed = await runOf(id);
		expect(claimed).toMatchObject({ status: "running", attempts: 3 });
		expect(claimed.lease).not.toBe(dead?.lease);
		const firstLeaseEnd = claimed.leaseUntil;
		// A third worker tries once the step has outlasted the first lease; the heartbeat keeps the run with B.
		await until(() => dbPast(firstLeaseEnd));
		expect(await worker.claimRun()).toBeNull();
		expect((await runOf(id)).leaseUntil?.getTime()).toBeGreaterThan(firstLeaseEnd?.getTime() ?? 0);
		finishLong.resolve();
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
			if (!breakNext || isHeartbeat()) return transaction(...args);
			breakNext = false;
			return Promise.reject(new Error("connection lost"));
		}) as typeof transaction);
		const finishSlow = Promise.withResolvers<void>();
		const calls = { slow: 0, quick: 0 };
		const pair = defineProcedure({
			name: "pair",
			steps: [
				{
					key: "slow",
					group: "g",
					run: async () => {
						calls.slow += 1;
						// Works until the test has seen it outlast the lease its sibling broke under.
						await finishSlow.promise;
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
			const leaseEnd = (await runOf(id)).leaseUntil;
			await until(() => dbPast(leaseEnd));
			// The slow step is still working past the lease it had when its sibling broke: the heartbeat kept the run, and
			// nobody else may take it.
			expect((await runOf(id)).leaseUntil?.getTime()).toBeGreaterThan(leaseEnd?.getTime() ?? 0);
			expect(await worker.claimRun()).toBeNull();
			finishSlow.resolve();
			await expect(working).rejects.toThrow("connection lost");
		} finally {
			spy.mockRestore();
		}
		expect(await step(id, "slow")).toMatchObject({ status: "done", output: "slow" });
		expect(await step(id, "quick")).toMatchObject({ status: "running" });

		// Once the lease runs out, the next claim starts only the unsaved step again.
		await until(() => leaseOver(id));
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

	it("fails the run on a step's first StepFailed, keeps the finished steps, and a retry starts that step again", async () => {
		const calls = { first: 0, refuse: 0 };
		let refuse = true;
		const refusing = defineProcedure({
			name: "refusing",
			steps: [
				{ key: "first", run: async () => ({ output: ++calls.first }) },
				{
					key: "refuse",
					reads: ["first"],
					run: async () => {
						calls.refuse += 1;
						if (refuse) throw new StepFailed("The draft was refused.");
						return { output: "built" };
					},
				},
			],
		});
		const { id } = await service.startRun({ userId: "alice", procedure: "refusing" }, { refusing });
		expect(await drive(id, { refusing })).toMatchObject({ status: "failed", error: "The draft was refused." });
		expect(calls).toEqual({ first: 1, refuse: 1 });
		expect(await step(id, "refuse")).toMatchObject({ status: "failed", error: "The draft was refused." });
		expect(await step(id, "first")).toMatchObject({ status: "done", output: 1 });

		refuse = false;
		await service.retryRun("alice", id, { refusing });
		expect((await drive(id, { refusing })).status).toBe("completed");
		expect(calls).toEqual({ first: 1, refuse: 2 });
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

	describe("several loops at once", () => {
		const one = defineProcedure({ name: "one", steps: [{ key: "only", run: async () => ({ output: 1 }) }] });
		const queue = (userId: string, registry: ProcedureRegistry = { one }) =>
			service.startRun({ userId, procedure: Object.keys(registry)[0] ?? "" }, registry);
		/** Starts `count` worker loops; `stop` aborts them and waits until every one has ended. */
		function startLoops(count: number, registry: ProcedureRegistry) {
			const stop = new AbortController();
			const loops = Array.from({ length: count }, () => worker.runWorker(stop.signal, registry));
			return {
				stop: async () => {
					stop.abort();
					await Promise.all(loops);
				},
			};
		}
		/** One step that reports its account and holds until `open`. */
		function gated() {
			const started: string[] = [];
			const working = new Map<string, number>();
			const most = new Map<string, number>();
			const gate = Promise.withResolvers<void>();
			const procedure = defineProcedure({
				name: "gated",
				steps: ["first", "second"].map((key) => ({
					key,
					run: async ({ run }: StepContext) => {
						started.push(run.userId);
						const now = (working.get(run.userId) ?? 0) + 1;
						working.set(run.userId, now);
						most.set(run.userId, Math.max(now, most.get(run.userId) ?? 0));
						await gate.promise;
						working.set(run.userId, now - 1);
						return { output: key };
					},
				})),
			});
			return { registry: { gated: procedure }, started, most, open: () => gate.resolve() };
		}

		it("works two accounts at the same time", async () => {
			const { registry, started, open } = gated();
			const alices = await queue("alice", registry);
			const bobs = await queue("bob", registry);
			const loops = startLoops(3, registry);
			try {
				await until(() => started.length === 2);
				expect([...started].sort()).toEqual(["alice", "bob"]);
				expect(await liveRunIds()).toEqual([alices.id, bobs.id].sort());
				open();
				await until(async () => (await runOf(alices.id)).status === "completed");
				await until(async () => (await runOf(bobs.id)).status === "completed");
			} finally {
				open();
				await loops.stop();
			}
		});

		it("works one account's two queued runs one at a time, however many loops are free", async () => {
			const { registry, started, most, open } = gated();
			const first = await queue("alice", registry);
			const second = await queue("alice", registry);
			const loops = startLoops(4, registry);
			try {
				await until(() => started.length === 1);
				// Bob's build passes through the free loops meanwhile, so they did look for work.
				await queue("bob", registry);
				await until(() => started.includes("bob"));
				expect(started.filter((userId) => userId === "alice")).toHaveLength(1);
				expect((await runOf(second.id)).status).toBe("queued");
				open();
				await until(async () => (await runOf(second.id)).status === "completed");
				expect((await runOf(first.id)).status).toBe("completed");
				expect(most.get("alice")).toBe(1);
			} finally {
				open();
				await loops.stop();
			}
		});

		it("claims account B's first run before account A's second", async () => {
			await queue("alice");
			const second = await queue("alice");
			const bobs = await queue("bob");
			await worker.workNextRun({ one });
			expect((await worker.claimRun())?.id).toBe(bobs.id);
			expect((await worker.claimRun())?.id).toBe(second.id);
		});

		it("works an account's interview review after its build's current step, and never out of the account's turn", async () => {
			const started: string[] = [];
			const steps = ["first", "second"].map((key) => ({
				key,
				run: async ({ run }: StepContext) => {
					started.push(`${run.userId} ${run.id}`);
					return { output: key };
				},
			}));
			const registry = {
				one: defineProcedure({ name: "one", steps }),
				[INTERVIEW_PREP]: defineProcedure({ name: INTERVIEW_PREP, steps }),
			};
			const start = (userId: string, procedure: string) => service.startRun({ userId, procedure }, registry);
			const build = await start("alice", "one");
			const later = await start("alice", "one");
			const bobs = await start("bob", "one");
			await worker.workNextRun(registry);
			const review = await start("alice", INTERVIEW_PREP);
			const second = await start("alice", INTERVIEW_PREP);
			while (await worker.workNextRun(registry));
			// Bob's turns come as if there were no review.
			expect(started).toEqual([
				`alice ${build.id}`,
				`bob ${bobs.id}`,
				`alice ${review.id}`,
				`bob ${bobs.id}`,
				`alice ${review.id}`,
				`alice ${second.id}`,
				`alice ${second.id}`,
				`alice ${build.id}`,
				`alice ${later.id}`,
				`alice ${later.id}`,
			]);
		});

		it("works a build while the account's interview review waits for its time", async () => {
			const build = await queue("alice");
			const step = { key: "only", run: async () => ({ output: 1 }) };
			const review = await queue("alice", {
				[INTERVIEW_PREP]: defineProcedure({ name: INTERVIEW_PREP, steps: [step] }),
			});
			const setReview = (values: Partial<typeof tables.careerRun.$inferInsert>) =>
				getDb().update(tables.careerRun).set(values).where(eq(tables.careerRun.id, review.id));
			const hour = 60 * 60_000;
			const until = new Date(Date.now() + hour);
			for (const waiting of [
				{ status: "paused" as const, runAfter: until },
				{ status: "paused" as const, runAfter: null },
				{ status: "queued" as const, runAfter: until },
			]) {
				await setReview(waiting);
				expect((await worker.claimRun())?.id).toBe(build.id);
				await getDb()
					.update(tables.careerRun)
					.set({ status: "queued", lease: null, leaseUntil: null })
					.where(eq(tables.careerRun.id, build.id));
			}
			// Its limit has passed: it goes first again.
			await setReview({ status: "paused", runAfter: new Date(Date.now() - hour) });
			expect((await worker.claimRun())?.id).toBe(review.id);
		});

		it("starts another account's build after one step of an account that queued five, with a single loop", async () => {
			const { registry, started, open } = gated();
			open();
			for (let i = 0; i < 5; i++) await queue("alice", registry);
			const bobs = await queue("bob", registry);
			const loops = startLoops(1, registry);
			try {
				await until(async () => (await runOf(bobs.id)).status === "completed");
			} finally {
				await loops.stop();
			}
			// Turns alternate by step until Bob's two steps are done.
			expect(started.slice(0, 4)).toEqual(["alice", "bob", "alice", "bob"]);
		});

		it("never gives two claims at once the same run or the same account", async () => {
			const alices = await queue("alice");
			await queue("alice");
			const bobs = await queue("bob");
			for (let round = 0; round < 10; round++) {
				const claims = (await Promise.all(Array.from({ length: 6 }, () => worker.claimRun()))).filter((run) => !!run);
				expect(claims.map((run) => run.id).sort()).toEqual([alices.id, bobs.id].sort());
				// Both workers die: the next claims all go for the same expired runs.
				await expire(alices.id);
				await expire(bobs.id);
			}
		});

		it("gives any number of claims at once to the accounts that waited longest, each with its oldest run", async () => {
			const minutes = (from: number) => new Date(Date.UTC(2026, 0, 1) + from * 60_000);
			// An account: when its earlier build steps started (none: it never built), and when its waiting runs were queued.
			const account = fc.record({
				steps: fc.array(fc.integer({ min: 0, max: 10_000 }), { maxLength: 3 }),
				queued: fc.uniqueArray(fc.integer({ min: 0, max: 10_000 }), { minLength: 1, maxLength: 4 }),
			});
			await fc.assert(
				fc.asyncProperty(
					fc
						.array(account, { minLength: 1, maxLength: 5 })
						// Two accounts with the same last step and queue time have no defined order.
						.filter((accounts) => {
							const keys = accounts.map(({ steps, queued }) => `${Math.max(-1, ...steps)}/${Math.min(...queued)}`);
							return new Set(keys).size === keys.length;
						}),
					fc.integer({ min: 1, max: 6 }),
					async (accounts, claimers) => {
						await truncateCascade(pool, ["user"]);
						await getDb()
							.insert(tables.user)
							.values(
								accounts.map((_, i) => {
									const name = `turn-${i}-${randomUUID().slice(0, 8)}`;
									return {
										id: `u${i}`,
										name,
										email: `${name}@example.test`,
										username: name,
										displayUsername: name,
									};
								}),
							);
						const runs = accounts.flatMap(({ steps, queued }, i) => [
							...steps.map((at, n) => ({ id: `u${i}-done${n}`, userId: `u${i}`, status: "completed" as const, at })),
							...queued.map((at) => ({ id: `u${i}-at${at}`, userId: `u${i}`, status: "queued" as const, at })),
						]);
						await getDb()
							.insert(tables.careerRun)
							.values(runs.map(({ at, ...run }) => ({ ...run, procedure: "one", createdAt: minutes(at) })));
						await getDb()
							.insert(tables.careerRunStep)
							.values(
								runs.map((run) => ({
									runId: run.id,
									key: "only",
									position: 0,
									startedAt: run.status === "completed" ? minutes(run.at) : null,
								})),
							);
						const expected = accounts
							.map(({ steps, queued }, i) => ({ i, last: Math.max(-1, ...steps), oldest: Math.min(...queued) }))
							.sort((a, b) => a.last - b.last || a.oldest - b.oldest)
							.slice(0, claimers)
							.map(({ i, oldest }) => `u${i}-at${oldest}`);
						const claims = await Promise.all(Array.from({ length: claimers }, () => worker.claimRun()));
						expect(claims.flatMap((run) => run?.id ?? []).sort()).toEqual(expected.sort());
					},
				),
				{ numRuns: 25 },
			);
		}, 60_000);

		it("starts nothing else of an account until the worker of its canceled run let go", async () => {
			const gate = Promise.withResolvers<void>();
			const started: string[] = [];
			const holdFirst = defineProcedure({
				name: "hold-first",
				steps: [
					{
						key: "only",
						run: async ({ run }) => {
							started.push(run.id);
							if (run.id === started[0]) await gate.promise;
							return { output: 1 };
						},
					},
				],
			});
			const registry = { "hold-first": holdFirst };
			const canceled = await queue("alice", registry);
			const next = await queue("alice", registry);
			const loops = startLoops(3, registry);
			try {
				await until(() => started.length === 1);
				await service.cancelRun("alice", canceled.id);
				const bobs = await queue("bob", registry);
				await until(async () => (await runOf(bobs.id)).status === "completed");
				await queue("bob", registry);
				await until(() => started.length === 3);
				expect(started).not.toContain(next.id);
				expect((await runOf(next.id)).status).toBe("queued");
				gate.resolve();
				await until(async () => (await runOf(next.id)).status === "completed");
				expect(await runOf(canceled.id)).toMatchObject({ status: "canceled", lease: null, leaseUntil: null });
			} finally {
				gate.resolve();
				await loops.stop();
			}
		});

		it("stops a step whose lease ran out because the database was out of reach", async () => {
			const held: { signal?: AbortSignal } = {};
			const waiting = defineProcedure({
				name: "waiting",
				steps: [
					{
						key: "wait",
						run: async ({ signal }) => {
							held.signal = signal;
							await sleep(60_000, undefined, { signal });
							return { output: 1 };
						},
					},
				],
			});
			const { id } = await queue("alice", { waiting });
			const client = getDb();
			const transaction = client.transaction.bind(client);
			const spy = vi
				.spyOn(client, "transaction")
				.mockImplementation(((...args: Parameters<typeof transaction>) =>
					isHeartbeat() ? Promise.reject(new Error("connection lost")) : transaction(...args)) as typeof transaction);
			try {
				await worker.workNextRun({ waiting });
				expect(held.signal?.aborted).toBe(true);
				// Nothing was saved: the run is left for the next claim, which starts the step again.
				expect(await step(id, "wait")).toMatchObject({ status: "running", output: null });
				expect((await claimWhenFree())?.id).toBe(id);
			} finally {
				spy.mockRestore();
			}
		}, 15_000);

		/** Holds the lock that lets one claim run at a time, as a claim that hasn't finished does. */
		async function holdClaims() {
			const client = await pool.connect();
			await client.query("begin");
			await client.query("select pg_advisory_xact_lock('career_run'::regclass::oid::bigint)");
			return async () => {
				await client.query("rollback");
				client.release();
			};
		}

		it("claims nothing once stopped, even when it was waiting for another claim", async () => {
			const { id } = await queue("alice");
			const letGo = await holdClaims();
			const stop = new AbortController();
			const claim = worker.claimRun(stop.signal);
			stop.abort();
			await letGo();
			expect(await claim).toBeNull();
			expect((await runOf(id)).status).toBe("queued");
		});

		it("gives up on a claim that waits too long for another one, and claims later", async () => {
			const { id } = await queue("alice");
			const letGo = await holdClaims();
			// PostgreSQL: lock_not_available.
			await expect(worker.claimRun()).rejects.toMatchObject({ cause: { code: "55P03" } });
			await letGo();
			expect((await worker.claimRun())?.id).toBe(id);
		}, 15_000);

		it("ends every loop on stop, and leaves no run marked running", async () => {
			const started: string[] = [];
			const slow = defineProcedure({
				name: "slow",
				steps: [
					{
						key: "wait",
						run: async ({ run, signal }) => {
							started.push(run.userId);
							await sleep(60_000, undefined, { signal });
							return { output: 1 };
						},
					},
				],
			});
			const runs = [await queue("alice", { slow }), await queue("bob", { slow }), await queue("alice", { slow })];
			const loops = startLoops(4, { slow });
			await until(() => started.length === 2);
			await loops.stop();
			expect(started).toHaveLength(2);
			for (const { id } of runs) {
				expect(await runOf(id)).toMatchObject({ status: "queued", lease: null, leaseUntil: null });
				expect(await step(id, "wait")).toMatchObject({ status: "pending", attempts: 0 });
			}
		});
	});

	describe("switching the model of a stopped run", () => {
		const connection = (id: string) => ({ id, label: `Made-up ${id}`, model: `made-up-${id}` });
		const usable = { enabled: true, testStatus: "success" as const };
		const provider = (
			id: string,
			userId = "alice",
			values: Partial<typeof tables.aiProvider.$inferInsert> = usable,
		) => ({
			...connection(id),
			userId,
			provider: "openai" as const,
			encryptedApiKey: "x",
			apiKeySalt: "x",
			apiKeyHash: "x",
			apiKeyPreview: "x",
			...values,
		});
		const lineup = {
			mode: "manual",
			writer: connection("w"),
			fallbacks: [connection("f")],
			reviewers: ["a", "b", "c"].map((id) => ({
				letter: id.toUpperCase(),
				connection: connection(id),
				sameModelAs: null,
			})),
			independent: true,
			quorum: 2,
		};
		const KEYS =
			"setup draft fit_draft mechanical_draft editor fit_editor review_1 triage_1 fit_triage mechanical_triage review_2 answers finish".split(
				" ",
			);
		const WRITERS = ["draft", "fit_draft", "editor", "fit_editor", "triage_1", "fit_triage"];

		beforeEach(async () => {
			await getDb()
				.insert(tables.aiProvider)
				.values([
					...["w", "f", "a", "b", "c", "new", "other"].map((id) => provider(id)),
					provider("off", "alice", { ...usable, enabled: false }),
					provider("untested", "alice", { enabled: true, testStatus: "untested" }),
					provider("failing", "alice", { enabled: true, testStatus: "failure" }),
					provider("bobs", "bob"),
				]);
		});

		/** A resume build of steps that only answer; `stop` is what the named step does until `go` is set. */
		function building(key: string, stop: (context: StepContext) => Promise<StepResult> = failing) {
			const seen = recorder();
			const state = { go: false };
			const outputs: Record<string, unknown> = {
				setup: { lineup, firstReviewRound: 1 },
				draft: { writtenBy: { connection: connection("w"), model: "made-up-w", fellBackFrom: [] } },
				fit_editor: { sha256: "pdf-1" },
				fit_triage: { sha256: "pdf-2" },
			};
			const registry = {
				[RESUME_PACKAGE]: defineProcedure({
					name: RESUME_PACKAGE,
					steps: KEYS.map((name) => ({
						key: name,
						run: async (context) => {
							seen.track(name, context);
							return name === key && !state.go ? stop(context) : { output: outputs[name] ?? { done: name } };
						},
					})),
				}),
			};
			return { registry, seen, go: () => void (state.go = true) };
		}
		const failing = async (): Promise<StepResult> => {
			throw new StepFailed("Status 401");
		};
		const limited = async () => providerLimit(new Date(Date.now() + 3_600_000));
		/** A run stopped at `key`. */
		async function stopped(key: string, stop = failing, app = "alice-app") {
			const build = building(key, stop);
			const { id } = await service.startRun(
				{ userId: "alice", procedure: RESUME_PACKAGE, applicationId: app },
				build.registry,
			);
			const run = await drive(id, build.registry);
			expect(run.status).toBe(stop === failing ? "failed" : "paused");
			return { id, attempts: run.attempts, ...build };
		}
		const reviewRow = (
			runId: string,
			letter: string,
			values: Partial<typeof tables.careerBuildReview.$inferInsert> = {},
		) => ({
			userId: "alice",
			runId,
			round: 1,
			letter,
			connectionId: letter.toLowerCase(),
			model: `made-up-${letter.toLowerCase()}`,
			pdfSha256: "pdf-1",
			independent: false,
			status: "limited" as const,
			limitedSince: new Date("2026-12-21T10:00:00Z"),
			limitedUntil: new Date("2026-12-21T12:00:00Z"),
			failures: 1,
			...values,
		});
		const answered = {
			status: "ran" as const,
			answer: "A made-up review.",
			fit: 70,
			verdict: "yes" as const,
			limitedSince: null,
			limitedUntil: null,
			failures: 0,
		};
		const reviewsOf = (runId: string) =>
			getDb()
				.select()
				.from(tables.careerBuildReview)
				.where(eq(tables.careerBuildReview.runId, runId))
				.orderBy(tables.careerBuildReview.letter);
		/** Everything a switch could touch, to compare before and after a refusal. */
		const everything = async () => ({
			runs: await getDb().select().from(tables.careerRun).orderBy(tables.careerRun.id),
			steps: await getDb().select().from(tables.careerRunStep).orderBy(tables.careerRunStep.id),
			reviews: await getDb().select().from(tables.careerBuildReview).orderBy(tables.careerBuildReview.id),
			settings: await getDb().select().from(tables.careerProfile),
		});
		/** The run's display as `runs.get` sends it. */
		const displayOf = async (id: string) => runsDto.get.output.parse(await service.getRun("alice", id)).display;
		const refusal = (reason: string) =>
			expect.objectContaining({
				code: reason === "run-changed" ? "CONFLICT" : "BAD_REQUEST",
				data: { reason },
			});

		it.each(WRITERS)(
			"retries a run that failed at %s on the writer the user chose, and keeps it to the end",
			async (key) => {
				const other = await stopped(key, failing, "alice-other");
				const { id, attempts, registry, seen, go } = await stopped(key);
				const before = await stepsOf(id);
				const settings = await getDb().select().from(tables.careerProfile);
				const untouched = [await runOf(other.id), await stepsOf(other.id)];
				expect((await displayOf(id)).switch).toEqual({ role: "writer", current: connection("w") });

				await service.retryRun("alice", id, registry, { role: "writer", connectionId: "new", attempts });

				expect(await runOf(id)).toMatchObject({ status: "queued", modelOverrides: { writer: connection("new") } });
				// The steps already done, setup's saved lineup among them, stay as they were.
				const at = KEYS.indexOf(key);
				expect((await stepsOf(id)).slice(0, at)).toEqual(before.slice(0, at));
				expect((await displayOf(id)).switch).toBeNull();

				go();
				expect((await drive(id, registry)).status).toBe("completed");
				for (const name of KEYS.slice(at))
					expect(seen.calls[name]?.at(-1)?.run.modelOverrides).toEqual({ writer: connection("new") });
				for (const name of KEYS.slice(0, at)) expect(seen.count(name)).toBe(1);
				expect(seen.calls.setup?.[0]?.run.modelOverrides).toBeNull();
				// Only this run changed.
				expect([await runOf(other.id), await stepsOf(other.id)]).toEqual(untouched);
				expect(await getDb().select().from(tables.careerProfile)).toEqual(settings);
			},
		);

		it("resumes a run that waits at a writer's limit on the writer the user chose", async () => {
			const { id, attempts, registry, seen, go } = await stopped("editor", limited);
			expect((await displayOf(id)).switch).toEqual({ role: "writer", current: connection("w") });
			await service.resumeRun("alice", id, undefined, undefined, { role: "writer", connectionId: "new", attempts });
			expect(await runOf(id)).toMatchObject({
				status: "queued",
				pauseReason: null,
				runAfter: null,
				modelOverrides: { writer: connection("new") },
			});
			go();
			expect((await drive(id, registry)).status).toBe("completed");
			expect(seen.calls.editor?.map(({ run }) => run.modelOverrides)).toEqual([null, { writer: connection("new") }]);
		});

		it("keeps the switch through a later plain retry, replaces it on another switch, and starts a new run without one", async () => {
			const { id, attempts, registry, go } = await stopped("editor");
			await service.retryRun("alice", id, registry, { role: "writer", connectionId: "new", attempts });
			const again = await drive(id, registry);
			expect(again).toMatchObject({ status: "failed", modelOverrides: { writer: connection("new") } });
			expect((await displayOf(id)).switch).toEqual({ role: "writer", current: connection("new") });

			await service.retryRun("alice", id, registry);
			const kept = await drive(id, registry);
			expect(kept).toMatchObject({ status: "failed", modelOverrides: { writer: connection("new") } });

			await service.retryRun("alice", id, registry, {
				role: "writer",
				connectionId: "other",
				attempts: kept.attempts,
			});
			expect((await runOf(id)).modelOverrides).toEqual({ writer: connection("other") });
			go();
			expect((await drive(id, registry)).status).toBe("completed");
			const next = await service.startRun(
				{ userId: "alice", procedure: RESUME_PACKAGE, applicationId: "alice-app" },
				registry,
			);
			expect((await runOf(next.id)).modelOverrides).toBeNull();
		});

		it("saves the connection's name and model as they are when it is chosen", async () => {
			const { id, attempts, registry } = await stopped("editor");
			await getDb()
				.update(tables.aiProvider)
				.set({ label: "Renamed", model: "newer" })
				.where(eq(tables.aiProvider.id, "f"));
			await service.retryRun("alice", id, registry, { role: "writer", connectionId: "f", attempts });
			expect((await runOf(id)).modelOverrides).toEqual({ writer: { id: "f", label: "Renamed", model: "newer" } });
		});

		it("switches one reviewer: its limit is cleared, the others keep theirs, and answered ones stay", async () => {
			const { id, attempts, registry, go, seen } = await stopped("review_1", limited);
			await getDb()
				.insert(tables.careerBuildReview)
				.values([reviewRow(id, "A", answered), reviewRow(id, "B"), reviewRow(id, "C")]);
			const [a, b, c] = await reviewsOf(id);
			expect((await displayOf(id)).switch).toEqual({
				role: "reviewer",
				letters: [
					{ letter: "B", current: connection("b") },
					{ letter: "C", current: connection("c") },
				],
				usedModels: ["made-up-w", "made-up-a"],
			});

			await service.resumeRun("alice", id, undefined, undefined, {
				role: "reviewer",
				letter: "C",
				connectionId: "new",
				attempts,
			});

			expect(await runOf(id)).toMatchObject({
				status: "queued",
				modelOverrides: { reviewers: { C: connection("new") } },
			});
			const after = await reviewsOf(id);
			expect(after.slice(0, 2)).toEqual([a, b]);
			expect(after[2]).toEqual({
				...c,
				limitedSince: null,
				limitedUntil: null,
				failures: 0,
				updatedAt: expect.any(Date),
			});
			expect(await drive(id, registry)).toMatchObject({ status: "paused" });
			expect((await displayOf(id)).switch).toMatchObject({
				letters: [{ letter: "B" }, { letter: "C", current: connection("new") }],
			});

			// A second reviewer's switch joins the first.
			await service.resumeRun("alice", id, undefined, undefined, {
				role: "reviewer",
				letter: "B",
				connectionId: "other",
				attempts: (await runOf(id)).attempts,
			});
			const both = { reviewers: { B: connection("other"), C: connection("new") } };
			expect((await runOf(id)).modelOverrides).toEqual(both);
			go();
			await drive(id, registry);
			expect(seen.calls.review_2?.at(-1)?.run.modelOverrides).toEqual(both);
		});

		it("keeps a reviewer's first limit when the request names the connection it already uses", async () => {
			const { id, attempts } = await stopped("review_1", limited);
			await getDb()
				.insert(tables.careerBuildReview)
				.values([reviewRow(id, "A", { limitedUntil: new Date("2030-01-01T00:00:00Z") }), reviewRow(id, "B")]);
			const [a, b] = await reviewsOf(id);
			await service.resumeRun("alice", id, undefined, undefined, {
				role: "reviewer",
				letter: "A",
				connectionId: "a",
				attempts,
			});
			const after = await reviewsOf(id);
			expect(after[0]).toMatchObject({ limitedSince: a?.limitedSince, failures: a?.failures });
			// Asked at once, as Resume now does.
			expect(after[0]?.limitedUntil?.getTime()).toBeLessThanOrEqual(Date.now());
			expect(after[1]).toEqual(b);
		});

		it("offers round 2's reviewers by the PDF that round reads, not the first round's answers", async () => {
			const { id, attempts, registry } = await stopped("review_2");
			await getDb()
				.insert(tables.careerBuildReview)
				.values([
					...["A", "B", "C"].map((letter) => reviewRow(id, letter, answered)),
					reviewRow(id, "A", { ...answered, round: 2, pdfSha256: "pdf-2", answeredModel: "made-up-router" }),
					// An answer to an earlier render of this round doesn't count.
					reviewRow(id, "B", { ...answered, round: 2, pdfSha256: "older" }),
				]);
			expect((await displayOf(id)).switch).toEqual({
				role: "reviewer",
				letters: [
					{ letter: "B", current: connection("b") },
					{ letter: "C", current: connection("c") },
				],
				usedModels: ["made-up-w", "made-up-a", "made-up-router"],
			});
			const before = await reviewsOf(id);
			await service.retryRun("alice", id, registry, {
				role: "reviewer",
				letter: "B",
				connectionId: "new",
				attempts,
			});
			expect(await reviewsOf(id)).toEqual(before);
			expect((await runOf(id)).modelOverrides).toEqual({ reviewers: { B: connection("new") } });
		});

		it.each(["missing", "bobs", "off", "untested", "failing"])(
			"refuses a connection the account can't use (%s) with one answer, and changes nothing",
			async (connectionId) => {
				const { id, attempts, registry } = await stopped("editor");
				const review = await stopped("review_1", limited, "alice-other");
				await getDb().insert(tables.careerBuildReview).values(reviewRow(review.id, "A"));
				const before = await everything();
				const errors = await Promise.all([
					service.retryRun("alice", id, registry, { role: "writer", connectionId, attempts }).catch((e) => e),
					service
						.resumeRun("alice", review.id, undefined, undefined, {
							role: "reviewer",
							letter: "A",
							connectionId,
							attempts: review.attempts,
						})
						.catch((e) => e),
				]);
				for (const error of errors) {
					expect(error).toEqual(refusal("connection-unavailable"));
					expect(error.message).toBe("That connection is no longer available. Choose another model.");
				}
				expect(await everything()).toEqual(before);
			},
		);

		it("checks the connection again as it saves: one turned off in between is refused", async () => {
			const { id, attempts, registry } = await stopped("editor");
			const { aiProvidersService } = await import("../ai-providers/service");
			const list = aiProvidersService.list;
			const reading = vi.spyOn(aiProvidersService, "list").mockImplementationOnce(async (input) => {
				const read = await list(input);
				await getDb().update(tables.aiProvider).set({ enabled: false }).where(eq(tables.aiProvider.id, "new"));
				return read;
			});
			const before = await everything();
			await expect(
				service.retryRun("alice", id, registry, { role: "writer", connectionId: "new", attempts }),
			).rejects.toEqual(refusal("connection-unavailable"));
			expect(reading).toHaveBeenCalled();
			reading.mockRestore();
			expect(await everything()).toEqual(before);
		});

		it("refuses a request made from an older read of the run", async () => {
			const { id, attempts, registry } = await stopped("editor");
			await service.retryRun("alice", id, registry);
			const later = await drive(id, registry);
			expect(later).toMatchObject({ status: "failed" });
			expect(later.attempts).toBeGreaterThan(attempts);
			const before = await everything();
			await expect(
				service.retryRun("alice", id, registry, { role: "writer", connectionId: "new", attempts }),
			).rejects.toEqual(refusal("run-changed"));
			expect(await everything()).toEqual(before);
		});

		it("lets the first of two switches at once win and refuses the other, whole", async () => {
			const failed = await stopped("editor");
			const paused = await stopped("review_1", limited, "alice-other");
			await getDb()
				.insert(tables.careerBuildReview)
				.values([reviewRow(paused.id, "A"), reviewRow(paused.id, "B")]);
			const retry = (connectionId: string) =>
				service.retryRun("alice", failed.id, failed.registry, {
					role: "writer",
					connectionId,
					attempts: failed.attempts,
				});
			const resume = (letter: string) =>
				service.resumeRun("alice", paused.id, undefined, undefined, {
					role: "reviewer",
					letter,
					connectionId: "new",
					attempts: paused.attempts,
				});
			const retries = await Promise.allSettled([retry("new"), retry("other")]);
			const resumes = await Promise.allSettled([resume("A"), resume("B")]);
			for (const results of [retries, resumes])
				expect(results.filter(({ status }) => status === "rejected")).toEqual([
					{ status: "rejected", reason: expect.objectContaining({ code: "CONFLICT" }) },
				]);
			const won = retries[0]?.status === "fulfilled" ? "new" : "other";
			expect((await runOf(failed.id)).modelOverrides).toEqual({ writer: connection(won) });
			const letter = resumes[0]?.status === "fulfilled" ? "A" : "B";
			expect((await runOf(paused.id)).modelOverrides).toEqual({ reviewers: { [letter]: connection("new") } });
			// The loser's reviewer keeps its limit.
			for (const row of await reviewsOf(paused.id)) expect(row.limitedUntil === null).toBe(row.letter === letter);
		});

		it.each(["setup", "mechanical_draft", "mechanical_triage", "answers", "finish"])(
			"takes no model at %s, which has none to switch",
			async (key) => {
				const { id, attempts, registry } = await stopped(key);
				expect((await displayOf(id)).switch).toBeNull();
				const before = await everything();
				for (const model of [
					{ role: "writer" as const, connectionId: "new", attempts },
					{ role: "reviewer" as const, letter: "A", connectionId: "new", attempts },
				])
					await expect(service.retryRun("alice", id, registry, model)).rejects.toEqual(refusal("role-unavailable"));
				expect(await everything()).toEqual(before);
				// The same request without a model goes on as before.
				await service.retryRun("alice", id, registry);
				expect((await runOf(id)).status).toBe("queued");
			},
		);

		it("takes no model with a posting pause", async () => {
			const { id, attempts } = await stopped("setup", async () => needsInput("Paste the posting."));
			expect((await displayOf(id)).switch).toBeNull();
			const before = await everything();
			for (const input of [undefined, "A made-up posting."])
				await expect(
					service.resumeRun("alice", id, input, undefined, { role: "writer", connectionId: "new", attempts }),
				).rejects.toEqual(refusal("role-unavailable"));
			expect(await everything()).toEqual(before);
		});

		it("refuses the role the stopped step doesn't have, an answered reviewer and an unknown letter", async () => {
			const writing = await stopped("editor");
			const reviewing = await stopped("review_1", failing, "alice-other");
			await getDb()
				.insert(tables.careerBuildReview)
				.values(reviewRow(reviewing.id, "A", answered));
			const before = await everything();
			const reviewer = (letter: string, attempts: number) => ({
				role: "reviewer" as const,
				letter,
				connectionId: "new",
				attempts,
			});
			for (const request of [
				() => service.retryRun("alice", writing.id, writing.registry, reviewer("A", writing.attempts)),
				() =>
					service.retryRun("alice", reviewing.id, reviewing.registry, {
						role: "writer",
						connectionId: "new",
						attempts: reviewing.attempts,
					}),
				() => service.retryRun("alice", reviewing.id, reviewing.registry, reviewer("A", reviewing.attempts)),
				() => service.retryRun("alice", reviewing.id, reviewing.registry, reviewer("Z", reviewing.attempts)),
			])
				await expect(request()).rejects.toEqual(refusal("role-unavailable"));
			expect(await everything()).toEqual(before);
		});

		it("makes the checks of a plain retry and resume first, and never touches another account's run", async () => {
			const { id, attempts, registry } = await stopped("editor");
			const paused = await stopped("draft", limited, "alice-other");
			const model = { role: "writer" as const, connectionId: "new", attempts };
			const before = await everything();
			await expect(service.retryRun("bob", id, registry, { ...model, connectionId: "bobs" })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			await expect(
				service.resumeRun("bob", paused.id, undefined, undefined, { ...model, connectionId: "bobs" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(service.resumeRun("alice", id, undefined, undefined, model)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(service.retryRun("alice", paused.id, paused.registry, model)).rejects.toEqual(
				conflict(/Only a failed run/),
			);
			expect(await everything()).toEqual(before);
		});

		it("fails the step with a clear error when the saved choice can't be read, and offers no switch", async () => {
			const { id, attempts, registry, seen } = await stopped("editor");
			await getDb()
				.update(tables.careerRun)
				.set({ modelOverrides: { writer: "gone" } as never })
				.where(eq(tables.careerRun.id, id));
			expect((await displayOf(id)).switch).toBeNull();
			await expect(
				service.retryRun("alice", id, registry, { role: "writer", connectionId: "new", attempts }),
			).rejects.toEqual(refusal("role-unavailable"));
			await service.retryRun("alice", id, registry);
			const message = "The models chosen for this run can't be read. Start the build over.";
			expect(await drive(id, registry)).toMatchObject({ status: "failed", error: message });
			expect((await displayOf(id)).failure).toBe(message);
			// The step never ran on the old model.
			expect(seen.count("editor")).toBe(1);
		});

		it("offers a switch only for a resume build that failed or waits for a limit", async () => {
			const { id, registry, go } = await stopped("editor");
			await service.retryRun("alice", id, registry);
			expect((await displayOf(id)).switch).toBeNull();
			go();
			await drive(id, registry);
			expect((await displayOf(id)).switch).toBeNull();
		});

		// `draft` is a writer step of a build, so only the procedure tells these runs apart.
		it.each([ROLE_SEARCH, "another"])(
			"neither offers nor takes a model on a %s run, failed or paused",
			async (procedure) => {
				const registry = (run: () => Promise<StepResult>) => ({
					[procedure]: defineProcedure({ name: procedure, steps: [{ key: "draft", run }] }),
				});
				const model = { role: "writer" as const, connectionId: "new" };
				const begin = async (run: () => Promise<StepResult>) => {
					const using = registry(run);
					const { id } = await service.startRun({ userId: "alice", procedure }, using);
					const { status, attempts } = await drive(id, using);
					expect((await displayOf(id)).switch).toBeNull();
					return { id, using, status, attempts, before: await everything() };
				};
				const failed = await begin(failing);
				expect(failed.status).toBe("failed");
				await expect(
					service.retryRun("alice", failed.id, failed.using, { ...model, attempts: failed.attempts }),
				).rejects.toEqual(refusal("role-unavailable"));
				expect(await everything()).toEqual(failed.before);
				const paused = await begin(limited);
				expect(paused.status).toBe("paused");
				await expect(
					service.resumeRun("alice", paused.id, undefined, undefined, { ...model, attempts: paused.attempts }),
				).rejects.toEqual(refusal("role-unavailable"));
				expect(await everything()).toEqual(paused.before);
				// Without a model it goes on as before.
				await service.resumeRun("alice", paused.id);
				expect((await runOf(paused.id)).status).toBe("queued");
			},
		);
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

	it("saves an output and a resume input that hold a NUL character, which jsonb refuses, without it", async () => {
		const registry = {
			nul: defineProcedure({
				name: "nul",
				steps: [
					{
						key: "only",
						run: async (context) =>
							context.input ? { output: { text: "page\u0000text", input: context.input } } : needsInput("a name"),
					},
				],
			}),
		};
		const { id } = await service.startRun({ userId: "alice", procedure: "nul" }, registry);
		expect((await drive(id, registry)).status).toBe("paused");
		await service.resumeRun("alice", id, "Sa\u0000m");
		expect((await drive(id, registry)).status).toBe("completed");
		expect((await step(id, "only")).output).toEqual({ text: "pagetext", input: "Sam" });
	});

	describe("a run saved before the procedure got a step", () => {
		type Behaviors = Partial<Record<"a" | "added" | "c" | "end", () => Promise<StepResult>>>;
		/** The procedure before and after the update, noting each step that ran and what `end` read. */
		function versions(behave: Behaviors = {}) {
			const ran: string[] = [];
			const of = (...keys: (keyof Behaviors)[]) => ({
				build: defineProcedure({
					name: "build",
					steps: keys.map((key, index) => ({
						key,
						reads: keys.slice(0, index),
						run: async ({ inputs }) => {
							ran.push(key);
							return behave[key]?.() ?? { output: { key, read: Object.keys(inputs) } };
						},
					})),
				}),
			});
			return { ran, before: of("a", "c", "end"), after: of("a", "added", "c", "end") };
		}
		const start = (registry: ProcedureRegistry) =>
			service.startRun({ userId: "alice", procedure: "build", applicationId: "alice-app" }, registry);
		const rows = async (id: string) => (await stepsOf(id)).map(({ key, position, status }) => [key, position, status]);
		const done = [
			["a", 0, "done"],
			["added", 1, "done"],
			["c", 2, "done"],
			["end", 3, "done"],
		];

		it("gets it and completes when it was queued", async () => {
			const { ran, before, after } = versions();
			const { id } = await start(before);
			expect(await drive(id, after)).toMatchObject({ status: "completed", error: null });
			expect(await rows(id)).toEqual(done);
			expect(ran).toEqual(["a", "added", "c", "end"]);
			// A later step reads the new one as if it had always been there.
			expect((await step(id, "end")).output).toEqual({ key: "end", read: ["a", "added", "c"] });
		});

		it("gets it and completes when it was paused, keeping the finished steps", async () => {
			let asked = false;
			const { ran, before, after } = versions({
				a: async () => {
					if (asked) return { output: "answered" };
					asked = true;
					return needsInput("a name");
				},
			});
			const { id } = await start(before);
			expect((await drive(id, before)).status).toBe("paused");
			await service.resumeRun("alice", id, "Fictional");
			expect(await drive(id, after)).toMatchObject({ status: "completed" });
			expect(await rows(id)).toEqual(done);
			expect(ran).toEqual(["a", "a", "added", "c", "end"]);
		});

		it("gets it and completes when its worker was lost, and when it failed and is retried", async () => {
			let fail = true;
			const { before, after } = versions({
				a: async () => {
					if (fail) throw new StepFailed("Not yet.");
					return { output: "a" };
				},
			});
			const { id } = await start(before);
			expect((await drive(id, before)).status).toBe("failed");
			fail = false;
			await service.retryRun("alice", id, after);
			// The worker claims it and dies before any step.
			expect((await worker.claimRun())?.id).toBe(id);
			await getDb()
				.update(tables.careerRun)
				.set({ leaseUntil: sql`clock_timestamp()` })
				.where(eq(tables.careerRun.id, id));
			expect(await drive(id, after)).toMatchObject({ status: "completed" });
			expect(await rows(id)).toEqual(done);
		});

		it("adds nothing for a worker that lost the run", async () => {
			const { before, after } = versions();
			const { id } = await start(before);
			const claimed = await worker.claimRun();
			if (!claimed) throw new Error("Not claimed");
			await getDb().update(tables.careerRun).set({ lease: "another-worker" }).where(eq(tables.careerRun.id, id));
			await worker.workRun(claimed, after);
			expect((await rows(id)).map(([key]) => key)).toEqual(["a", "c", "end"]);
		});

		it.each(["c", "end"] as const)(
			"fails with the message it always had once %s, after its place, had started",
			async (at) => {
				const { ran, before, after } = versions({ [at]: async () => needsInput("x") });
				const { id } = await start(before);
				expect((await drive(id, before)).status).toBe("paused");
				const was = await rows(id);
				const count = ran.length;
				await service.resumeRun("alice", id, "Fictional");
				expect(await drive(id, after)).toMatchObject({
					status: "failed",
					error: "The procedure changed since this run started.",
				});
				expect((await rows(id)).map(([key, position]) => [key, position])).toEqual(
					was.map(([key, position]) => [key, position]),
				);
				expect(ran).toHaveLength(count);
			},
		);
	});

	describe("what a run says, as codes and in English", () => {
		/** The run as `runs.get` sends it, saved with no more than what it takes to say it. */
		async function shown(
			run: Partial<typeof tables.careerRun.$inferInsert>,
			steps: Partial<typeof tables.careerRunStep.$inferInsert>[] = [],
		) {
			const id = randomUUID();
			await getDb()
				.insert(tables.careerRun)
				.values({ id, userId: "alice", procedure: RESUME_PACKAGE, ...run });
			if (steps.length)
				await getDb()
					.insert(tables.careerRunStep)
					.values(steps.map((step, position) => ({ runId: id, key: "setup", position, ...step })));
			return runsDto.get.output.parse(await service.getRun("alice", id));
		}
		const failedWith = async (error: string | null) => {
			const { failure, failureCode, failureValues } = (await shown({ status: "failed", error })).display;
			return [failureCode, failureValues, failure];
		};

		it("sends each failure's code and values beside its sentence", async () => {
			const { CallTimedOut } = await import("../build/model");
			const { SHORT_ROUND } = await import("../build/reviews");
			const build = await import("../build/errors");
			const { COPY_GONE, COPY_PUBLIC } = await import("../build/procedure");
			const { budgetUsedUp } = await import("../ai/errors");
			const search = await import("../search/errors");
			const review = await import("../interview-prep/procedure");
			const { failureText } = await import("./words");
			const facts = { pages: 3, target: 1 };
			const account = { ...facts, lengthFrom: "account" as const };
			const resume = { ...facts, lengthFrom: "resume" as const };
			const cases: [RunFailureCode, string | null, RunFailureValues?][] = [
				["unknown", null],
				["unknown", "private provider words"],
				["status", "Status 429", { status: 429 }],
				["request-failed", "The AI request failed. Check your connection and retry the build."],
				["timed-out", new CallTimedOut(120).message],
				["timed-out", `${SHORT_ROUND} 0 answered and 1 must; reviewer A: ${new CallTimedOut(60).message}`],
				["connection-unavailable", build.CONNECTION_UNAVAILABLE],
				["no-connection", "Add an AI connection and test it, then retry the build."],
				["models-unreadable", OVERRIDES_UNREADABLE],
				["lanes-changed", build.LANES_CHANGED],
				["copy-unavailable", COPY_GONE],
				["copy-public", COPY_PUBLIC],
				["copy-locked", "This build's resume copy is locked. Unlock it, then retry the build."],
				["copy-changed", build.PDF_CHANGED],
				["posting-closed", "The posting is closed."],
				["application-gone", "The application is gone."],
				["no-resume", "Create a resume for the build to start from."],
				["worker-stopped", "The worker stopped while running this step."],
				["procedure-changed", "The procedure changed since this run started."],
				["procedure-gone", "This run's procedure no longer exists."],
				[
					"package-too-large",
					"The package and earlier results do not fit on this application. Check the targeting note and reviews.",
				],
				["shared-id", `${build.SHARED_ID} the id "e1": "Lead at Cascade" and "Associate at Cascade".`],
				["draft-unreadable", `${build.DRAFT_UNREADABLE} private`],
				["draft-refused", "The claim gate refused the draft twice: private"],
				["draft-unsupported", `${build.SUPPORT_REFUSED} private`],
				["editor-unreadable", `${build.EDITOR_UNREADABLE} private`],
				["editor-refused", `${build.EDITOR_BROKE_RULE} private`],
				["triage-unreadable", `${build.TRIAGE_UNREADABLE} private`],
				["triage-refused", `${build.TRIAGE_BROKE_RULE} private`],
				["review-timeout", `reviewer A (Local) ${build.REVIEW_TIMEOUT}`],
				["few-reviewers", `${SHORT_ROUND} 0 answered and 1 must; reviewer A (Local): Status 500`],
				["no-facts", build.NO_FACTS],
				["layout-fails", `${build.LAYOUT_FAILS} bold bullets ("private")`],
				["base-too-long", build.baseTooLong({ ...facts, from: "resume", layoutPages: 1 }), resume],
				[
					"base-too-long",
					`${build.baseTooLong({ ...facts, from: "account", layoutPages: 4 })} base resume "private"`,
					{ ...account, layoutPages: 4 },
				],
				["nothing-to-remove", build.nothingToRemove({ ...facts, from: "resume" }), resume],
				["still-too-long", `${build.stillTooLong({ ...facts, from: "account" })} private`, account],
				[
					"still-too-short",
					build.stillTooShort({ pages: 1, target: 2, from: "resume", lastPageFill: 0.354 }),
					{ pages: 1, target: 2, lastPage: 35, lengthFrom: "resume" },
				],
				["search-connection-changed", search.CONNECTION_CHANGED],
				["search-no-knowledge", search.NO_KNOWLEDGE],
				["search-no-target-roles", search.NO_TARGET_ROLES],
				["search-replies-unreadable", search.REPLIES_UNREADABLE],
				["search-timed-out", search.SEARCH_TIMED_OUT],
				["search-changed", search.SEARCH_CHANGED],
				["search-failed", search.SEARCH_FAILED],
				["ai-budget", budgetUsedUp(new Date("2027-01-01T00:00:00Z"), "America/New_York"), { month: 12, day: 31 }],
				["review-unreadable", `${review.REPLY_UNREADABLE} private`],
				["review-request-failed", review.REQUEST_FAILED],
				["review-no-connection", review.CONNECTION_MISSING],
				["review-no-resume", review.NO_SENT_RESUME],
				["review-no-posting", review.NO_POSTING],
				["review-resume-gone", review.RESUME_GONE],
				["review-resume-changed", review.REVIEWED_PDF_CHANGED],
				["review-interview-gone", review.INTERVIEW_GONE],
				// What runs from before today's messages saved.
				["layout-failed", 'The layout still fails after three fixes: bold bullets ("private")'],
				[
					"search-timed-out",
					'The AI didn\'t finish within the time limit. Raise "Time limit for Fit, Apply and other actions" in Settings → AI & developer → AI limits, or use a faster model, then start a new search.',
				],
				[
					"draft-unreadable",
					"The claim gate refused the draft twice: The reply must be one JSON object with targeting",
				],
				["base-too-long", build.baseTooLong({ ...facts, from: undefined, layoutPages: 0 }), account],
			];
			for (const [code, error, values] of cases)
				expect(await failedWith(error)).toEqual([code, values ?? null, failureText(code, values)]);
			expect([...new Set(cases.map(([code]) => code))].sort()).toEqual([...RUN_FAILURE_CODES].sort());
			// Only a failed run has one.
			const { display } = await shown({ status: "canceled", error: "Status 429" });
			expect(display).toMatchObject({ failure: null, failureCode: null, failureValues: null });
		});

		it("gives a search that timed out before the settings page was renamed today's words in every field", async () => {
			const { SEARCH_TIMED_OUT } = await import("../search/errors");
			const old = SEARCH_TIMED_OUT.replace("Settings → AI →", "Settings → AI & developer →");
			expect(old).not.toBe(SEARCH_TIMED_OUT);
			const run = await shown({ procedure: ROLE_SEARCH, status: "failed", error: old }, [
				{ key: "terms", status: "failed", error: old },
				{ key: "score", status: "pending" },
			]);
			expect(run).toMatchObject({
				error: SEARCH_TIMED_OUT,
				display: { failure: SEARCH_TIMED_OUT, failureCode: "search-timed-out" },
				steps: [{ error: SEARCH_TIMED_OUT }, { error: null }],
			});
			expect(JSON.stringify(run)).not.toContain("developer");
			// Any other error stays as it was saved.
			expect((await shown({ status: "failed", error: "Status 429" })).error).toBe("Status 429");
		});

		it("sends each step summary's code and values beside its sentence, and each reviewer's note", async () => {
			const fit = (pageCount: number, targetPages: number) => ({
				measure: { checks: { length: { pageCount, targetPages } } },
			});
			const review = (letter: string, status: string, extra = {}) => ({ letter, status, fit: 80, ...extra });
			const cases: [string, string, unknown, RunSummary | null, string | null][] = [
				[RESUME_PACKAGE, "setup", { posting: { text: "private" } }, { code: "posting-saved" }, "Posting saved."],
				[
					RESUME_PACKAGE,
					"draft",
					{ classification: "core-fit" },
					{ code: "draft", classification: "core-fit" },
					"Core fit.",
				],
				[RESUME_PACKAGE, "fit_draft", fit(3, 2), { code: "pages", pages: 3, target: 2 }, "Pages: 3 of 2 targeted."],
				[
					RESUME_PACKAGE,
					"mechanical_draft",
					{ jobMatch: { matched: 7, total: 9 } },
					{ code: "terms", matched: 7, total: 9 },
					"7 of 9 terms matched.",
				],
				[RESUME_PACKAGE, "editor", { changed: true }, { code: "edited", changed: true }, "Revised the draft."],
				[
					RESUME_PACKAGE,
					"review_1",
					{ reviewers: [review("A", "ran"), review("B", "failed")] },
					{ code: "reviewers", answered: 1, total: 2 },
					"1 of 2 recorded reviewers answered.",
				],
				[
					RESUME_PACKAGE,
					"triage_1",
					{ changed: false },
					{ code: "edited", changed: false },
					"No changes to the draft.",
				],
				[RESUME_PACKAGE, "review_2", { skipped: "private" }, { code: "skipped" }, "Skipped."],
				[RESUME_PACKAGE, "answers", { answers: ["private"] }, { code: "answers", drafted: 1 }, "1 answer drafted."],
				[
					RESUME_PACKAGE,
					"finish",
					{ targetingNotes: "private" },
					{ code: "note-prepared" },
					"Prepared the targeting note.",
				],
				[RESUME_PACKAGE, "editor", { other: "private" }, null, null],
				[
					ROLE_SEARCH,
					"setup",
					{ targetRoles: ["private", "private"] },
					{ code: "targets", roles: 2 },
					"Looking for 2 target roles.",
				],
				[
					ROLE_SEARCH,
					"find",
					{
						batches: [["private"], ["private", "private"]],
						over: 1,
						dropped: [{ count: 2 }, { count: 3 }],
						failed: ["private"],
						web: { failed: 1, cutShort: true },
					},
					{ code: "titles", titles: 3, over: 1, dropped: 5, companies: 1, web: { failed: 1, cutShort: true } },
					"3 new titles, 1 past the limit, 5 dropped on pay or office days, 1 company couldn't be read. 1 web search failed. Web search was cut short.",
				],
				[
					ROLE_SEARCH,
					"shortlist",
					{ picked: 5, missed: 0, waiting: 3, roles: ["private", "private"] },
					{ code: "shortlist", picked: 5, now: 2, waiting: 3, missed: 0 },
					"5 picked, 2 to read now, 3 waiting for the next search.",
				],
				[
					ROLE_SEARCH,
					"score",
					{ scored: 1, leftOut: 0, failed: 0, left: 1 },
					{ code: "scored", scored: 1, leftOut: 0, failed: 0, left: 1 },
					"1 scored, 1 left for the next search.",
				],
				[
					INTERVIEW_PREP,
					"setup",
					{ resume: { name: "Sent to Cascade", source: "sent", date: "2026-12-14T18:00:00.000Z" }, text: "private" },
					{ code: "review-read", resume: "Sent to Cascade", sent: true, month: 12, day: 14 },
					"Sent to Cascade, sent Dec 14, and the saved posting",
				],
				[
					INTERVIEW_PREP,
					"setup",
					{ resume: { name: "Base", source: "picked", date: "2026-02-28T18:00:00.000Z" } },
					{ code: "review-read", resume: "Base", sent: false, month: 2, day: 28 },
					"Base, edited Feb 28, and the saved posting",
				],
				[
					INTERVIEW_PREP,
					"review",
					{ reviewers: [review("A", "ran", { fit: 86 }), review("B", "failed"), review("C", "ran", { fit: 78 })] },
					{ code: "review-scores", scores: [86, 78] },
					"Fit 86% and 78%",
				],
				[
					INTERVIEW_PREP,
					"review",
					{ reviewers: [review("A", "ran", { fit: null }), review("B", "failed")] },
					{ code: "reviewers-done", done: 1, total: 2 },
					"1 of 2 reviewers are done",
				],
				// Searches from before today's counts.
				[ROLE_SEARCH, "setup", { roles: ["private"] }, { code: "chosen", roles: 1 }, "Chose 1 role."],
				[
					ROLE_SEARCH,
					"read",
					{ roles: [{ openChecked: true }, { openChecked: false }], closed: 2 },
					{ code: "opened", open: 1, closed: 2, unchecked: 1, notOne: 0, known: 0 },
					"1 open, 2 closed, 1 couldn't be checked.",
				],
				[
					ROLE_SEARCH,
					"terms",
					{ read: 0, failed: 1, left: 2 },
					{ code: "terms-read", read: 0, kept: 0, failed: 1, left: 2 },
					"0 read, 1 failed, 2 left for the next search.",
				],
				[
					ROLE_SEARCH,
					"finish",
					{ closed: 1, terms: 4, leftOut: 0, failed: 0, left: 0 },
					{ code: "found", terms: 4, scored: 0, good: 0, leftOut: 0, closed: 1, failed: 0, left: 0 },
					"4 with terms, 1 closed.",
				],
			];
			for (const [procedure, key, output, code, english] of cases) {
				const { steps } = await shown({ procedure, status: "completed" }, [{ key, status: "done", output }]);
				expect([steps[0]?.display.summaryCode, steps[0]?.display.summary]).toEqual([code, english]);
			}
			expect([...new Set(cases.flatMap(([, , , code]) => code?.code ?? []))].sort()).toEqual(
				runSummarySchema.options.map((option) => option.shape.code.value).sort(),
			);

			const round = [
				review("A", "ran", { independent: true }),
				review("B", "ran", { independent: false }),
				review("C", "limited"),
				review("D", "failed"),
				// From before reviews said whether they were independent.
				review("E", "ran"),
			];
			const { steps } = await shown({ status: "completed" }, [
				{ key: "review_1", status: "done", output: { reviewers: round } },
			]);
			expect(steps[0]?.display.members.map(({ letter, noteCode, note }) => [letter, noteCode, note])).toEqual([
				["A", null, null],
				["B", "shared-model", "Shares a model with another contributor."],
				["C", "provider-limit", "The provider limit prevented a review."],
				["D", "no-review", "No review was recorded."],
				["E", null, null],
			]);
		});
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
