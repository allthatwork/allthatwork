import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as t from "@reactive-resume/db/schema";
import { needsInput, providerLimit, StepFailed } from "../runs/procedure";

const fixture = vi.hoisted(() => ({
	db: undefined as ReturnType<typeof drizzle> | undefined,
	email: vi.fn(async () => true),
}));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("@reactive-resume/email/transport", () => ({ sendCareerNotification: fixture.email }));
const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("build reports", () => {
	const schema = "reports_" + randomUUID().replaceAll("-", "");
	const userId = "alice";
	const applicationId = "job";
	const procedure = "resume-package";
	let pool: Pool;
	let admin: Pool;
	let db: ReturnType<typeof drizzle>;
	let threads: typeof import("../agent/service").agentService.threads;
	let runs: typeof import("../runs/service").runsService;
	let work: typeof import("../runs/worker").workNextRun;
	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query("create schema " + schema);
		pool = new Pool({
			connectionString: databaseUrl,
			options: "-c search_path=" + schema + " -c statement_timeout=10000",
		});
		db = fixture.db = drizzle({ client: pool });
		const root = new URL("../../../../../migrations/", import.meta.url);
		for (const dir of (await readdir(root)).filter((d) => /^\d+_/.test(d)).sort()) {
			const sql = (await readFile(new URL(dir + "/migration.sql", root), "utf8")).replaceAll('"public".', "");
			if (dir.endsWith("_thread_read")) {
				await pool.query(`insert into "user"(id,name,email,username,display_username) values ('legacy','legacy','legacy@example.test','legacy','legacy');
 insert into agent_threads(id,user_id,title,last_message_at) values('legacy','legacy','Old','2025-01-01 00:00Z')`);
			}
			await pool.query(sql);
		}
		threads = (await import("../agent/service")).agentService.threads;
		runs = (await import("../runs/service")).runsService;
		work = (await import("../runs/worker")).workNextRun;
	}, 60000);
	afterAll(async () => {
		await pool?.end();
		await admin?.query("drop schema if exists " + schema + " cascade");
		await admin?.end();
	});

	beforeEach(async () => {
		fixture.email.mockClear();
		await db.delete(t.user).where(eq(t.user.id, userId));
		await db.insert(t.user).values({
			id: userId,
			name: userId,
			email: "alice@example.test",
			emailVerified: true,
			username: randomUUID(),
			displayUsername: userId,
			timezone: "America/Los_Angeles",
		});
		await db.insert(t.application).values({ id: applicationId, userId, company: "Fictional", role: "Editor" });
	});
	const list = () => threads.list({ userId });
	const messages = async () =>
		(
			await db.select().from(t.agentMessage).where(eq(t.agentMessage.userId, userId)).orderBy(t.agentMessage.sequence)
		).map((r) => r.uiMessage);
	const start = { userId, applicationId, procedure };
	it("marks old conversations read during migration", async () => {
		const [row] = await db.select().from(t.agentThread).where(eq(t.agentThread.id, "legacy"));
		expect(row?.lastReadAt).toEqual(new Date("2025-01-01T00:00:00Z"));
	});

	it("reports pause, resume, failure, retry and finish once each, and emails only when needed", async () => {
		await db
			.insert(t.careerSchedule)
			.values({ userId, kind: "discovery", enabled: true, email: true, nextRunAt: new Date() });
		let n = 0;
		const registry = {
			[procedure]: {
				name: procedure,
				steps: [
					{
						key: "setup",
						run: async () => {
							if (++n === 1) return needsInput("PRIVATE");
							if (n === 2) throw new StepFailed("PRIVATE");
							return { output: "PRIVATE" };
						},
					},
				],
			},
		};
		const { id } = await runs.startRun(start, registry);
		await work(registry);
		const [thread] = await list();
		if (!thread) throw new Error("Missing report");
		expect(thread).toMatchObject({
			title: "Fictional · Editor",
			unread: true,
			run: { id, status: "paused", pause: { kind: "needs-input", posting: true } },
		});
		const attention = () => threads.attention({ userId });
		expect(await attention()).toMatchObject({
			unread: 1,
			runs: [{ threadId: thread.id, company: "Fictional", role: "Editor", run: { id, status: "paused" } }],
		});
		await expect(threads.update({ userId: "legacy", id: thread.id, read: true })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await threads.attention({ userId: "legacy" })).toEqual({ unread: 0, runs: [] });
		await threads.update({ userId, id: thread.id, read: true });
		expect(await attention()).toMatchObject({ unread: 0, runs: [{ threadId: thread.id }] });
		await runs.resumeRun(userId, id, "PRIVATE full job posting");
		expect((await attention()).runs).toEqual([]);
		await work(registry);
		expect((await attention()).runs).toMatchObject([
			{ run: { status: "failed", stoppedAt: 0, step: "Save the posting" } },
		]);
		await runs.retryRun(userId, id, registry);
		expect((await attention()).runs).toEqual([]);
		await work(registry);
		expect(await list()).toMatchObject([{ id: thread.id, unread: true, run: { status: "completed" } }]);
		const rows = await messages();
		expect(rows).toHaveLength(5);
		expect(JSON.stringify(rows)).not.toMatch(/PRIVATE|setup/);
		for (const [i, text] of ["couldn't", "Resume", "failed", "Retry", "is built"].entries()) {
			expect(rows[i]?.parts).toEqual([
				{ type: "text", text: expect.stringContaining(text) },
				{ type: "data-run", data: { runId: id } },
			]);
		}
		expect(fixture.email).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(fixture.email.mock.calls)).not.toContain("PRIVATE");
		expect(await db.select().from(t.careerNotification)).toEqual([]);
		await db.insert(t.agentMessage).values({ userId, threadId: thread.id, sequence: 5, role: "user", uiMessage: {} });
		expect((await list())[0]?.unread).toBe(false);
		expect((await attention()).unread).toBe(0);
	});

	it("shows reset time without asking for help or emailing", async () => {
		await db
			.insert(t.careerSchedule)
			.values({ userId, kind: "discovery", enabled: true, email: true, nextRunAt: new Date() });
		const until = new Date("2099-01-01T23:00:00Z");
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "editor", run: async () => providerLimit(until) }] },
		};
		await runs.startRun(start, registry);
		await work(registry);
		expect(await list()).toMatchObject([
			{ run: { status: "paused", step: "Editor", pause: { kind: "provider-limit", until } } },
		]);
		expect(await threads.attention({ userId })).toEqual({ unread: 1, runs: [] });
		expect(JSON.stringify(await messages())).toContain("3:00 PM PST");

		expect(fixture.email).not.toHaveBeenCalled();
	});

	it("serializes competing events and deduplicates retries even after commit", async () => {
		const { reportRun } = await import("./reports");
		await db.insert(t.careerRun).values(["a", "b"].map((id) => ({ ...start, id, status: "failed" as const })));
		const { db: client } = await import("@reactive-resume/db/client");
		const report = (id: string) => client.transaction((tx) => reportRun(tx, userId, id));
		await Promise.all(["a", "a", "b", "b"].map(report));
		await report("a");
		await expect(client.transaction((tx) => reportRun(tx, "legacy", "a"))).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await list()).toHaveLength(1);
		expect(await messages()).toHaveLength(2);
		expect(fixture.email).not.toHaveBeenCalled();
	});

	it("queues a report behind a reply row and does not mark it new again when the reply finishes", async () => {
		const { db: client } = await import("@reactive-resume/db/client");
		const { reportRun } = await import("./reports");
		const { lockMessageSequence, insertDraftAssistantMessage, upsertAssistantUiMessage } =
			await import("../agent/messages-persistence");
		const input = { userId, threadId: "live" };
		await db
			.insert(t.agentThread)
			.values({ userId, applicationId, id: input.threadId, title: "Keep this", scope: "application" });
		await db.insert(t.careerRun).values({ ...start, id: "failed", status: "failed" });
		const locked = Promise.withResolvers<number>();
		const release = Promise.withResolvers<void>();
		const reply = client.transaction(async (tx) => {
			await lockMessageSequence(tx, input);
			const result = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
			locked.resolve(Number(result.rows[0]?.pid));
			await release.promise;
			return insertDraftAssistantMessage({ ...input, uiMessageId: "reply" }, tx);
		});
		const pid = await locked.promise;
		const report = client.transaction((tx) => reportRun(tx, userId, "failed"));
		try {
			await vi.waitFor(async () => {
				const { rows } = await pool.query("select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [
					pid,
				]);
				expect(rows).toHaveLength(1);
			});
		} finally {
			release.resolve();
		}
		const [draft] = await Promise.all([reply, report]);
		expect(await list()).toMatchObject([{ title: "Keep this", unread: true }]);
		await threads.update({ userId, id: "live", read: true });
		await upsertAssistantUiMessage({
			...input,
			rowId: draft.rowId,
			status: "completed",
			message: { role: "assistant", id: "reply", parts: [{ type: "text", text: "Answer" }] },
		});
		expect(await messages()).toMatchObject([
			{ id: "reply" },
			{ parts: [{ type: "text" }, { type: "data-run", data: { runId: "failed" } }] },
		]);
		expect((await list())[0]?.unread).toBe(false);
	});

	it("lists only safe scores of the latest build and drops superseded failures", async () => {
		await db.insert(t.agentThread).values({ userId, applicationId, scope: "application", title: "Live" });
		await db.insert(t.careerRun).values([
			{ ...start, id: "failed", status: "failed", createdAt: new Date(0) },
			{ ...start, id: "built", status: "completed" },
		]);
		await db.insert(t.careerRunStep).values({
			runId: "built",
			position: 3,
			key: "review_1",
			status: "done",
			output: {
				reviewers: [
					{ letter: "A", status: "ran", fit: 89, reason: "PRIVATE" },
					{ letter: "B", status: "failed", fit: 20 },
				],
			},
		});
		expect(await list()).toMatchObject([{ run: { id: "built", summary: "Reviewers 89%" } }]);
		expect((await threads.attention({ userId })).runs).toEqual([]);
	});

	it("keeps email off for accounts without an enabled email schedule", async () => {
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("PRIVATE") }] },
		};
		await runs.startRun(start, registry);
		await work(registry);
		expect(await list()).toHaveLength(1);
		expect(fixture.email).not.toHaveBeenCalled();
	});
});
