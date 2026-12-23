import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { convertToModelMessages } from "ai";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as t from "@reactive-resume/db/schema";
import { reportEventSchema } from "@reactive-resume/schema/runs";
import { waitForBlocked } from "../../test-database";
import { needsInput, providerLimit, StepFailed } from "../runs/procedure";

/** What the user pastes for a paused build: long enough to be a posting, and never in a log. */
const POSTING =
	"PRIVATE posting: Fictional Robotics is hiring a platform engineer to run its build farm, keep a hundred made-up machines healthy and help other teams ship.";

const fixture = vi.hoisted(() => ({
	db: undefined as ReturnType<typeof drizzle> | undefined,
	email: vi.fn(async () => true),
}));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("../storage/service", () => ({ getStorageService: () => ({ delete: async () => true }) }));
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
			application_name: schema,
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

	it("opens its conversation on the account's own connection, not on an older row of the server's", async () => {
		const row = (id: string, createdAt: Date) => ({
			id,
			createdAt,
			userId,
			label: id,
			provider: "openai",
			model: "made-up",
			enabled: true,
			testStatus: "success",
			encryptedApiKey: "",
			apiKeySalt: "",
			apiKeyHash: "",
			apiKeyPreview: "",
		});
		await db.insert(t.aiProvider).values([row(`server-ai:${userId}`, new Date(0)), row("own", new Date())]);
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("PRIVATE") }] },
		};
		await runs.startRun(start, registry);
		await work(registry);
		expect(await list()).toMatchObject([{ aiProviderId: "own" }]);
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
		const readMessageId = (await threads.get({ userId, id: thread.id })).messages.at(-1)?.id;
		await expect(threads.update({ userId: "legacy", id: thread.id, read: true, readMessageId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await threads.attention({ userId: "legacy" })).toEqual({ unread: 0, total: 0, runs: [] });
		await threads.update({ userId, id: thread.id, read: true, readMessageId });
		expect(await attention()).toMatchObject({ unread: 0, runs: [{ threadId: thread.id }] });
		await runs.resumeRun(userId, id, POSTING);
		expect((await attention()).runs).toEqual([]);
		await work(registry);
		expect((await attention()).runs).toMatchObject([
			{
				run: {
					procedure: "resume-package",
					status: "failed",
					stoppedAt: 0,
					step: "Save the posting",
					stepKey: "setup",
					failureCode: "unknown",
					failureValues: null,
					scores: [],
				},
			},
		]);
		// A hidden tab comes back with the earlier pause still displayed.
		await threads.update({ userId, id: thread.id, read: true, readMessageId });
		expect((await attention()).unread).toBe(1);
		expect((await list())[0]?.unread).toBe(true);
		await runs.retryRun(userId, id, registry);
		expect((await attention()).runs).toEqual([]);
		await work(registry);
		expect(await list()).toMatchObject([{ id: thread.id, unread: true, run: { status: "completed" } }]);
		const rows = await messages();
		expect(rows).toHaveLength(5);
		expect(JSON.stringify(rows)).not.toContain("PRIVATE");
		const stopped = { key: "setup", position: 0 };
		for (const [i, [text, event]] of (
			[
				[
					"I couldn't start the Fictional build. Reply with the posting or a public HTTPS link, and I'll go on from step 1.",
					{ kind: "needs-input", stopped, posting: true },
				],
				[
					"You pressed Resume on the application. The Fictional build is queued to continue at Save the posting.",
					{ kind: "resume", stopped },
				],
				[
					"The Fictional build failed at the Save the posting step. The run could not finish. No new package was published.",
					{ kind: "failed", stopped, failureCode: "unknown", failureValues: null, kept: [] },
				],
				[
					"You pressed Retry on the application. The Fictional build is queued to continue at Save the posting.",
					{ kind: "retry", stopped },
				],
				["The package for Fictional is built.", { kind: "completed", resume: false, targetingNote: false, rounds: [] }],
			] as const
		).entries()) {
			expect(rows[i]?.parts).toEqual([
				{ type: "text", text },
				{ type: "data-run", data: { runId: id, event: { version: 1, company: "Fictional", ...event } } },
			]);
		}
		// The receipts keep only their keys.
		const receipts = await db.select().from(t.careerRunReport);
		expect(receipts.map(({ text, event }) => [text, event])).toEqual(rows.map(() => [null, null]));
		expect(fixture.email).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(fixture.email.mock.calls)).not.toContain("PRIVATE");
		expect(await db.select().from(t.careerNotification)).toEqual([]);
		await db.insert(t.agentMessage).values({ userId, threadId: thread.id, sequence: 5, role: "user", uiMessage: {} });
		expect((await list())[0]?.unread).toBe(false);
		expect((await attention()).unread).toBe(0);
	});

	const reviewer = (letter: string, verdict: string | null, status = "ran") => ({
		letter,
		status,
		verdict,
		reason: "PRIVATE",
	});
	const limitedUntil = "2099-01-01T23:00:00.000Z";
	it.each<{
		name: string;
		run: Partial<typeof t.careerRun.$inferInsert>;
		steps: Omit<typeof t.careerRunStep.$inferInsert, "runId">[];
		action?: "resume" | "posting-reply" | "retry";
		event: Record<string, unknown>;
		text: string;
	}>([
		{
			name: "a finished build with its review rounds",
			run: { status: "completed" },
			steps: [
				{
					key: "review_1",
					position: 7,
					status: "done",
					output: { reviewers: [reviewer("A", "yes"), reviewer("B", "maybe"), reviewer("C", "yes", "failed")] },
				},
				{ key: "review_2", position: 11, status: "done", output: { reviewers: [reviewer("A", "yes")] } },
			],
			event: {
				kind: "completed",
				company: "Fictional",
				resume: false,
				targetingNote: false,
				rounds: [
					{ step: { key: "review_1", position: 7 }, passed: 1, answered: 2 },
					{ step: { key: "review_2", position: 11 }, passed: 1, answered: 1 },
				],
			},
			text: "The package for Fictional is built. Review round 1: 1 of 2 reviewers passed it. Review round 2: 1 of 1 reviewers passed it.",
		},
		{
			name: "a failure with a known code, and the kept steps",
			run: { status: "failed", error: "Status 503" },
			steps: [
				{ key: "setup", position: 0, status: "done", output: { posting: { text: "PRIVATE" } } },
				{ key: "draft", position: 1, status: "done", output: "PRIVATE" },
				{ key: "editor", position: 4, status: "failed", error: "PRIVATE" },
			],
			event: {
				kind: "failed",
				company: "Fictional",
				stopped: { key: "editor", position: 4 },
				failureCode: "status",
				failureValues: { status: 503 },
				kept: [0, 1],
			},
			text: "The Fictional build failed at the Editor step. Status 503. No new package was published. I kept the results of steps 1, 2.",
		},
		{
			name: "a failure whose error is private",
			run: { status: "failed", error: "The claim gate refused PRIVATE" },
			steps: [{ key: "setup", position: 0, status: "done" }],
			event: {
				kind: "failed",
				company: "Fictional",
				stopped: null,
				failureCode: "draft-refused",
				failureValues: null,
				kept: [0],
			},
			text: "The Fictional build failed. The draft failed the claim check. No new package was published. I kept the results of step 1.",
		},
		{
			name: "a provider limit",
			run: {
				status: "paused",
				pauseReason: {
					kind: "provider-limit",
					until: limitedUntil,
					step: "editor",
					detail: { limited: [{ connection: { label: "Work key" }, until: limitedUntil, prompt: "PRIVATE" }] },
				},
			},
			steps: [{ key: "editor", position: 4 }],
			event: {
				kind: "provider-limit",
				company: "Fictional",
				stopped: { key: "editor", position: 4 },
				provider: "Work key",
				until: limitedUntil,
			},
			text: "The Fictional build is paused at Editor. Work key hit its limit. I'll go on at Jan 1, 3:00 PM PST when the limit resets.",
		},
		{
			name: "a limit without a provider or a time",
			run: { status: "paused", pauseReason: { kind: "provider-limit", until: "PRIVATE", step: "gone" } },
			steps: [],
			event: { kind: "provider-limit", company: "Fictional", stopped: null, provider: null, until: null },
			text: "The Fictional build is paused. The provider hit its limit. I'll go on when the limit resets.",
		},
		{
			name: "a pause that needs something other than the posting",
			run: { status: "paused", pauseReason: { kind: "needs-input", needs: "PRIVATE", step: "editor" } },
			steps: [{ key: "editor", position: 4 }],
			event: {
				kind: "needs-input",
				company: "Fictional",
				stopped: { key: "editor", position: 4 },
				posting: false,
			},
			text: "I couldn't continue the Fictional build. This step needs input to continue.",
		},
		{
			name: "a posting sent in the conversation",
			run: { status: "paused", pauseReason: { kind: "needs-input", needs: "PRIVATE", step: "setup" } },
			steps: [{ key: "setup", position: 0 }],
			action: "posting-reply",
			event: { kind: "posting-reply", stopped: { key: "setup", position: 0 } },
			text: "You sent the posting. I went on from step 1.",
		},
		{
			name: "Retry with no failed step",
			run: { status: "failed", error: "PRIVATE" },
			steps: [],
			action: "retry",
			event: { kind: "retry", company: "Fictional", stopped: null },
			text: "You pressed Retry on the application. The Fictional build is queued.",
		},
	])("stores what happened beside the same English: $name", async ({ run, steps, action, event, text }) => {
		const { reportRun } = await import("./reports");
		const { db: client } = await import("@reactive-resume/db/client");
		await db.insert(t.careerRun).values({ ...start, id: "run", attempts: 1, ...run });
		if (steps.length) await db.insert(t.careerRunStep).values(steps.map((step) => ({ runId: "run", ...step })));
		const deliver = await client.transaction((tx) => reportRun(tx, userId, "run", action));
		const [receipt] = await db.select().from(t.careerRunReport);
		expect(receipt).toMatchObject({ text, event: { version: 1 } });
		expect(receipt?.event).toEqual({ version: 1, ...event });
		expect(reportEventSchema.parse(receipt?.event)).toEqual(receipt?.event);
		await deliver?.();
		const stored = await messages();
		expect(stored.map((message) => message["parts"])).toEqual([
			[
				{ type: "text", text },
				{ type: "data-run", data: { runId: "run", event: { version: 1, ...event } } },
			],
		]);
		expect(JSON.stringify([receipt?.text, receipt?.event, stored])).not.toContain("PRIVATE");
		// The chat's model reads the English alone.
		const read = await convertToModelMessages(stored as never);
		expect(read).toEqual([{ role: "assistant", content: [{ type: "text", text }] }]);
	});

	it("keeps the short text without an event when the run can't be described", async () => {
		const { reportRun } = await import("./reports");
		const { db: client } = await import("@reactive-resume/db/client");
		await db.insert(t.careerRun).values({ ...start, id: "run", status: "failed", error: "PRIVATE" });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await pool.query("alter table career_run_step rename to unreadable_step");
		try {
			const deliver = await client.transaction((tx) => reportRun(tx, userId, "run"));
			expect(await db.select().from(t.careerRunReport)).toMatchObject([{ text: "The build failed.", event: null }]);
			await deliver?.();
			expect(log).toHaveBeenCalledWith(expect.stringContaining("Could not describe"));
		} finally {
			log.mockRestore();
			await pool.query("alter table unreadable_step rename to career_run_step");
		}
		expect((await messages()).map((message) => message["parts"])).toEqual([
			[
				{ type: "text", text: "The build failed." },
				{ type: "data-run", data: { runId: "run" } },
			],
		]);
	});

	it("delivers a report queued before events were stored as it is", async () => {
		const { retryReports } = await import("./reports");
		await db.insert(t.careerRun).values({ ...start, id: "run", status: "failed" });
		await pool.query(
			"insert into career_run_report(id,user_id,application_id,run_id,text,remind) values('build:run:0:failed',$1,$2,'run','The Fictional build failed.',false)",
			[userId, applicationId],
		);
		await retryReports();
		expect((await messages()).map((message) => message["parts"])).toEqual([
			[
				{ type: "text", text: "The Fictional build failed." },
				{ type: "data-run", data: { runId: "run" } },
			],
		]);
	});

	it("says what was true when it was written, after a delayed delivery, a retry and a renamed company", async () => {
		const { retryReports } = await import("./reports");
		let fail = true;
		const registry = {
			[procedure]: {
				name: procedure,
				steps: [
					{ key: "setup", run: async () => ({ output: "ok" }) },
					{
						key: "draft",
						run: async () => {
							if (fail) throw new StepFailed("Status 503");
							return { output: "ok" };
						},
					},
				],
			},
		};
		const { id } = await runs.startRun(start, registry);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await pool.query("alter table agent_messages add constraint refuse_reports check(false)");
		try {
			while (await work(registry));
			fail = false;
			await runs.retryRun(userId, id, registry);
			await db.update(t.application).set({ company: "Renamed" }).where(eq(t.application.id, applicationId));
			while (await work(registry));
		} finally {
			log.mockRestore();
			await pool.query("alter table agent_messages drop constraint refuse_reports");
		}
		expect((await runs.getRun(userId, id)).status).toBe("completed");
		await pool.query("update career_run_report set retry_at=now()");
		await retryReports();
		const stopped = { key: "draft", position: 1 };
		const said = async () => (await messages()).map((message) => message["parts"]);
		const failed = [
			{
				type: "text",
				text: "The Fictional build failed at the Draft step. Status 503. No new package was published. I kept the results of step 1.",
			},
			{
				type: "data-run",
				data: {
					runId: id,
					event: {
						version: 1,
						kind: "failed",
						company: "Fictional",
						stopped,
						failureCode: "status",
						failureValues: { status: 503 },
						kept: [0],
					},
				},
			},
		];
		expect(await said()).toEqual([
			failed,
			[
				{
					type: "text",
					text: "You pressed Retry on the application. The Fictional build is queued to continue at Draft.",
				},
				{
					type: "data-run",
					data: { runId: id, event: { version: 1, kind: "retry", company: "Fictional", stopped } },
				},
			],
			[
				{ type: "text", text: "The package for Renamed is built." },
				{
					type: "data-run",
					data: { runId: id, event: expect.objectContaining({ kind: "completed", company: "Renamed" }) },
				},
			],
		]);
	});

	it("rolls back a chat resume if the conversation or latest build changed", async () => {
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("posting") }] },
		};
		const { id } = await runs.startRun(start, registry);
		await work(registry);
		const [thread] = await list();
		if (!thread) throw new Error("Missing report");
		const resume = (threadId: string, job = applicationId) =>
			runs.resumeRun(userId, id, POSTING, {
				applicationId: job,
				threadId,
				attempts: 1,
			});
		await expect(
			runs.resumeRun(userId, id, POSTING, { applicationId, threadId: thread.id, attempts: 0 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(resume("unrelated")).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(resume(thread.id, "another")).rejects.toMatchObject({ code: "CONFLICT" });
		await db
			.insert(t.careerRun)
			.values({ ...start, id: "newer", status: "completed", createdAt: new Date("2100-01-01") });
		await expect(resume(thread.id)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await messages()).toHaveLength(1);
		expect((await runs.getRun(userId, id)).status).toBe("paused");
	});

	it.each(["none", "read", "unread"] as const)(
		"leaves the provider dot out of counts and preserves other replies (earlier reply: %s)",
		async (earlier) => {
			if (earlier !== "none") {
				await db
					.insert(t.agentThread)
					.values({ userId, applicationId, id: "earlier", title: "Application", scope: "application" });
				await db.insert(t.agentMessage).values({
					userId,
					threadId: "earlier",
					sequence: 0,
					role: "assistant",
					uiMessage: { id: "earlier-reply", role: "assistant", parts: [{ type: "text", text: "An answer" }] },
				});
				if (earlier === "read") {
					await threads.update({ userId, id: "earlier", read: true, readMessageId: "earlier-reply" });
					expect((await list())[0]?.unread).toBe(false);
				}
			}
			await db
				.insert(t.careerSchedule)
				.values({ userId, kind: "discovery", enabled: true, email: true, nextRunAt: new Date() });
			const until = new Date("2099-01-01T23:00:00Z");
			const registry = {
				[procedure]: { name: procedure, steps: [{ key: "editor", run: async () => providerLimit(until) }] },
			};
			const { id } = await runs.startRun(start, registry);
			await work(registry);
			expect((await messages()).at(-1)?.id).toBe(`build:${id}:1:provider-limit`);
			expect(await list()).toMatchObject([
				{ unread: true, run: { status: "paused", step: "Editor", pause: { kind: "provider-limit", until } } },
			]);
			expect(await threads.attention({ userId })).toEqual({ unread: earlier === "unread" ? 1 : 0, total: 0, runs: [] });
			await db.insert(t.agentThread).values({ userId, id: "chat", scope: "career", title: "Another chat" });
			await db.insert(t.agentMessage).values({
				userId,
				threadId: "chat",
				sequence: 0,
				role: "assistant",
				uiMessage: { id: "other", role: "assistant", parts: [{ type: "text", text: "An unrelated reply" }] },
			});
			expect((await threads.attention({ userId })).unread).toBe(earlier === "unread" ? 2 : 1);
			expect(JSON.stringify(await messages())).toContain("3:00 PM PST");

			expect(fixture.email).not.toHaveBeenCalled();
		},
	);

	it("serializes competing events and deduplicates retries even after commit", async () => {
		const { reportRun } = await import("./reports");
		await db.insert(t.careerRun).values(["a", "b"].map((id) => ({ ...start, id, status: "failed" as const })));
		const { db: client } = await import("@reactive-resume/db/client");
		await db
			.insert(t.careerSchedule)
			.values({ userId, kind: "discovery", enabled: true, email: true, nextRunAt: new Date() });
		const report = (id: string) => client.transaction((tx) => reportRun(tx, userId, id)).then((deliver) => deliver?.());
		await Promise.all(["a", "a", "b", "b"].map(report));
		await report("a");
		await expect(client.transaction((tx) => reportRun(tx, "legacy", "a"))).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await list()).toHaveLength(1);
		expect(await messages()).toHaveLength(2);
		expect(fixture.email).toHaveBeenCalledTimes(2);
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
		const locked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const reply = client.transaction(async (tx) => {
			await lockMessageSequence(tx, input);
			locked.resolve();
			await release.promise;
			return insertDraftAssistantMessage({ ...input, uiMessageId: "reply" }, tx);
		});
		await locked.promise;
		const report = client.transaction((tx) => reportRun(tx, userId, "failed")).then((deliver) => deliver?.());
		try {
			await waitForBlocked(admin, schema);
		} finally {
			release.resolve();
		}
		const [draft] = await Promise.all([reply, report]);
		expect(await list()).toMatchObject([{ title: "Keep this", unread: true }]);
		await threads.update({
			userId,
			id: "live",
			read: true,
			readMessageId: (await threads.get({ userId, id: "live" })).messages.at(-1)?.id,
		});
		await upsertAssistantUiMessage({
			...input,
			rowId: draft.rowId,
			status: "completed",
			message: { role: "assistant", id: "reply", parts: [{ type: "text", text: "Answer" }] },
		});
		expect(await messages()).toMatchObject([
			{ id: "reply" },
			{ parts: [{ type: "text" }, { type: "data-run", data: { runId: "failed", event: { kind: "failed" } } }] },
		]);
		expect((await list())[0]?.unread).toBe(false);
	}, 30_000);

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
		expect(await list()).toMatchObject([
			{ run: { id: "built", summary: "Reviewers 89%", scores: [89], stepKey: null, failureCode: null } },
		]);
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
	it("commits a pause, resume, failure and retry despite an unavailable message store, then drains once in order", async () => {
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
							return { output: "done" };
						},
					},
				],
			},
		};
		const { id } = await runs.startRun(start, registry);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await pool.query("alter table agent_messages add constraint refuse_reports check(false)");
		try {
			await work(registry);
			expect((await runs.getRun(userId, id)).status).toBe("paused");
			await runs.resumeRun(userId, id, POSTING);
			await work(registry);
			expect((await runs.getRun(userId, id)).status).toBe("failed");
			await runs.retryRun(userId, id, registry);
			await work(registry);
			expect((await runs.getRun(userId, id)).status).toBe("completed");
			expect(log).toHaveBeenCalled();
			expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE");
		} finally {
			log.mockRestore();
			await pool.query("alter table agent_messages drop constraint refuse_reports");
		}
		expect(await messages()).toEqual([]);
		const { retryReports } = await import("./reports");
		await pool.query("update career_run_report set retry_at=now()");
		await Promise.all([retryReports(), retryReports()]);
		expect(await work(registry)).toBe(false);
		expect(n).toBe(3);
		expect((await messages()).map((m) => JSON.stringify(m.parts))).toEqual(
			["couldn't", "Resume", "failed", "Retry", "built"].map((text) => expect.stringContaining(text)),
		);
	});
	it("shows jobs needing help before a conversation exists and after it is archived or deleted", async () => {
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("PRIVATE") }] },
		};
		const { id } = await runs.startRun(start, registry);
		await work(registry);
		const [thread] = await list();
		if (!thread) throw new Error("No thread");
		const waiting = () => threads.attention({ userId });
		await threads.update({ userId, id: thread.id, archived: true });
		expect((await waiting()).runs).toMatchObject([{ threadId: null, applicationId }]);
		await threads.delete({ userId, id: thread.id });
		expect((await waiting()).runs).toMatchObject([{ threadId: null, applicationId }]);
		await runs.resumeRun(userId, id, POSTING);
		const [fresh] = await list();
		expect(fresh?.id).not.toBe(thread.id);
		await work(registry);
		expect((await waiting()).runs).toMatchObject([{ threadId: fresh?.id, applicationId }]);
		await runs.cancelRun(userId, id);
		expect((await waiting()).runs).toEqual([]);
	});
	it("keeps a failed build waiting through archiving and reading, and reports its retry in a new conversation", async () => {
		let fail = true;
		const registry = {
			[procedure]: {
				name: procedure,
				steps: [
					{
						key: "setup",
						run: async () => {
							if (fail) throw new StepFailed("PRIVATE");
							return { output: "ok" };
						},
					},
				],
			},
		};
		const { id } = await runs.startRun(start, registry);
		await work(registry);
		const [old] = await list();
		if (!old) throw new Error("No conversation");
		const total = async () => (await threads.attention({ userId })).total;
		const transcript = async () => (await threads.get({ userId, id: old.id })).messages;
		const before = await transcript();
		expect(await total()).toBe(1);

		// None of this acts on the run: archive, open by ID, read, and the application's own list of builds.
		await threads.update({ userId, id: old.id, archived: true });
		expect(await threads.attention({ userId })).toMatchObject({ total: 1, runs: [{ threadId: null, run: { id } }] });
		expect(await threads.list({ userId, id: old.id })).toMatchObject([{ id: old.id, archivedAt: expect.any(Date) }]);
		await threads.update({ userId, id: old.id, read: true, readMessageId: before.at(-1)?.id });
		expect((await runs.forApplication(userId, applicationId)).map((run) => run.id)).toEqual([id]);
		await runs.getRun(userId, id);
		expect(await total()).toBe(1);
		expect(await list()).toHaveLength(1);

		fail = false;
		await runs.retryRun(userId, id, registry);
		expect(await total()).toBe(0);
		await work(registry);
		const live = (await list()).filter((thread) => !thread.archivedAt);
		expect(live).toMatchObject([{ applicationId, run: { id, status: "completed" } }]);
		expect(live[0]?.id).not.toBe(old.id);
		expect(JSON.stringify((await threads.get({ userId, id: live[0]?.id ?? "" })).messages)).toContain("is built");
		// The archived one keeps its transcript, and stays archived.
		expect(await transcript()).toEqual(before);
		expect(await threads.list({ userId, id: old.id })).toMatchObject([{ archivedAt: expect.any(Date) }]);
	});
	it("reports the full waiting count beyond the first page", async () => {
		await pool.query(`insert into application(id,user_id,company,role) select 'job'||i,'alice','Company','Role' from generate_series(1,501) i;
 insert into career_run(id,user_id,application_id,procedure,status) select 'run'||i,'alice','job'||i,'resume-package','failed' from generate_series(1,501) i`);
		const result = await threads.attention({ userId });
		expect(result.total).toBe(501);
		expect(result.runs).toHaveLength(500);
		const last = await threads.attention({ userId, offset: 500 });
		expect(last.runs).toHaveLength(1);
		expect(new Set([...result.runs, ...last.runs].map((row) => row.applicationId)).size).toBe(501);
	});
	it("paginates through every unread conversation", async () => {
		await pool.query(`insert into agent_threads(id,user_id,scope,title,last_message_at) select 'thread'||i,'alice','career','Chat',now()+i*interval '1 second' from generate_series(1,5001) i;
 insert into agent_messages (id,user_id,thread_id,role,sequence,ui_message) select 'message'||i,'alice','thread'||i,'assistant',0,'{"parts":[{"type":"text","text":"hello"}]}' from generate_series(1,5001) i`);
		const headers = new Headers();
		expect((await threads.attention({ userId })).unread).toBe(5001);
		const last = await threads.list({ userId, offset: 5000, limit: 1 }, headers);
		expect(last.map((row) => row.id)).toEqual(["thread1"]);
		expect(headers.get("X-Total-Count")).toBe("5001");
	});
	it.each(["resume", "retry"] as const)(
		"commits %s while delivery is blocked and the next worker takes over",
		async (action) => {
			const { claimRun, workRun } = await import("../runs/worker");
			const registry = {
				[procedure]: {
					name: procedure,
					steps: [
						{
							key: "setup",
							run: vi.fn(async () => {
								return { output: "ok" } as import("../runs/procedure").StepResult;
							}),
						},
					],
				},
			};
			const next = registry[procedure].steps[0]?.run;
			if (!next) throw new Error("No setup");
			if (action === "resume") next.mockResolvedValueOnce(needsInput("posting"));
			else next.mockRejectedValueOnce(new StepFailed("failure"));
			const { id } = await runs.startRun(start, registry);
			await db.insert(t.agentThread).values({ id: "busy", userId, applicationId, title: "Open", scope: "application" });
			const holder = await pool.connect();
			await holder.query("begin");
			await holder.query("select id from agent_threads where id='busy' for update");
			const first = work(registry);
			try {
				await waitForBlocked(admin, schema);
				expect((await runs.getRun(userId, id)).status).toBe(action === "resume" ? "paused" : "failed");
				if (action === "resume") await runs.resumeRun(userId, id, POSTING);
				else await runs.retryRun(userId, id, registry);
				const lost = await claimRun();
				if (!lost) throw new Error("No next claim");
				await pool.query("update career_run set lease_until=clock_timestamp() where id=$1", [id]);
				const takeover = await claimRun();
				if (!takeover) throw new Error("No takeover");
				await workRun(lost, registry);
				await workRun(takeover, registry);
				expect((await runs.getRun(userId, id)).status).toBe("completed");
				expect(await messages()).toHaveLength(0);
			} finally {
				await holder.query("rollback");
				holder.release();
				await first;
			}
			expect(next).toHaveBeenCalledTimes(2);
			expect((await messages()).map((m) => JSON.stringify(m.parts))).toEqual(
				[action === "resume" ? "couldn't" : "failed", action === "resume" ? "Resume" : "Retry", "built"].map((t) =>
					expect.stringContaining(t),
				),
			);
		},
		30_000,
	);
	it("preserves a pending approval and recovers after a crash between enqueue and delivery", async () => {
		const { db: client } = await import("@reactive-resume/db/client");
		const { reportRun, retryReports } = await import("./reports");
		await db
			.insert(t.agentThread)
			.values({ id: "approval", userId, applicationId, title: "Keep this", scope: "application" });
		await db.insert(t.agentMessage).values({
			userId,
			threadId: "approval",
			sequence: 0,
			role: "assistant",
			uiMessage: {
				id: "q",
				parts: [{ type: "tool-search_web", state: "approval-requested", approval: { id: "approval" } }],
			},
		});
		await db.insert(t.careerRun).values({ ...start, id: "waiting", status: "failed" });
		await client.transaction((tx) => reportRun(tx, userId, "waiting"));
		expect(await messages()).toHaveLength(1);
		await retryReports();
		expect(await messages()).toHaveLength(1);
		expect((await threads.attention({ userId })).runs).toMatchObject([{ threadId: "approval", applicationId }]);
		expect((await list())[0]?.run?.status).toBe("failed");
		await threads.update({ userId, id: "approval", archived: true });
		await retryReports({ userId, applicationId });
		expect((await list()).filter((t) => !t.archivedAt)).toHaveLength(1);
		expect(await messages()).toHaveLength(2);
	});
	it("recovers a failed enqueue after commit and never replays a delivered report after deletion", async () => {
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("posting") }] },
		};
		const { id } = await runs.startRun(start, registry);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await pool.query(`
			create sequence enqueue_attempt;
			create function reject_first_enqueue() returns trigger language plpgsql as $$
			begin
				if nextval('enqueue_attempt')=1 then raise exception 'Unavailable'; end if;
				return new;
			end $$;
			create trigger fail_once before insert on career_run_report for each row execute function reject_first_enqueue();
		`);
		try {
			await work(registry);
			expect(log).toHaveBeenCalledWith(expect.stringContaining("Retrying after commit"));
			expect((await runs.getRun(userId, id)).status).toBe("paused");
			expect(await messages()).toHaveLength(1);
		} finally {
			log.mockRestore();
			await pool.query(
				"drop trigger fail_once on career_run_report; drop function reject_first_enqueue(); drop sequence enqueue_attempt",
			);
		}
		const [thread] = await list();
		if (!thread) throw new Error("No thread");
		await threads.delete({ userId, id: thread.id });
		const { reportRun } = await import("./reports");
		const { db: client } = await import("@reactive-resume/db/client");
		const deliver = await client.transaction((tx) => reportRun(tx, userId, id));
		await deliver?.();
		expect(await list()).toHaveLength(0);
		expect((await threads.attention({ userId })).runs).toMatchObject([{ applicationId, threadId: null }]);
	});

	it("parks a persistently failing event and keeps its text for recovery", async () => {
		const { retryReports } = await import("./reports");
		const { REPORT_FAILURE_LIMIT } = await import("./limits");
		const registry = {
			[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("posting") }] },
		};
		const { id } = await runs.startRun(start, registry);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await pool.query("alter table agent_messages add constraint permanent check(false)");
		try {
			await work(registry);
			for (let i = 1; i < REPORT_FAILURE_LIMIT; i++) await retryReports({ userId, applicationId });
			expect(log).toHaveBeenCalledWith(expect.stringContaining("retained"));
			expect(await db.select().from(t.careerRunReport)).toMatchObject([
				{ runId: id, failures: REPORT_FAILURE_LIMIT, retryAt: null, text: expect.stringContaining("posting") },
			]);
			expect((await runs.getRun(userId, id)).status).toBe("paused");
			expect(await work(registry)).toBe(false);
		} finally {
			log.mockRestore();
			await pool.query("alter table agent_messages drop constraint permanent");
		}
		await pool.query("update career_run_report set retry_at=now(), failures=0");
		await retryReports();
		expect(await messages()).toHaveLength(1);
	});

	describe("of an AI search", () => {
		type StepResult = import("../runs/procedure").StepResult;
		const search = "role-search";
		const report = {
			read: 18,
			kept: [
				{ role: "Platform engineer", company: "Northwind", score: 88 },
				{ role: "SRE", company: "Marlow", score: 81 },
			],
			leftOut: 12,
			reason: "pay",
		};
		const found = "I read 18 roles and kept 2: Platform engineer at Northwind (88), SRE at Marlow (81).";
		const until = new Date("2099-01-01T23:00:00Z");
		/** A search whose last step gives these one after the other, a try each. */
		const giving = (...results: (() => StepResult)[]) => ({
			[search]: { name: search, steps: [{ key: "finish", run: async () => results.shift()?.() ?? { output: {} } }] },
		});
		const kept = () => ({ output: { report } });
		const fails = (): StepResult => {
			throw new StepFailed("PRIVATE");
		};
		const begin = async (registry: ReturnType<typeof giving>) => {
			const { id } = await runs.startRun({ userId, procedure: search }, registry);
			await work(registry);
			return id;
		};
		const texts = async (threadId?: string) =>
			(await db.select().from(t.agentMessage).orderBy(t.agentMessage.createdAt, t.agentMessage.sequence))
				.filter((row) => row.userId === userId && (!threadId || row.threadId === threadId))
				.map((row) => (row.uiMessage["parts"] as { text?: string }[])[0]?.text);
		const emailOn = () =>
			db
				.insert(t.careerSchedule)
				.values({ userId, kind: "role-search", enabled: true, email: true, nextRunAt: new Date() });
		const attention = () => threads.attention({ userId });

		it("adds one message to AI search with the roles it kept, marks it new and sends no email", async () => {
			await emailOn();
			const id = await begin(giving(kept));
			const [thread] = await list();
			expect(await list()).toMatchObject([
				{ title: "AI search", scope: "career", procedure: "role-search", applicationId: null, unread: true, run: null },
			]);
			expect(await messages()).toEqual([
				{
					id: `build:${id}:1:completed`,
					role: "assistant",
					parts: [
						{ type: "text", text: `${found} 12 were left out, most often for pay.` },
						{ type: "data-run", data: { runId: id } },
					],
				},
			]);
			expect(await attention()).toEqual({ unread: 1, total: 0, runs: [] });
			await threads.update({
				userId,
				id: thread?.id ?? "",
				read: true,
				readMessageId: `build:${id}:1:completed`,
			});
			expect((await attention()).unread).toBe(0);
			expect(fixture.email).not.toHaveBeenCalled();
		});

		it("says nothing when it found nothing new", async () => {
			await begin(giving(() => ({ output: { read: 18, scored: 0 } })));
			expect(await list()).toEqual([]);
			expect(await db.select().from(t.careerRunReport)).toEqual([]);
		});

		it("reports a pause and a failure, needs the user only for the failure, and says nothing of Resume or Retry", async () => {
			await emailOn();
			const limited = { connection: { label: "Made-up AI" }, until: until.toISOString() };
			const registry = giving(
				() => ({ pause: { kind: "provider-limit", until, detail: { limited: [limited] } } }),
				fails,
				kept,
			);
			const id = await begin(registry);
			const paused =
				"The AI search is paused. Made-up AI hit its limit. I'll go on at Jan 1, 3:00 PM PST when the limit resets.";
			expect(await texts()).toEqual([paused]);
			// A dot, as for a build that waits for its provider: no count and nothing for the user to do.
			expect(await attention()).toEqual({ unread: 0, total: 0, runs: [] });
			expect(await list()).toMatchObject([
				{ unread: true, run: { id, status: "paused", step: "Finish", pause: { kind: "provider-limit", until } } },
			]);

			await runs.resumeRun(userId, id);
			expect(await texts()).toEqual([paused]);
			expect((await list())[0]?.run).toBeNull();
			await work(registry);
			const failed = "The AI search failed. The run could not finish.";
			expect(await texts()).toEqual([paused, failed]);
			const [thread] = await list();
			expect(thread).toMatchObject({
				run: {
					id,
					procedure: "role-search",
					status: "failed",
					summary: "At step 1, Finish",
					stepKey: "finish",
					failureCode: "unknown",
				},
			});
			expect(await attention()).toMatchObject({
				unread: 1,
				total: 1,
				runs: [{ applicationId: null, threadId: thread?.id, company: "", role: "", run: { id, status: "failed" } }],
			});
			expect((await threads.attention({ userId: "legacy" })).runs).toEqual([]);

			await runs.retryRun(userId, id, registry);
			expect(await texts()).toEqual([paused, failed]);
			expect((await attention()).total).toBe(0);
			await work(registry);
			expect(await texts()).toEqual([paused, failed, expect.stringContaining(found)]);
			expect(await list()).toHaveLength(1);
			expect(fixture.email).not.toHaveBeenCalled();
		});

		it("offers no Retry on a search a newer one replaced, or one that needs a new search, and refuses the first", async () => {
			const { CONNECTION_CHANGED } = await import("../search/errors");
			const registry = giving(fails, kept, () => {
				throw new StepFailed(CONNECTION_CHANGED);
			});
			const old = await begin(registry);
			expect((await runs.getRun(userId, old)).display).not.toHaveProperty("retryable");
			await begin(registry);
			expect((await runs.getRun(userId, old)).display.retryable).toBe(false);
			await expect(runs.retryRun(userId, old, registry)).rejects.toMatchObject({
				code: "CONFLICT",
				data: { reason: "run-superseded" },
			});
			expect((await runs.getRun(userId, old)).status).toBe("failed");
			const changed = await begin(registry);
			expect((await runs.getRun(userId, changed)).display).toMatchObject({
				failure: CONNECTION_CHANGED,
				retryable: false,
			});
			expect(await texts()).toHaveLength(3);
		});

		it("gives a known failure in its own words", async () => {
			const { NO_TARGET_ROLES } = await import("../search/errors");
			await begin(
				giving(() => {
					throw new StepFailed(NO_TARGET_ROLES);
				}),
			);
			expect(await texts()).toEqual([`The AI search failed. ${NO_TARGET_ROLES}`]);
		});

		it("keeps two searches in one conversation, with the name the user gave it", async () => {
			await begin(giving(kept));
			const [first] = await list();
			await threads.update({ userId, id: first?.id ?? "", title: "New roles, daily" });
			await begin(giving(fails));
			expect(await list()).toMatchObject([{ id: first?.id, title: "New roles, daily", run: { status: "failed" } }]);
			expect(await texts()).toHaveLength(2);
			// The next search takes the place of the failed one.
			await begin(giving(kept));
			expect((await attention()).total).toBe(0);
			expect(await texts()).toHaveLength(3);
		});

		it("leaves an archived or deleted conversation as it is and starts a new one", async () => {
			await begin(giving(fails));
			const [old] = await list();
			await threads.update({ userId, id: old?.id ?? "", archived: true });
			expect((await attention()).runs).toEqual([]);
			await begin(giving(kept));
			const [fresh, archived] = await list();
			expect(fresh).toMatchObject({ title: "AI search", archivedAt: null });
			expect(archived).toMatchObject({ id: old?.id, archivedAt: expect.any(Date), run: null });
			expect([await texts(old?.id), await texts(fresh?.id)]).toEqual([
				["The AI search failed. The run could not finish."],
				[expect.stringContaining(found)],
			]);
			await expect(threads.update({ userId, id: old?.id ?? "", archived: false })).rejects.toMatchObject({
				code: "CONFLICT",
				message: "The AI search already has a conversation.",
			});
			await threads.delete({ userId, id: fresh?.id ?? "" });
			await begin(giving(kept));
			expect((await list()).filter((thread) => !thread.archivedAt)).toHaveLength(1);
		});

		it("writes each state once, in order, when several servers report and deliver at once", async () => {
			const { reportRun, retryReports } = await import("./reports");
			const { db: client } = await import("@reactive-resume/db/client");
			const ids = ["a", "b", "c"];
			await db
				.insert(t.careerRun)
				.values(ids.map((id) => ({ id, userId, procedure: search, status: "failed" as const })));
			const queue = (id: string) => client.transaction((tx) => reportRun(tx, userId, id));
			await pool.query("alter table agent_messages add constraint refuse_reports check(false)");
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				for (const id of ids) await (await queue(id))?.();
			} finally {
				log.mockRestore();
				await pool.query("alter table agent_messages drop constraint refuse_reports");
			}
			expect(await messages()).toEqual([]);
			await pool.query("update career_run_report set retry_at=now()");
			await Promise.all([retryReports(), retryReports(), retryReports({ userId, applicationId: null })]);
			await Promise.all([...ids, ...ids].map(queue)).then((all) => Promise.all(all.map((deliver) => deliver?.())));
			await retryReports();
			expect(await list()).toHaveLength(1);
			expect((await messages()).map((message) => message["id"])).toEqual(ids.map((id) => `build:${id}:0:failed`));
		});

		it("holds a later search behind one that waits, and never waits on an application's reports", async () => {
			await db
				.insert(t.careerRun)
				.values([
					...["one", "two"].map((id) => ({ id, userId, procedure: search, status: "failed" as const })),
					{ ...start, id: "build", status: "failed" as const },
				]);
			const { reportRun, retryReports } = await import("./reports");
			const { db: client } = await import("@reactive-resume/db/client");
			for (const id of ["one", "two", "build"]) await client.transaction((tx) => reportRun(tx, userId, id));
			// Only the build asks for an email: a search's goes with its notice in Today.
			const queued = await db.select().from(t.careerRunReport).orderBy(t.careerRunReport.ordinal);
			expect(queued.map((report) => [report.runId, report.remind])).toEqual([
				["one", false],
				["two", false],
				["build", true],
			]);
			await db.update(t.careerRunReport).set({ retryAt: until }).where(eq(t.careerRunReport.runId, "one"));
			await retryReports();
			expect((await messages()).map((message) => message["id"])).toEqual(["build:build:0:failed"]);
			await pool.query("update career_run_report set retry_at=now() where retry_at is not null");
			await retryReports();
			const [threadOf] = (await list()).filter((thread) => thread.scope === "career");
			expect(await texts(threadOf?.id)).toHaveLength(2);
		});

		it("never writes to an application's conversation, nor a build to the search's", async () => {
			await db
				.insert(t.agentThread)
				.values({ id: "job-chat", userId, applicationId, title: "Keep this", scope: "application" });
			const registry = {
				...giving(kept),
				[procedure]: { name: procedure, steps: [{ key: "setup", run: async () => needsInput("PRIVATE") }] },
			};
			await runs.startRun({ userId, procedure: search }, registry);
			await runs.startRun(start, registry);
			while (await work(registry));
			const all = await list();
			const chat = all.find((thread) => thread.scope === "career");
			expect(all).toHaveLength(2);
			expect(await texts("job-chat")).toEqual([expect.stringContaining("I couldn't start the Fictional build.")]);
			expect(await texts(chat?.id)).toEqual([expect.stringContaining(found)]);
		});

		it("comes after the builds that wait, on whichever page has room", async () => {
			await pool.query(`insert into application(id,user_id,company,role) select 'job'||i,'alice','Company','Role' from generate_series(1,500) i;
 insert into career_run(id,user_id,application_id,procedure,status) select 'run'||i,'alice','job'||i,'resume-package','failed' from generate_series(1,500) i`);
			await begin(giving(fails));
			const first = await attention();
			expect([first.total, first.runs.length]).toEqual([501, 500]);
			expect(first.runs.every((row) => row.applicationId !== null)).toBe(true);
			expect(await threads.attention({ userId, offset: 500 })).toMatchObject({
				total: 501,
				runs: [{ applicationId: null }],
			});
			expect((await threads.attention({ userId, offset: 501 })).runs).toEqual([]);
			await pool.query("delete from application where id <> 'job'");
			expect(await attention()).toMatchObject({ total: 1, runs: [{ applicationId: null }] });
		});
	});
});
