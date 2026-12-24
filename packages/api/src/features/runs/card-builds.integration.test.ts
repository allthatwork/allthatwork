import type { StepContext, StepResult } from "./procedure";
import type { TargetingBuildStatus } from "@reactive-resume/schema/applications/data";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createRouterClient } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { db, withDatabasePool } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { truncateCascade } from "../../test-database";
import { applicationsRouter } from "../applications/router";
import { resumePackage } from "../build/procedure";
import { careerRouter } from "../career/router";
import { BUILD_RUN_ACTIVE, BUILDING_OUTSIDE, BUILT_IN_BUILDS_ON } from "./card-builds";
import { defineProcedure, needsInput, StepFailed } from "./procedure";
import { markResumeBuild, resumeBuild } from "./resume-build";
import { runsRouter } from "./router";
import { workNextRun } from "./worker";

// No wait before a thrown step is tried again, so a step can use up its tries within a test.
vi.mock("./limits", () => ({
	RUN_STEP_ATTEMPTS: 3,
	RUN_LEASE_MS: 60_000,
	RUN_HEARTBEAT_MS: 10_000,
	RUN_WORKER_IDLE_MS: 20,
	RUN_RETRY_DELAY_MS: 0,
	RUN_CLAIM_CANDIDATES: 20,
	RUN_ERROR_CHARS: 200,
	RUNS_FOR_APPLICATION_MAX: 50,
}));

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

/** Stub procedures: no step calls a model. */
function stubs() {
	const calls: Record<string, number> = {};
	const count = (key: string) => calls[key] ?? 0;
	const step = (key: string, result: (context: StepContext) => StepResult | Promise<StepResult>) => ({
		key,
		run: async (context: StepContext) => {
			calls[key] = count(key) + 1;
			return result(context);
		},
	});
	const control = {
		failReview: false,
		refuseReview: false,
		pauseReview: false,
		/** Holds the review step until released, so a test can act while a run works. */
		hold: null as Promise<void> | null,
	};
	const build = defineProcedure({
		name: "stub-build",
		steps: [
			step("draft", () => ({ output: { draft: "Package" } })),
			step("review", async (context) => {
				if (control.hold) await control.hold;
				if (control.failReview) throw new Error("The reviewer is down.");
				if (control.refuseReview) throw new StepFailed("The draft was refused.");
				if (control.pauseReview && context.input === null) return needsInput("Which lane?");
				return { output: { verdict: "ok" } };
			}),
		],
	});
	const other = defineProcedure({ name: "stub-other", steps: [step("only", () => ({ output: 1 }))] });
	return { build, other, control, count, registry: { [build.name]: build, [other.name]: other } };
}

describe.skipIf(!databaseUrl)("who builds a queued job", () => {
	let admin: Pool;
	let pool: Pool;
	const schemaName = `atw_builds_${randomUUID().replaceAll("-", "")}`;
	const users = {} as Record<"alice" | "bob", typeof tables.user.$inferSelect>;
	let stub: ReturnType<typeof stubs>;

	const inDb = <T>(work: () => Promise<T>) => withDatabasePool(pool, work);
	const client = (who: "alice" | "bob" = "alice") =>
		createRouterClient(
			{ applications: applicationsRouter, career: careerRouter, runs: runsRouter },
			{
				context: {
					locale: "en-US",
					reqHeaders: new Headers(),
					authentication: { user: users[who], method: "apiKey", permissions: ["read", "write", "delete"] },
				},
			},
		);

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${schemaName} -c statement_timeout=10000`,
		});
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
	}, 60_000);

	afterAll(async () => {
		markResumeBuild(null);
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	beforeEach(async () => {
		stub = stubs();
		markResumeBuild(stub.build, stub.registry);
		await truncateCascade(pool, ["user"]);
		const suffix = randomUUID().slice(0, 8);
		await inDb(async () => {
			for (const id of ["alice", "bob"] as const) {
				const [row] = await db
					.insert(tables.user)
					.values({
						id,
						name: `${id} Example`,
						email: `${id}@example.test`,
						username: `${id}-${suffix}`,
						displayUsername: `${id}-${suffix}`,
					})
					.returning();
				if (!row) throw new Error("No user");
				users[id] = row;
			}
			await db.insert(tables.application).values([
				{ id: "job", userId: "alice", company: "Fictional", role: "Engineer" },
				{ id: "job-2", userId: "alice", company: "Imaginary", role: "Engineer" },
				{ id: "bob-job", userId: "bob", company: "Fictional", role: "Engineer" },
			]);
		});
	});

	afterEach(() => {
		markResumeBuild(null);
	});

	/** A tested connection that is switched on: what "a usable connection" means. */
	const connect = (userId = "alice") =>
		db.insert(tables.aiProvider).values({
			userId,
			label: "Stand-in",
			provider: "openai-compatible",
			model: "stand-in",
			baseUrl: "http://127.0.0.1:9/v1",
			encryptedApiKey: "x",
			apiKeySalt: "x",
			apiKeyHash: "x",
			apiKeyPreview: "x",
			testStatus: "success",
			enabled: true,
			isDefault: true,
		});
	const switchBuilds = (on: boolean, who: "alice" | "bob" = "alice") =>
		client(who).career.updateProfile({ builtInBuilds: on });
	/** Built-in builds on, with a usable connection. */
	const turnOn = async () => {
		await connect();
		await switchBuilds(true);
	};
	const setStatus = (status: TargetingBuildStatus | null, id = "job", who: "alice" | "bob" = "alice") =>
		client(who).applications.update({ id, targetingBuildStatus: status });
	const statusOf = async (id = "job") => {
		const [row] = await db
			.select({ status: tables.application.targetingBuildStatus })
			.from(tables.application)
			.where(eq(tables.application.id, id));
		return row?.status ?? null;
	};
	const runsOf = (applicationId = "job") =>
		db
			.select()
			.from(tables.careerRun)
			.where(eq(tables.careerRun.applicationId, applicationId))
			.orderBy(tables.careerRun.createdAt);
	const runOf = async (id: string) => {
		const [run] = await db.select().from(tables.careerRun).where(eq(tables.careerRun.id, id));
		if (!run) throw new Error("No run");
		return run;
	};
	/** Works claims until the run stops waiting for a worker. */
	async function drive(runId: string, claims = 20) {
		for (let i = 0; i < claims; i++) {
			const run = await runOf(runId);
			if (run.status !== "queued" && run.status !== "running") return run;
			await workNextRun(stub.registry);
		}
		throw new Error("The run didn't settle");
	}
	const onlyRun = async (applicationId = "job") => {
		const runs = await runsOf(applicationId);
		expect(runs).toHaveLength(1);
		const [run] = runs;
		if (!run) throw new Error("No run");
		return run;
	};

	it("keeps legacy steps readable and never presents a stale output, checkpoint or raw error", () =>
		inDb(async () => {
			const id = "legacy";
			await db.insert(tables.careerRun).values({
				id,
				userId: "alice",
				procedure: resumePackage.name,
				status: "failed",
				error: "raw provider response",
			});
			await db.insert(tables.careerRunStep).values([
				{ runId: id, key: "old_key", position: 0, status: "done", output: null },
				{
					runId: id,
					key: "review_1",
					position: 1,
					status: "stale",
					model: "private",
					output: { reviewers: [{ letter: "A", status: "ran", fit: 98 }] },
				},
				{
					runId: id,
					key: "setup",
					position: 2,
					status: "failed",
					output: { kind: "resume-selection", workingCopyId: "private" },
				},
			]);
			const detail = await client().runs.get({ id });
			expect(detail.display).toMatchObject({
				subject: null,
				startedAt: null,
				durationMs: null,
				kept: [0],
				stoppedAt: 2,
				failure: "The run could not finish.",
				delivered: { resumeId: null, targetingNote: false },
			});
			expect(detail.steps[0]?.display.label).toBe("Step 1");
			for (const step of detail.steps.slice(1))
				expect(step).toMatchObject({
					output: null,
					display: { members: [], summary: null, model: null, durationMs: null },
				});
		}));

	it("explains model timeouts and unreadable replies without showing the reply or error suffix", () =>
		inDb(async () => {
			const { CallTimedOut } = await import("../build/model");
			const { SHORT_ROUND } = await import("../build/reviews");
			const { buildError, EDITOR_UNREADABLE, SUPPORT_REFUSED, TRIAGE_UNREADABLE } = await import("../build/errors");
			const timedOut =
				"The AI request timed out. Raise the time limit for one build call in Settings → AI → AI limits, or use a faster model, then retry this step.";
			const cases = [
				[buildError(new CallTimedOut(60)), timedOut],
				[`${SHORT_ROUND} 0 answered and 1 must; reviewer A (Local): ${buildError(new CallTimedOut(60))}`, timedOut],
				[`${SHORT_ROUND} 0 answered and 1 must; reviewer A (Local): Status 500`, "Too few reviewers answered."],
				[EDITOR_UNREADABLE, "The editor's reply couldn't be read. Retry to ask the editor for a new reply."],
				[TRIAGE_UNREADABLE, "Triage's reply couldn't be read. Retry to ask for a new triage reply."],
				[
					SUPPORT_REFUSED,
					"The draft states something your facts don't support. Retry writes a new draft. After changing facts, choose Start over.",
				],
			] as const;
			for (const [reason, expected] of cases) {
				const id = randomUUID();
				await db.insert(tables.careerRun).values({
					id,
					userId: "alice",
					procedure: resumePackage.name,
					status: "failed",
					error: `${reason} private model reply sk-test-secret`,
				});
				expect((await client().runs.get({ id })).display.failure).toBe(expected);
			}
		}));

	it("matches only a safe connection at the pause time, regardless of row order", () =>
		inDb(async () => {
			const until = "2099-01-01T01:00:00.000Z";
			const other = { connection: { label: "Other" }, until: "2099-01-01T02:00:00.000Z" };
			const valid = { connection: { label: "Alex's backup", id: "private-id" }, until };
			const unsafe = [
				{ connection: { label: "sk-test-secret" }, until },
				{ connection: { label: "Backup sk-test-secret" }, until },
				{ connection: { label: "Private".repeat(40) }, until },
				{ connection: { label: "Bearer private" }, until },
				{ connection: { label: "https://private.test" }, until },
				{ connection: null, until },
			];
			const pause = async (limited: unknown[]) => {
				const id = randomUUID();
				await db.insert(tables.careerRun).values({
					id,
					userId: "alice",
					procedure: resumePackage.name,
					status: "paused",
					pauseReason: { kind: "provider-limit", step: "draft", until, detail: { limited } },
				});
				return (await client().runs.get({ id })).display.pause;
			};
			const expected = { kind: "provider-limit", provider: "Alex's backup", until: new Date(until) };
			for (const rows of [
				[other, ...unsafe, valid],
				[valid, ...unsafe, other],
				[null, valid],
				[valid, null],
			]) {
				expect(await pause(rows)).toEqual(expected);
			}
			for (const rows of [
				[other],
				...unsafe.flatMap((row) => [
					[row, other],
					[other, row],
				]),
			]) {
				expect(await pause(rows)).toEqual({ ...expected, provider: null });
			}
		}));

	it("includes waits through read time and freezes elapsed time for terminal runs", () =>
		inDb(async () => {
			const startedAt = new Date("2030-01-01T00:00:00Z");
			const updatedAt = new Date("2030-01-01T00:01:00Z");
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				for (const status of ["queued", "running", "paused", "completed", "failed", "canceled"] as const) {
					const id = randomUUID();
					const pauseReason =
						status === "paused" ? { kind: "needs-input" as const, step: "setup", needs: "Posting" } : null;
					await db
						.insert(tables.careerRun)
						.values({ id, userId: "alice", procedure: resumePackage.name, status, updatedAt, pauseReason });
					await db
						.insert(tables.careerRunStep)
						.values({ runId: id, position: 0, key: "setup", startedAt, pauseReason });
					const terminal = ["completed", "failed", "canceled"].includes(status);
					for (const elapsed of [120_000, 180_000]) {
						vi.setSystemTime(startedAt.getTime() + elapsed);
						const { display } = await client().runs.get({ id });
						expect(display.durationMs, status).toBe(terminal ? 60_000 : elapsed);
						expect(display.finishedAt).toEqual(terminal ? updatedAt : null);
					}
				}
			} finally {
				vi.useRealTimers();
			}
		}));

	it("retries Editor at step five, resumes at a provider limit and cancels without repeating the draft", () =>
		inDb(async () => {
			const calls = [0, 0, 0, 0, 0];
			const until = new Date("2099-01-01T00:00:00Z");
			const build = defineProcedure({
				name: resumePackage.name,
				steps: resumePackage.steps.slice(0, 5).map(({ key }, i) => ({
					key,
					run: async (): Promise<StepResult> => {
						const attempt = (calls[i] ?? 0) + 1;
						calls[i] = attempt;
						if (i < 4) return { output: { private: "raw prompt" }, model: i === 1 ? "sample-model" : null };
						if (attempt === 1) throw new StepFailed("The editor broke a rule: raw prompt");
						return {
							pause: {
								kind: "provider-limit",
								until,
								detail: { limited: [{ connection: { label: "Work", id: "private-id" }, until: until.toISOString() }] },
							},
						};
					},
				})),
			});
			const registry = { [build.name]: build };
			markResumeBuild(build, registry);
			await turnOn();
			await setStatus("build");
			const { id } = await onlyRun();
			for (let i = 0; i < 5; i++) await workNextRun(registry);
			const api = client().runs;
			const failed = await api.get({ id });
			expect(failed).toMatchObject({
				status: "failed",
				display: {
					stoppedAt: 4,
					kept: [0, 1, 2, 3],
					failure: "The editor made a change that failed the claim check.",
					finishedAt: expect.any(Date),
				},
			});
			expect(failed.steps[4]?.display).toMatchObject({ label: "Editor", durationMs: expect.any(Number) });
			expect(failed.steps[1]?.display.model).toBe("sample-model");
			expect(JSON.stringify(failed.steps.map((s) => s.display))).not.toContain("raw prompt");
			await api.retry({ id });
			await workNextRun(registry);
			expect(calls).toEqual([1, 1, 1, 1, 2]);
			const paused = await api.get({ id });
			expect(paused.display).toMatchObject({
				failure: null,
				stoppedAt: 4,
				pause: { kind: "provider-limit", provider: "Work", until },
				finishedAt: null,
			});
			expect(JSON.stringify(paused)).not.toContain("private-id");
			await expect(api.resume({ id, input: "unwanted" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await api.resume({ id });
			await workNextRun(registry);
			expect(calls).toEqual([1, 1, 1, 1, 3]);
			await api.cancel({ id });
			expect(await api.get({ id })).toMatchObject({ status: "canceled", display: { pause: null, stoppedAt: null } });
			await expect(api.resume({ id })).rejects.toMatchObject({ code: "CONFLICT" });
			expect(await statusOf()).toBeNull();
		}));

	it("off: queuing a job starts nothing, and an outside agent can still set building", () =>
		inDb(async () => {
			await connect();
			expect((await client().career.profile()).builtInBuilds).toBe(false);
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "build" });
			expect(await runsOf()).toEqual([]);
			// The outside agent's claim, as today.
			await expect(setStatus("building")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			await setStatus("built");
			expect(await statusOf()).toBe("built");
			// Rebuild and Retry build while off: queued for the outside agent again, nothing starts here.
			await setStatus("build");
			await setStatus("failed");
			await setStatus("build");
			expect(await statusOf()).toBe("build");
			expect(await runsOf()).toEqual([]);
		}));

	it("on: queuing a job starts a run and the job reads building; when the stub run completes it reads built", () =>
		inDb(async () => {
			await turnOn();
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			const run = await onlyRun();
			expect(run).toMatchObject({ procedure: "stub-build", status: "queued", userId: "alice" });
			expect(await statusOf()).toBe("building");
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			expect(await statusOf()).toBe("built");
			expect(stub.count("draft")).toBe(1);
			expect(stub.count("review")).toBe(1);
		}));

	it("on: an outside agent's update that sets building is refused through the API with a message that says why", () =>
		inDb(async () => {
			await turnOn();
			const refusal = await setStatus("building").catch((error: unknown) => error);
			expect(refusal).toMatchObject({
				code: "CONFLICT",
				data: { reason: BUILT_IN_BUILDS_ON },
				message: expect.stringContaining("Built-in builds are on for this account"),
			});
			expect((refusal as Error).message).toContain("turn off");
			expect((refusal as Error).message).toContain("builtInBuilds set to false");
			expect(await statusOf()).toBeNull();
			expect(await runsOf()).toEqual([]);
			// A queued job too: ATW started it, so claiming it is refused.
			await setStatus("build");
			await expect(setStatus("building", "job")).rejects.toMatchObject({ data: { reason: BUILD_RUN_ACTIVE } });
			// A job created already claimed is a claim too.
			await expect(
				client().applications.create({ company: "New", role: "Engineer", targetingBuildStatus: "building" }),
			).rejects.toMatchObject({ data: { reason: BUILT_IN_BUILDS_ON } });
			// Switched off again, the same claim works as today.
			await switchBuilds(false);
			await expect(setStatus("building", "job-2")).resolves.toMatchObject({ targetingBuildStatus: "building" });
		}));

	it("a job an outside agent claimed before the switch went on can still be saved as building, and finished", () =>
		inDb(async () => {
			await connect();
			await setStatus("building");
			await switchBuilds(true);
			await expect(setStatus("building")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			await expect(setStatus("built")).resolves.toMatchObject({ targetingBuildStatus: "built" });
			expect(await runsOf()).toEqual([]);
		}));

	it("queuing a job an outside agent is building is refused while built-in builds are on, so it never has two builders", () =>
		inDb(async () => {
			await connect();
			await setStatus("building");
			await switchBuilds(true);
			await expect(setStatus("build")).rejects.toMatchObject({ code: "CONFLICT", data: { reason: BUILDING_OUTSIDE } });
			expect(await statusOf()).toBe("building");
			expect(await runsOf()).toEqual([]);
			// Taken back from the agent (cleared), it can be queued here.
			await setStatus(null);
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			expect(await runsOf()).toHaveLength(1);
		}));

	it("two queues of the same job at once start one run", () =>
		inDb(async () => {
			await turnOn();
			const results = await Promise.all([setStatus("build"), setStatus("build")]);
			expect(results.map((result) => result.targetingBuildStatus)).toEqual(["building", "building"]);
			expect(await runsOf()).toHaveLength(1);
		}));

	it("a run that fails because its procedure is gone leaves the job failed", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const run = await onlyRun();
			await workNextRun({});
			expect(await runOf(run.id)).toMatchObject({ status: "failed" });
			expect(await statusOf()).toBe("failed");
		}));

	it("a banned account's build run is canceled and its job reads not queued", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const run = await onlyRun();
			await db.update(tables.user).set({ banned: true }).where(eq(tables.user.id, "alice"));
			expect(await workNextRun(stub.registry)).toBe(false);
			expect(await runOf(run.id)).toMatchObject({ status: "canceled" });
			expect(await statusOf()).toBeNull();
		}));

	it("off after a failed build: Retry build queues the job for an outside agent and retries nothing here", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			const run = await onlyRun();
			await drive(run.id);
			expect(await statusOf()).toBe("failed");
			await switchBuilds(false);
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "build" });
			expect(await runOf(run.id)).toMatchObject({ status: "failed" });
			expect(await workNextRun(stub.registry)).toBe(false);
		}));

	it("a step that fails the run at once (StepFailed) leaves the job failed after one try", () =>
		inDb(async () => {
			await turnOn();
			stub.control.refuseReview = true;
			await setStatus("build");
			const run = await onlyRun();
			expect(await drive(run.id)).toMatchObject({ status: "failed", error: "The draft was refused." });
			expect(await statusOf()).toBe("failed");
			expect(stub.count("review")).toBe(1);
		}));

	it("a failed run leaves the job failed, and Retry build continues the same run at the failed step", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			const run = await onlyRun();
			expect(await drive(run.id)).toMatchObject({ status: "failed", error: "The reviewer is down." });
			expect(await statusOf()).toBe("failed");
			expect(stub.count("draft")).toBe(1);
			expect(stub.count("review")).toBe(3);

			stub.control.failReview = false;
			// The Retry build link sets `build`.
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			expect(await onlyRun()).toMatchObject({ id: run.id, status: "queued" });
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			// The draft wasn't written again: the run went on at the review.
			expect(stub.count("draft")).toBe(1);
			expect(stub.count("review")).toBe(4);
			expect(await statusOf()).toBe("built");
		}));

	it("Retry build queues the failed run and reports it once when the first outbox insert fails", () =>
		inDb(async () => {
			const { retryReports } = await import("../dorel/reports");
			const build = defineProcedure({ name: resumePackage.name, steps: stub.build.steps });
			const registry = { [build.name]: build };
			markResumeBuild(build, registry);
			await turnOn();
			stub.control.refuseReview = true;
			await setStatus("build");
			await workNextRun(registry);
			await workNextRun(registry);
			const failed = await onlyRun();
			expect(failed.status).toBe("failed");

			// A sequence advances even when the failed insert rolls back to its savepoint.
			await pool.query(`
				create sequence retry_attempt;
				create function reject_first_retry() returns trigger language plpgsql as $$
				begin
					if nextval('retry_attempt') = 1 then raise exception 'Unavailable'; end if;
					return new;
				end $$;
				create trigger fail_once before insert on career_run_report for each row execute function reject_first_retry();
			`);
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "building" });
				expect(await onlyRun()).toMatchObject({ id: failed.id, status: "queued" });
				expect(log).toHaveBeenCalledWith(expect.stringContaining("Retrying after commit"));
			} finally {
				log.mockRestore();
				await pool.query(
					"drop trigger fail_once on career_run_report; drop function reject_first_retry(); drop sequence retry_attempt",
				);
			}
			await retryReports({ userId: "alice", applicationId: "job" });
			const messages = await db.select().from(tables.agentMessage).orderBy(tables.agentMessage.sequence);
			expect(messages.map((message) => message.id)).toEqual([
				`build:${failed.id}:${failed.attempts}:failed`,
				`build:${failed.id}:${failed.attempts}:retry`,
			]);
			expect(messages[1]?.uiMessage.parts).toEqual([
				{ type: "text", text: expect.stringContaining("You pressed Retry on the application.") },
				{ type: "data-run", data: { runId: failed.id, event: expect.objectContaining({ kind: "retry" }) } },
			]);
		}));

	it("a paused run leaves the job building, and resuming it through the runs procedures finishes the build", () =>
		inDb(async () => {
			await turnOn();
			stub.control.pauseReview = true;
			await setStatus("build");
			const run = await onlyRun();
			expect(await drive(run.id)).toMatchObject({ status: "paused" });
			expect(await statusOf()).toBe("building");
			await client().runs.resume({ id: run.id, input: "Platform" });
			expect(await statusOf()).toBe("building");
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			expect(await statusOf()).toBe("built");
		}));

	it("a job that moved on from a failed run gets a new run when queued, not the old one", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			const failed = await onlyRun();
			await drive(failed.id);
			stub.control.failReview = false;
			// Marked built from outside, then rebuilt: a new run, from the first step.
			await setStatus("built");
			await setStatus("build");
			const runs = await runsOf();
			expect(runs.map((run) => run.status)).toEqual(["failed", "queued"]);
			await drive(runs[1]?.id ?? "");
			expect(stub.count("draft")).toBe(2);
			expect(await statusOf()).toBe("built");
		}));

	it.each(["canceled", "failed", "completed"] as const)(
		"refuses a delayed rebuild after a newer run was %s",
		(outcome) =>
			inDb(async () => {
				await turnOn();
				await setStatus("build");
				const first = await onlyRun();
				await drive(first.id);
				const request = {
					id: "job",
					targetingBuildStatus: "build",
					expectedBuild: { runId: first.id, status: "completed" },
				} as const;
				// Two windows reviewed the same completed package. One gets there first.
				await client().applications.update(request);
				const next = (await runsOf())[1];
				if (!next) throw new Error("Missing rebuild");
				if (outcome === "canceled") await client().runs.cancel({ id: next.id });
				else {
					stub.control.refuseReview = outcome === "failed";
					await drive(next.id);
				}
				const before = await statusOf();
				await expect(client().applications.update(request)).rejects.toMatchObject({ code: "CONFLICT" });
				expect(await statusOf()).toBe(before);
				expect((await runsOf()).map((run) => run.status)).toEqual(["completed", outcome]);
			}),
	);

	describe("Start over", () => {
		const startOver = (runId: string, who: "alice" | "bob" = "alice", id = "job") =>
			client(who).applications.update({
				id,
				targetingBuildStatus: "build",
				expectedBuild: { runId, status: "failed" },
			});
		/** A job whose newest build failed, with built-in builds on. */
		const failedBuild = async () => {
			await turnOn();
			stub.control.refuseReview = true;
			await setStatus("build");
			const failed = await drive((await onlyRun()).id);
			expect(failed.status).toBe("failed");
			stub.control.refuseReview = false;
			return failed;
		};
		const everything = async () => ({
			jobs: await db.select().from(tables.application).orderBy(tables.application.id),
			runs: await db.select().from(tables.careerRun).orderBy(tables.careerRun.id),
			steps: await db.select().from(tables.careerRunStep).orderBy(tables.careerRunStep.id),
		});
		/** The request is refused, and no job, run or step changed. */
		const refuses = async (request: () => Promise<unknown>) => {
			const before = await everything();
			await expect(request()).rejects.toMatchObject({
				code: "CONFLICT",
				message: "The build changed. Check the latest build before starting a new one.",
			});
			expect(await everything()).toEqual(before);
		};
		const run = (values: Partial<typeof tables.careerRun.$inferInsert>) => ({
			userId: "alice",
			applicationId: "job",
			procedure: "stub-build",
			...values,
		});

		it("reads the raised length and the edited resume in a new run, where Retry fails again on the old length", () =>
			inDb(async () => {
				const targets: number[] = [];
				const [setup] = resumePackage.steps;
				if (!setup) throw new Error("No setup step");
				const build = defineProcedure({
					name: resumePackage.name,
					steps: [
						setup,
						{
							key: "fit_draft",
							reads: ["setup"],
							run: async ({ inputs }) => {
								const { pageTarget } = inputs.setup as { pageTarget: number };
								targets.push(pageTarget);
								if (pageTarget < 2) throw new StepFailed("The layout still fails after three fixes: length");
								return { output: null };
							},
						},
					],
				});
				const registry = { [build.name]: build };
				markResumeBuild(build, registry);
				stub.registry = registry as unknown as typeof stub.registry;
				await turnOn();
				await db.insert(tables.resume).values({
					id: "base",
					userId: "alice",
					name: "Base",
					slug: "base",
					data: { ...defaultResumeData, basics: { ...defaultResumeData.basics, headline: "Before" } },
				});
				await db
					.update(tables.application)
					.set({ jobDescription: "A posting." })
					.where(eq(tables.application.id, "job"));
				await db.update(tables.user).set({ resumePages: 1 }).where(eq(tables.user.id, "alice"));
				await setStatus("build");
				const failed = await drive((await onlyRun()).id);
				expect(failed).toMatchObject({ status: "failed", error: "The layout still fails after three fixes: length" });

				await db.update(tables.user).set({ resumePages: 2 }).where(eq(tables.user.id, "alice"));
				await db
					.update(tables.resume)
					.set({ data: { ...defaultResumeData, basics: { ...defaultResumeData.basics, headline: "After" } } })
					.where(eq(tables.resume.id, "base"));
				// A plain `build` retries the same run, with what it read at its start.
				await setStatus("build");
				expect(await onlyRun()).toMatchObject({ id: failed.id, status: "queued" });
				expect((await drive(failed.id)).status).toBe("failed");
				expect(targets).toEqual([1, 1]);

				const before = await runOf(failed.id);
				await expect(startOver(failed.id)).resolves.toMatchObject({ targetingBuildStatus: "building" });
				const [first, second, ...more] = await runsOf();
				expect(more).toEqual([]);
				expect(first).toEqual(before);
				expect(second).toMatchObject({ status: "queued" });
				expect((await drive(second?.id ?? "")).status).toBe("completed");
				expect(targets).toEqual([1, 1, 2]);
				expect(await runOf(failed.id)).toEqual(before);
				const setups = await db
					.select({ runId: tables.careerRunStep.runId, output: tables.careerRunStep.output })
					.from(tables.careerRunStep)
					.where(eq(tables.careerRunStep.key, "setup"));
				const read = (id?: string) =>
					setups.find((step) => step.runId === id)?.output as {
						copyId: string;
						base: { basics: { headline: string } };
					};
				expect(read(first?.id).base.basics.headline).toBe("Before");
				expect(read(second?.id).base.basics.headline).toBe("After");
				// One copy: the new run took over the failed run's, started again from the edited resume.
				const copies = await db
					.select({ id: tables.resume.id, isLocked: tables.resume.isLocked, data: tables.resume.data })
					.from(tables.resume)
					.where(eq(tables.resume.applicationId, "job"));
				expect(read(second?.id).copyId).toBe(read(first?.id).copyId);
				expect(copies).toMatchObject([
					{ id: read(first?.id).copyId, isLocked: false, data: { basics: { headline: "After" } } },
				]);
			}));

		it.each(["queued", "running", "paused", "failed", "completed", "canceled"] as const)(
			"starts nothing once a newer run is %s",
			(status) =>
				inDb(async () => {
					const failed = await failedBuild();
					await db
						.insert(tables.careerRun)
						.values(run({ status, createdAt: new Date(failed.createdAt.getTime() + 1000) }));
					// The job still reads failed, so the runs alone must refuse it.
					await refuses(() => startOver(failed.id));
				}),
		);

		it.each([null, "build", "building", "built"] as const)("starts nothing once the job reads %s", (status) =>
			inDb(async () => {
				const failed = await failedBuild();
				await db
					.update(tables.application)
					.set({ targetingBuildStatus: status })
					.where(eq(tables.application.id, "job"));
				await refuses(() => startOver(failed.id));
			}),
		);

		it.each(["queued", "running", "paused", "completed", "canceled"] as const)(
			"starts nothing when the run named is %s",
			(status) =>
				inDb(async () => {
					const failed = await failedBuild();
					await db.update(tables.careerRun).set({ status }).where(eq(tables.careerRun.id, failed.id));
					await refuses(() => startOver(failed.id));
				}),
		);

		it("starts nothing for a failed run of another job, account or procedure, or an unknown one", () =>
			inDb(async () => {
				const failed = await failedBuild();
				await db
					.insert(tables.careerRun)
					.values([
						run({ id: "other-job", applicationId: "job-2", status: "failed" }),
						run({ id: "other-account", userId: "bob", applicationId: "bob-job", status: "failed" }),
						run({ id: "other-procedure", procedure: "stub-other", status: "failed" }),
					]);
				for (const id of ["other-job", "other-account", "other-procedure", "unknown"])
					await refuses(() => startOver(id));
				const before = await everything();
				await expect(startOver(failed.id, "bob")).rejects.toMatchObject({ code: "NOT_FOUND" });
				expect(await everything()).toEqual(before);
			}));

		it.each(["server", "account", "connection"])("starts nothing with built-in builds off for the %s", (off) =>
			inDb(async () => {
				const failed = await failedBuild();
				if (off === "server") markResumeBuild(null);
				else if (off === "account") await switchBuilds(false);
				else await db.update(tables.aiProvider).set({ enabled: false });
				await refuses(() => startOver(failed.id));
			}),
		);

		it("starts one run when the same request arrives twice, one after the other or at once", () =>
			inDb(async () => {
				const failed = await failedBuild();
				const results = await Promise.allSettled([startOver(failed.id), startOver(failed.id)]);
				expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
				expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
				expect((await runsOf()).map((row) => row.status)).toEqual(["failed", "queued"]);
				await refuses(() => startOver(failed.id));
			}));

		it("saves none of the request's other fields when it is refused, and needs build with it", () =>
			inDb(async () => {
				const failed = await failedBuild();
				await setStatus(null);
				const expectedBuild = { runId: failed.id, status: "failed" } as const;
				await refuses(() =>
					client().applications.update({ id: "job", notes: "New", targetingBuildStatus: "build", expectedBuild }),
				);
				await expect(
					client().applications.update({ id: "job", targetingBuildStatus: null, expectedBuild }),
				).rejects.toMatchObject({ code: "BAD_REQUEST" });
			}));
	});

	it("a procedure the server's worker doesn't run can't be marked as the resume build", () => {
		const loose = defineProcedure({ name: "loose", steps: [{ key: "only", run: async () => ({ output: 1 }) }] });
		expect(() => markResumeBuild(loose)).toThrow("isn't among the procedures the worker runs");
		expect(() => markResumeBuild(loose, stub.registry)).toThrow();
		// The earlier mark stands.
		expect(resumeBuild()).toBe(stub.build);
	});

	it("an older failed build run can't be retried beside a newer one, so clearing the job and an outside claim leave nothing running here", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			const older = await onlyRun();
			await drive(older.id);
			// Marked built from outside, then rebuilt: a newer run, which fails too.
			await setStatus("built");
			await setStatus("build");
			const newer = (await runsOf()).at(-1);
			if (!newer || newer.id === older.id) throw new Error("No newer run");
			await drive(newer.id);
			expect(await statusOf()).toBe("failed");
			await expect(client().runs.retry({ id: older.id })).rejects.toMatchObject({
				code: "CONFLICT",
				data: { reason: "run-superseded" },
			});
			expect(await runOf(older.id)).toMatchObject({ status: "failed" });
			// The verdict's sequence goes on: clear the job, switch off, claim from outside. Nothing here builds it.
			await setStatus(null);
			await switchBuilds(false);
			await expect(setStatus("building")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			expect((await runsOf()).map((run) => run.status)).toEqual(["failed", "failed"]);
			expect(await workNextRun(stub.registry)).toBe(false);
			expect(await statusOf()).toBe("building");
		}));

	it("the newest failed build run can still be retried through the runs procedures", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			await drive((await onlyRun()).id);
			await setStatus("built");
			await setStatus("build");
			const newer = (await runsOf()).at(-1);
			if (!newer) throw new Error("No newer run");
			await drive(newer.id);
			stub.control.failReview = false;
			const draftsBefore = stub.count("draft");
			await client().runs.retry({ id: newer.id });
			expect(await statusOf()).toBe("building");
			expect(await drive(newer.id)).toMatchObject({ status: "completed" });
			expect(stub.count("draft")).toBe(draftsBefore);
			expect(await statusOf()).toBe("built");
		}));

	it("clearing a job cancels its active build run, even when a newer run of it exists", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			const older = await onlyRun();
			await drive(older.id);
			await setStatus("built");
			await setStatus("build");
			const newer = (await runsOf()).at(-1);
			if (!newer) throw new Error("No newer run");
			await drive(newer.id);
			// A state the procedures no longer allow (an older run active beside a newer one), set by hand: clearing
			// the job and an outside claim still find the active run, not the newest.
			await db.update(tables.careerRun).set({ status: "queued", error: null }).where(eq(tables.careerRun.id, older.id));
			await db
				.update(tables.application)
				.set({ targetingBuildStatus: "building" })
				.where(eq(tables.application.id, "job"));
			await switchBuilds(false);
			await expect(setStatus("building")).rejects.toMatchObject({ data: { reason: BUILD_RUN_ACTIVE } });
			await setStatus(null);
			expect(await runOf(older.id)).toMatchObject({ status: "canceled" });
			expect(await statusOf()).toBeNull();
		}));

	it("a CSV import queues jobs like any queue, and a row that claims one is refused while on", () =>
		inDb(async () => {
			await turnOn();
			await client().applications.import({
				items: [
					{ company: "Queued Co", role: "Engineer", targetingBuildStatus: "build" },
					{ company: "Built Co", role: "Engineer", targetingBuildStatus: "built" },
				],
			});
			const imported = await db
				.select({ id: tables.application.id, company: tables.application.company })
				.from(tables.application)
				.where(eq(tables.application.userId, "alice"));
			const id = (company: string) => imported.find((row) => row.company === company)?.id ?? "";
			expect(await statusOf(id("Queued Co"))).toBe("building");
			expect(await runsOf(id("Queued Co"))).toHaveLength(1);
			expect(await statusOf(id("Built Co"))).toBe("built");
			expect(await runsOf(id("Built Co"))).toEqual([]);
			await expect(
				client().applications.import({
					items: [{ company: "Claimed Co", role: "Engineer", targetingBuildStatus: "building" }],
				}),
			).rejects.toMatchObject({ data: { reason: BUILT_IN_BUILDS_ON } });
		}));

	it("Rebuild on a built job starts a new run", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const first = await onlyRun();
			await drive(first.id);
			expect(await statusOf()).toBe("built");
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			const runs = await runsOf();
			expect(runs.map((run) => run.status)).toEqual(["completed", "queued"]);
			expect(runs[1]?.id).not.toBe(first.id);
			await drive(runs[1]?.id ?? "");
			expect(await statusOf()).toBe("built");
		}));

	it("clearing a building job cancels its run, and nothing more is saved for it", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const run = await onlyRun();
			await expect(setStatus(null)).resolves.toMatchObject({ targetingBuildStatus: null });
			expect(await runOf(run.id)).toMatchObject({ status: "canceled" });
			expect(await workNextRun(stub.registry)).toBe(false);
			expect(await statusOf()).toBeNull();
			expect(stub.count("draft")).toBe(0);
		}));

	it("while a job is built here, a build status other than queued or cleared is refused", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			// Queuing it again changes nothing.
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			expect(await runsOf()).toHaveLength(1);
			for (const status of ["built", "failed", "building"] as const)
				await expect(setStatus(status)).rejects.toMatchObject({ code: "CONFLICT", data: { reason: BUILD_RUN_ACTIVE } });
			expect(await statusOf()).toBe("building");
		}));

	it("a build paused when the switch goes off still resumes and finishes, and its job follows it", () =>
		inDb(async () => {
			await turnOn();
			stub.control.pauseReview = true;
			await setStatus("build");
			const run = await onlyRun();
			expect(await drive(run.id)).toMatchObject({ status: "paused" });
			await switchBuilds(false);
			expect(await runOf(run.id)).toMatchObject({ status: "paused" });
			expect(await statusOf()).toBe("building");
			await expect(setStatus("building")).rejects.toMatchObject({ data: { reason: BUILD_RUN_ACTIVE } });
			await client().runs.resume({ id: run.id, input: "Platform" });
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			expect(await statusOf()).toBe("built");
		}));

	it("switching built-in builds off leaves a build already running here to finish, and an outside claim of it is refused", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const run = await onlyRun();
			await switchBuilds(false);
			// Turning it off cancels nothing; an outside claim is refused until the run ends, saying how to cancel it.
			expect(await runOf(run.id)).toMatchObject({ status: "queued" });
			const refusal = await setStatus("building").catch((error: unknown) => error);
			expect(refusal).toMatchObject({ data: { reason: BUILD_RUN_ACTIVE } });
			expect((refusal as Error).message).toContain("A build is still running on this job");
			expect((refusal as Error).message).toContain("Cancel it from the job");
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			expect(await statusOf()).toBe("built");
			// From here on the switch is off: a new queue waits for the outside agent.
			await setStatus("build");
			expect(await runsOf()).toHaveLength(1);
			expect(await statusOf()).toBe("build");
		}));

	it("with no usable connection, or no procedure marked as the resume build, queuing starts nothing", () =>
		inDb(async () => {
			// Switched on with no connection: off as the screen shows it, so an outside agent can still claim the job.
			await switchBuilds(true);
			await expect(setStatus("build")).resolves.toMatchObject({ targetingBuildStatus: "build" });
			expect(await runsOf()).toEqual([]);
			await expect(setStatus("building")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			expect(await runsOf()).toEqual([]);
			// A connection that is switched off isn't usable either, nor one whose test failed.
			await connect();
			await db.update(tables.aiProvider).set({ enabled: false });
			await setStatus("build", "job-2");
			expect(await runsOf("job-2")).toEqual([]);
			expect(await statusOf("job-2")).toBe("build");
			await db.update(tables.aiProvider).set({ enabled: true, testStatus: "failure" });
			await setStatus(null, "job-2");
			await setStatus("build", "job-2");
			expect(await runsOf("job-2")).toEqual([]);
			await db.update(tables.aiProvider).set({ testStatus: "success" });
			// Usable, but no procedure marked: the switch means nothing, and an outside claim works.
			await db.update(tables.aiProvider).set({ enabled: true });
			markResumeBuild(null);
			await setStatus("build", "job-2");
			expect(await runsOf("job-2")).toEqual([]);
			await expect(setStatus("building", "job-2")).resolves.toMatchObject({ targetingBuildStatus: "building" });
			expect(await statusOf("job-2")).toBe("building");
		}));

	it("Trash cancels a job's build and Restore brings it back not queued, starting nothing", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const run = await onlyRun();
			await client().applications.trash({ id: "job" });
			expect(await runOf(run.id)).toMatchObject({ status: "canceled" });
			expect(await statusOf()).toBeNull();
			const [trashed] = await db
				.select({ trashedAt: tables.application.trashedAt })
				.from(tables.application)
				.where(eq(tables.application.id, "job"));
			await client().applications.restore({ id: "job", trashedAt: trashed?.trashedAt ?? new Date() });
			expect(await statusOf()).toBeNull();
			expect(await runsOf()).toHaveLength(1);
			expect(await workNextRun(stub.registry)).toBe(false);
			// A job an outside agent builds keeps its status through Trash.
			await switchBuilds(false);
			await setStatus("building", "job-2");
			await client().applications.trash({ id: "job-2" });
			expect(await statusOf("job-2")).toBe("building");
		}));

	it("the runs procedures read and change only the caller's own runs", () =>
		inDb(async () => {
			await turnOn();
			await setStatus("build");
			const run = await onlyRun();
			const mine = await client().runs.get({ id: run.id });
			expect(mine).toMatchObject({ id: run.id, status: "queued", applicationId: "job" });
			expect(mine.steps.map((step) => step.key)).toEqual(["draft", "review"]);
			await expect(client().runs.forApplication({ applicationId: "job" })).resolves.toMatchObject([{ id: run.id }]);
			for (const call of [
				() => client("bob").runs.get({ id: run.id }),
				() => client("bob").runs.forApplication({ applicationId: "job" }),
				() => client("bob").runs.resume({ id: run.id }),
				() => client("bob").runs.retry({ id: run.id }),
				() => client("bob").runs.cancel({ id: run.id }),
			])
				await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(await runOf(run.id)).toMatchObject({ status: "queued" });
			// The owner's cancel stops it, and the job reads not queued.
			await client().runs.cancel({ id: run.id });
			expect(await runOf(run.id)).toMatchObject({ status: "canceled" });
			expect(await statusOf()).toBeNull();
		}));

	it("a failed build run is retried through the runs procedures only while the job still reads failed", () =>
		inDb(async () => {
			await turnOn();
			stub.control.failReview = true;
			await setStatus("build");
			const run = await onlyRun();
			await drive(run.id);
			expect(await statusOf()).toBe("failed");
			// The user cleared it and an outside agent took it: retrying the old run would build it twice.
			await setStatus(null);
			await switchBuilds(false);
			await setStatus("building");
			await expect(client().runs.retry({ id: run.id })).rejects.toMatchObject({ code: "CONFLICT" });
			expect(await runOf(run.id)).toMatchObject({ status: "failed" });
			expect(await statusOf()).toBe("building");
			// While it still reads failed, the retry goes on at the failed step and the job reads building.
			await setStatus("failed");
			stub.control.failReview = false;
			await client().runs.retry({ id: run.id });
			expect(await statusOf()).toBe("building");
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			expect(stub.count("draft")).toBe(1);
			expect(await statusOf()).toBe("built");
		}));

	it("a run of another procedure on a job doesn't touch the job's build status", () =>
		inDb(async () => {
			const { runsService } = await import("./service");
			await setStatus("build");
			const run = await runsService.startRun(
				{ userId: "alice", procedure: "stub-other", applicationId: "job" },
				stub.registry,
			);
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			expect(await statusOf()).toBe("build");
		}));

	it("a job created queued starts like any queued job while built-in builds are on", () =>
		inDb(async () => {
			await turnOn();
			const id = await client().applications.create({
				company: "New",
				role: "Engineer",
				targetingBuildStatus: "build",
			});
			expect(await statusOf(id)).toBe("building");
			expect(await runsOf(id)).toHaveLength(1);
			await switchBuilds(false);
			const later = await client().applications.create({
				company: "Later",
				role: "Engineer",
				targetingBuildStatus: "build",
			});
			expect(await statusOf(later)).toBe("build");
			expect(await runsOf(later)).toEqual([]);
		}));

	it("a run that ends while the job is being edited waits for the edit, then moves the job, keeping the edit", () =>
		inDb(async () => {
			await turnOn();
			let release = () => {};
			stub.control.hold = new Promise<void>((resolve) => {
				release = resolve;
			});
			await setStatus("build");
			const run = await onlyRun();
			// One claim writes the draft; the next holds at the review step.
			await workNextRun(stub.registry);
			const working = workNextRun(stub.registry);
			await until(async () => stub.count("review") === 1);
			// An edit of the job holds the account's lock, as every application write does.
			const edit = await pool.connect();
			try {
				await edit.query("BEGIN");
				await edit.query("SELECT id FROM \"user\" WHERE id = 'alice' FOR NO KEY UPDATE");
				await edit.query("UPDATE application SET notes = 'Edited meanwhile' WHERE id = 'job'");
				stub.control.hold = null;
				release();
				// The worker's save of the finished step waits for the edit's lock.
				await until(writerWaits);
				expect(await statusOf()).toBe("building");
				await edit.query("COMMIT");
			} finally {
				edit.release();
			}
			await working;
			expect(await drive(run.id)).toMatchObject({ status: "completed" });
			const [job] = await db
				.select({ status: tables.application.targetingBuildStatus, notes: tables.application.notes })
				.from(tables.application)
				.where(and(eq(tables.application.id, "job"), eq(tables.application.userId, "alice")));
			expect(job).toEqual({ status: "built", notes: "Edited meanwhile" });
		}));

	/** A connection waits for a row lock on this suite's account table: the worker's save is blocked. */
	async function writerWaits() {
		const { rows } = await db.execute<{ waiting: boolean }>(sql`select exists (
			select 1 from pg_locks tuple join pg_locks waiting on waiting.pid = tuple.pid and not waiting.granted
			where tuple.locktype = 'tuple' and tuple.relation = '"user"'::regclass
		) as waiting`);
		return Boolean(rows[0]?.waiting);
	}
	async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
		const end = performance.now() + ms;
		while (!(await check())) {
			if (performance.now() > end) throw new Error("Timed out");
			await sleep(25);
		}
	}
});
