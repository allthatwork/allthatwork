import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";

// Real PostgreSQL for one conversation per application, resume and letter, archive and search; the model is scripted.
const fixture = vi.hoisted(() => {
	process.env.ENCRYPTION_SECRET ??= "rx72-integration-encryption-secret-0123456789";
	return { db: undefined as ReturnType<typeof drizzle> | undefined, pool: undefined as Pool | undefined };
});
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
	getPool: () => fixture.pool,
}));
vi.mock("../ai/service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../ai/service")>();
	const { MockLanguageModelV4 } = await import("ai/test");
	return {
		...actual,
		getAgentModel: () =>
			new MockLanguageModelV4({
				doStream: async () => ({
					stream: new ReadableStream({
						start(controller) {
							controller.enqueue({ type: "stream-start", warnings: [] });
							controller.enqueue({ type: "text-start", id: "t" });
							controller.enqueue({ type: "text-delta", id: "t", delta: "Here are two edits to review." });
							controller.enqueue({ type: "text-end", id: "t" });
							controller.enqueue({
								type: "finish",
								finishReason: { unified: "stop", raw: "stop" },
								usage: {
									inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
									outputTokens: { total: 1, text: 1, reasoning: 0 },
								},
							} as never);
							controller.close();
						},
					}),
				}),
			}),
	};
});

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL ?? process.env.COVER_LETTER_TEST_DATABASE_URL;
const userId = "alice";
const strangerId = "mallory";

describe.skipIf(!databaseUrl)("conversations per subject on PostgreSQL", () => {
	const schemaName = `agent_conversations_${randomUUID().replaceAll("-", "")}`;
	let admin: Pool;
	let pool: Pool;
	let agent: typeof import("./service").agentService;

	const db = () => {
		if (!fixture.db) throw new Error("Missing fixture database");
		return fixture.db;
	};
	const userMessage = (text: string) => ({ role: "user", parts: [{ type: "text", text }] }) as Record<string, unknown>;

	async function resume(id: string, content = "<p>Anchor</p>", applicationId: string | null = null) {
		const data = structuredClone(defaultResumeData);
		data.summary.content = content;
		await db().insert(tables.resume).values({ id, userId, name: id, slug: id, data, applicationId });
		return id;
	}

	async function application(id: string, resumeId: string | null = null) {
		await db()
			.insert(tables.application)
			.values({
				id,
				userId,
				company: "Northwind Fiction",
				role: "Designer",
				resumeId,
				jobDescription: "Accessible design. Mentoring.",
				requirements: ["Accessible design"],
			});
		return id;
	}

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({ connectionString: databaseUrl, max: 6, options: `-c search_path=${schemaName}` });
		fixture.db = drizzle({ client: pool });
		fixture.pool = pool;
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		agent = (await import("./service")).agentService;
		const { encryptCredential } = await import("../ai/credentials");
		for (const id of [userId, strangerId])
			await db()
				.insert(tables.user)
				.values({
					id,
					name: id,
					email: `${id}@example.test`,
					username: `${schemaName}-${id}`,
					displayUsername: `${schemaName}-${id}`,
				});
		await db()
			.insert(tables.aiProvider)
			.values(
				["provider", "other-provider", "stranger-provider"].map((id) => ({
					id,
					userId: id === "stranger-provider" ? strangerId : userId,
					label: id,
					provider: "openai",
					model: "fixture",
					...encryptCredential("synthetic-key"),
					testStatus: "success",
					enabled: true,
					isDefault: id !== "other-provider",
				})),
			);
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	it("archives a conversation: still listed, read-only, its pending edit still accepted; unarchive waits for the subject's other live conversation", async () => {
		const resumeId = await resume(`archive-${randomUUID()}`);
		const thread = await agent.threads.start({ userId, resumeId });
		const edit = {
			id: "edit-1",
			target: { sectionId: "summary", field: "content" },
			location: "Summary",
			before: "<p>Anchor</p>",
			after: "<p>Anchor, sharper</p>",
			why: "Clarity",
			status: "pending",
			source: "assistant",
		};
		const messageId = randomUUID();
		await db()
			.insert(tables.agentMessage)
			.values({
				userId,
				threadId: thread.id,
				role: "assistant",
				sequence: 0,
				uiMessage: {
					id: messageId,
					role: "assistant",
					metadata: { contextScope: "[true,true]" },
					parts: [
						{
							type: "tool-propose_edits",
							toolCallId: "call",
							state: "output-available",
							input: {},
							output: { title: "Clarity", skipped: [], tailoredFor: null, edits: [edit] },
						},
					],
				},
			});

		const archived = await agent.threads.update({ id: thread.id, userId, archived: true });
		expect(archived).toMatchObject({ status: "archived", archivedAt: expect.any(Date) });
		expect((await agent.threads.list({ userId })).find((row) => row.id === thread.id)).toMatchObject({
			status: "archived",
			archivedAt: expect.any(Date),
		});
		await expect(
			agent.messages.send({
				userId,
				threadId: thread.id,
				message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "One more?" }] },
			}),
		).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("archived") });

		// The user applied the edit in the editor; recording it still works on the archived conversation.
		await pool.query(
			`UPDATE resume SET data = jsonb_set(data, '{summary,content}', to_jsonb($1::text)) WHERE id = $2`,
			[edit.after, resumeId],
		);
		await expect(
			agent.messages.setEditStatus({
				userId,
				threadId: thread.id,
				messageId,
				toolCallId: "call",
				edits: [{ id: edit.id, status: "accepted" }],
			}),
		).resolves.toMatchObject({ editsAccepted: 1 });

		// The resume gets a new live conversation, so the archived one can't come back beside it.
		const next = await agent.threads.start({ userId, resumeId });
		expect(next.id).not.toBe(thread.id);
		await expect(agent.threads.update({ id: thread.id, userId, archived: false })).rejects.toMatchObject({
			code: "CONFLICT",
			message: "This resume already has a conversation.",
		});

		// The same for an application, and unarchive works once the other one is archived.
		const applicationId = await application(`archive-app-${randomUUID()}`);
		const first = await agent.threads.start({ userId, scope: "application", applicationId });
		await agent.threads.update({ id: first.id, userId, archived: true });
		const second = await agent.threads.start({ userId, scope: "application", applicationId });
		await expect(agent.threads.update({ id: first.id, userId, archived: false })).rejects.toMatchObject({
			code: "CONFLICT",
			message: "This application already has a conversation.",
		});
		await agent.threads.update({ id: second.id, userId, archived: true });
		await expect(agent.threads.update({ id: first.id, userId, archived: false })).resolves.toMatchObject({
			status: "active",
			archivedAt: null,
		});
		expect((await agent.threads.start({ userId, scope: "application", applicationId })).id).toBe(first.id);
	});

	it("stops the reply running when its conversation is archived", async () => {
		const { monitorRunCancellation } = await import("./cancellation");
		const thread = await agent.threads.start({ userId, scope: "career" });
		const runId = randomUUID();
		await pool.query("UPDATE agent_threads SET active_run_id = $1, active_run_started_at = now() WHERE id = $2", [
			runId,
			thread.id,
		]);
		const controller = new AbortController();
		const stop = await monitorRunCancellation(runId, controller);
		try {
			await agent.threads.update({ id: thread.id, userId, archived: true });
			expect(controller.signal.reason).toMatchObject({ name: "AbortError", message: "USER_ARCHIVED" });
		} finally {
			stop();
		}
	});

	it("gives a subject's conversation whose connection was deleted the one it starts with", async () => {
		const resumeId = await resume(`orphan-${randomUUID()}`);
		const thread = await agent.threads.start({ userId, resumeId, aiProviderId: "other-provider" });
		await pool.query("UPDATE agent_threads SET ai_provider_id = NULL WHERE id = $1", [thread.id]);
		await expect(agent.threads.start({ userId, resumeId })).resolves.toMatchObject({
			id: thread.id,
			aiProviderId: "provider",
		});
	});

	it("finds a conversation by a word only in its third message, ignoring case, and never another account's", async () => {
		const [mine, other] = await Promise.all([
			agent.threads.start({ userId, scope: "career" }),
			agent.threads.start({ userId, scope: "career" }),
		]);
		const [foreign] = await db()
			.insert(tables.agentThread)
			.values({ userId: strangerId, scope: "career", title: "Stranger", aiProviderId: "stranger-provider" })
			.returning();
		if (!foreign) throw new Error("Missing foreign thread");
		await db()
			.insert(tables.agentMessage)
			.values([
				{ userId, threadId: mine.id, role: "user", sequence: 0, uiMessage: userMessage("Plan my week") },
				{ userId, threadId: mine.id, role: "assistant", sequence: 1, uiMessage: userMessage("Sure.") },
				{ userId, threadId: mine.id, role: "user", sequence: 2, uiMessage: userMessage("Add the Zanzibar offsite") },
				{ userId, threadId: other.id, role: "user", sequence: 0, uiMessage: userMessage("Rates are 100% fixed") },
				{
					userId: strangerId,
					threadId: foreign.id,
					role: "user",
					sequence: 0,
					uiMessage: userMessage("zanzibar too"),
				},
			]);

		const found = await agent.threads.list({ userId, query: "ZANZIBAR" });
		expect(found.map((row) => row.id)).toEqual([mine.id]);
		expect(found[0]).toMatchObject({ messageCount: 3, firstMessage: "Plan my week" });
		// Wildcards are literal: "10_%" matches no text, and "0%" matches only the text that has it.
		expect(await agent.threads.list({ userId, query: "10_%" })).toEqual([]);
		expect((await agent.threads.list({ userId, query: "0%" })).map((row) => row.id)).toEqual([other.id]);
		await agent.threads.update({ id: other.id, userId, title: "Mortgage notes" });
		expect((await agent.threads.list({ userId, query: "mortgage" })).map((row) => row.id)).toEqual([other.id]);
		expect((await agent.threads.list({ userId, query: "zanzibar" })).map((row) => row.id)).not.toContain(foreign.id);
	});

	it("starts the same application's conversation twice at once and gets one id; after archiving it, the next start creates a new one", async () => {
		const applicationId = await application(`race-${randomUUID()}`);
		const started = await Promise.all(
			Array.from({ length: 4 }, () => agent.threads.start({ userId, scope: "application", applicationId })),
		);
		expect(new Set(started.map((thread) => thread.id)).size).toBe(1);
		const id = started[0]?.id;
		// An existing conversation keeps its own connection.
		const again = await agent.threads.start({
			userId,
			scope: "application",
			applicationId,
			aiProviderId: "other-provider",
		});
		expect(again).toMatchObject({ id, aiProviderId: "provider" });

		await agent.threads.update({ id: id ?? "", userId, archived: true });
		const fresh = await agent.threads.start({ userId, scope: "application", applicationId });
		expect(fresh.id).not.toBe(id);
		expect(fresh.archivedAt).toBeNull();

		// A letter has one conversation too, and a career chat is always new.
		const letterId = randomUUID();
		await db()
			.insert(tables.coverLetter)
			.values({
				id: letterId,
				userId,
				name: "Letter",
				content: "<p>Hi</p>",
				style: copyCoverLetterStyle(defaultResumeData),
			});
		const letters = await Promise.all([
			agent.threads.start({ userId, coverLetterId: letterId }),
			agent.threads.start({ userId, coverLetterId: letterId }),
		]);
		expect(letters[0]?.id).toBe(letters[1]?.id);
		const careers = await Promise.all([
			agent.threads.start({ userId, scope: "career" }),
			agent.threads.start({ userId, scope: "career" }),
		]);
		expect(careers[0]?.id).not.toBe(careers[1]?.id);
	});

	it("refuses to move a conversation to a copy that has its own live conversation", async () => {
		const source = await resume(`source-${randomUUID()}`);
		const copy = await resume(`copy-${randomUUID()}`);
		const thread = await agent.threads.start({ userId, resumeId: source });
		const taken = await agent.threads.start({ userId, resumeId: copy });
		await expect(agent.threads.update({ id: thread.id, userId, workingResumeId: copy })).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("can move only once"),
		});
		await agent.threads.update({ id: taken.id, userId, archived: true });
		await expect(agent.threads.update({ id: thread.id, userId, workingResumeId: copy })).resolves.toMatchObject({
			workingResumeId: copy,
		});
	});

	it("sends a second review of the same resume copy into the resume's own conversation", async () => {
		const applicationId = `review-${randomUUID()}`;
		const copy = await resume(`tailored-${randomUUID()}`, "<p>Anchor</p>", null);
		await application(applicationId, copy);
		await pool.query("UPDATE resume SET application_id = $1 WHERE id = $2", [applicationId, copy]);
		const { reviewApplicationResume } = await import("../applications/resume-review");
		const first = await reviewApplicationResume({ userId, id: applicationId });
		const second = await reviewApplicationResume({ userId, id: applicationId, request: "Once more, shorter." });
		expect(first.resumeId).toBe(copy);
		expect(second.resumeId).toBe(copy);
		expect(second.conversation?.thread.id).toBe(first.conversation?.thread.id);
		const [row] = (await agent.threads.list({ userId })).filter((thread) => thread.workingResumeId === copy);
		expect(row?.messageCount).toBe(4);
	});

	it("imports an account with two live conversations for one application and ends with one live and one archived", async () => {
		const applicationId = await application(`import-${randomUUID()}`);
		const { accountImportService } = await import("../account-import/service");
		const { accountImportDto } = await import("../../dto/account-import");
		const exported = (id: string, lastMessageAt: string) => ({
			id,
			scope: "application",
			applicationId: "old-application",
			title: id,
			status: "active",
			archivedAt: null,
			lastMessageAt,
		});
		const result = await accountImportService.run(
			userId,
			accountImportDto.run.input.parse({
				area: "coach",
				mode: "append",
				ids: { application: { "old-application": applicationId } },
				threads: [exported("older", "2026-11-01T00:00:00.000Z"), exported("newer", "2026-12-01T00:00:00.000Z")],
				messages: [],
				transcripts: [],
			}),
		);
		expect(result.added).toMatchObject({ threads: 2 });
		const rows = (await agent.threads.list({ userId })).filter((thread) => thread.applicationId === applicationId);
		expect(rows.map((row) => [row.title, row.archivedAt === null])).toEqual([
			["newer", true],
			["older", false],
		]);

		// The account's own live conversation stays live, and a second import comes in archived beside it.
		await accountImportService.run(
			userId,
			accountImportDto.run.input.parse({
				area: "coach",
				mode: "append",
				ids: { application: { "old-application": applicationId } },
				threads: [exported("latest", "2026-12-10T00:00:00.000Z")],
				messages: [],
				transcripts: [],
			}),
		);
		const live = (await agent.threads.list({ userId })).filter(
			(thread) => thread.applicationId === applicationId && thread.archivedAt === null,
		);
		expect(live.map((row) => row.title)).toEqual(["newer"]);
	});
});
