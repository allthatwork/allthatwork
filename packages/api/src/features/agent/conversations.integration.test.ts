import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { THREAD_LIST_MAX } from "@reactive-resume/schema/career";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { waitForBlocked } from "../../test-database";

// Real PostgreSQL for one conversation per application, resume and letter, archive and search; the model is scripted.
const fixture = vi.hoisted(() => {
	process.env.ENCRYPTION_SECRET ??= "rx72-integration-encryption-secret-0123456789";
	return {
		model: vi.fn(),
		db: undefined as ReturnType<typeof drizzle> | undefined,
		pool: undefined as Pool | undefined,
	};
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
							const text = fixture.model() ?? "Here are two edits to review.";
							controller.enqueue({ type: "stream-start", warnings: [] });
							controller.enqueue({ type: "text-start", id: "t" });
							controller.enqueue({ type: "text-delta", id: "t", delta: text });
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
// An account with no AI connection at all.
const nobodyId = "nora";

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
		pool = new Pool({
			connectionString: databaseUrl,
			max: 6,
			application_name: schemaName,
			options: `-c search_path=${schemaName}`,
		});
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
		for (const id of [userId, strangerId, nobodyId])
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

	it("a real send reads the previous reply, and its streaming draft is not unread", async () => {
		const applicationId = await application(randomUUID());
		const { id: threadId } = await agent.threads.start({ userId, scope: "application", applicationId });
		await db()
			.insert(tables.agentMessage)
			.values({
				threadId,
				userId,
				role: "assistant",
				sequence: 0,
				uiMessage: { role: "assistant", id: "old", parts: [{ type: "text", text: "Old" }] },
			});
		const row = async () => (await agent.threads.list({ userId })).find((t) => t.id === threadId);
		expect((await row())?.unread).toBe(true);
		const { aiProvidersService } = await import("../ai-providers/service");
		const original = aiProvidersService.markUsed;
		let during;
		const hook = vi.spyOn(aiProvidersService, "markUsed").mockImplementationOnce(async (input) => {
			during = await row();
			return original(input);
		});
		try {
			const stream = await agent.messages.send({
				userId,
				threadId,
				message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Continue" }] },
			});
			for await (const _ of stream) {
				/* drain */
			}
			expect(during).toMatchObject({ unread: false, lastReadAt: expect.any(Date) });
			expect((await row())?.unread).toBe(true);
		} finally {
			hook.mockRestore();
		}
	});
	it.each(["empty", "canceled"])(
		"a real send with a reply that is %s leaves the conversation read",
		async (outcome) => {
			const applicationId = await application(randomUUID());
			const { id: threadId } = await agent.threads.start({ userId, scope: "application", applicationId });
			const stop = new AbortController();
			fixture.model.mockImplementationOnce(() => {
				if (outcome === "canceled") stop.abort();
				return outcome === "empty" ? "  " : "Interrupted";
			});
			const stream = await agent.messages.send({
				userId,
				threadId,
				signal: stop.signal,
				message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Continue" }] },
			});
			for await (const _ of stream) {
				/* drain */
			}
			const result = await agent.threads.get({ userId, id: threadId });
			expect(result.interrupted).toHaveLength(outcome === "canceled" ? 1 : 0);
			expect((await agent.threads.list({ userId })).find((t) => t.id === threadId)).toMatchObject({
				unread: false,
				lastReadAt: expect.any(Date),
			});
		},
	);

	it.each([
		["question", "before answer"],
		["question", "during continuation"],
		["approval", "before answer"],
		["approval", "during continuation"],
	])("preserves the %s and its continuation when a report arrives %s", async (kind, timing) => {
		const applicationId = await application(randomUUID());
		const { id: threadId } = await agent.threads.start({ userId, scope: "application", applicationId });
		const question = {
			type: "tool-ask_user_question" as const,
			toolCallId: "q",
			input: { question: "Which office?", choices: ["Oslo", "Paris"] },
		};
		const search = { type: "tool-search_web" as const, toolCallId: "search", input: { query: "Paris" } };
		const request =
			kind === "question"
				? { ...question, state: "input-available" }
				: { ...search, state: "approval-requested", approval: { id: "decision", signature: "stored" } };
		const response =
			kind === "question"
				? { ...question, state: "output-available" as const, output: "Paris" }
				: { ...search, state: "approval-responded" as const, approval: { id: "decision", approved: false } };
		const id = randomUUID();
		const initial = { id, role: "assistant" as const, parts: [request] };
		await db()
			.insert(tables.agentMessage)
			.values([
				{
					threadId,
					userId,
					role: "user",
					sequence: 0,
					uiMessage: { ...userMessage("Choose an office"), id: randomUUID() },
				},
				{ threadId, userId, role: "assistant", sequence: 1, uiMessage: initial },
			]);
		const runId = randomUUID();
		await db()
			.insert(tables.careerRun)
			.values({ id: runId, userId, applicationId, procedure: "resume-package", status: "failed" });
		const { reportRun, retryReports } = await import("../dorel/reports");
		const { db: client } = await import("@reactive-resume/db/client");
		const report = async () => {
			const after = await client.transaction((tx) => reportRun(tx, userId, runId));
			await after?.();
		};
		const { aiProvidersService } = await import("../ai-providers/service");
		const original = aiProvidersService.markUsed;
		if (timing === "before answer") await report();
		const hook = vi.spyOn(aiProvidersService, "markUsed").mockImplementationOnce(async (input) => {
			if (timing === "during continuation") await report();
			return original(input);
		});
		try {
			const stream = await agent.messages.send({
				userId,
				threadId,
				message: { id, role: "assistant", parts: [response] },
			});
			for await (const _ of stream) {
				/* drain */
			}
			const saved = async () => (await agent.threads.get({ userId, id: threadId })).messages;
			const answered = await saved();
			expect(answered[1]?.id).toBe(id);
			expect(answered[1]?.parts).toEqual(
				expect.arrayContaining([
					expect.objectContaining(
						kind === "question"
							? { input: question.input, output: "Paris" }
							: { input: search.input, approval: expect.objectContaining({ id: "decision", approved: false }) },
					),
					expect.objectContaining({ type: "text", text: "Here are two edits to review." }),
				]),
			);
			await retryReports({ userId, applicationId });
			const all = await saved();
			expect(all).toHaveLength(3);
			const sequences = await db()
				.select({ sequence: tables.agentMessage.sequence })
				.from(tables.agentMessage)
				.where(eq(tables.agentMessage.threadId, threadId))
				.orderBy(tables.agentMessage.sequence);
			expect(sequences.map((row) => row.sequence)).toEqual([0, 1, 2]);
			expect(new Set(all.map((m) => m.id)).size).toBe(3);
			expect(all[2]?.parts[1]).toMatchObject({ type: "data-run", data: { runId } });
		} finally {
			hook.mockRestore();
		}
	});
	it.each(["before lookup", "before claim"])(
		"rejects a moved editor destination %s, even with sharing off",
		async (timing) => {
			const resumeId = await resume(randomUUID());
			const copy = await resume(randomUUID());
			const { id: threadId } = await agent.threads.start({ userId, resumeId });
			const fileId = randomUUID();
			await db().insert(tables.agentAttachment).values({
				id: fileId,
				userId,
				threadId,
				filename: "private.txt",
				storageKey: fileId,
				mediaType: "text/plain",
				size: 5,
			});
			const move = () => agent.threads.update({ id: threadId, userId, workingResumeId: copy });
			if (timing === "before lookup") await move();
			const { aiProvidersService } = await import("../ai-providers/service");
			const original = aiProvidersService.getRunnableById;
			const lookup = vi.spyOn(aiProvidersService, "getRunnableById");
			if (timing === "before claim")
				lookup.mockImplementationOnce(async (...args) => {
					const provider = await original(...args);
					await move();
					return provider;
				});
			const calls = fixture.model.mock.calls.length;
			try {
				await expect(
					agent.messages.send({
						userId,
						threadId,
						expectedProviderId: "provider",
						expectedDocument: { kind: "resume", id: resumeId },
						context: { document: false, posting: false },
						attachmentIds: [fileId],
						message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Private" }] },
					}),
				).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "document-changed" } });
				if (timing === "before lookup") expect(lookup).not.toHaveBeenCalled();
				const saved = await agent.threads.get({ userId, id: threadId });
				expect(saved.thread).toMatchObject({ sourceResumeId: resumeId, workingResumeId: copy, activeRunId: null });
				expect(saved.messages).toEqual([]);
				expect(saved.attachments).toMatchObject([{ id: fileId, messageId: null }]);
				expect(fixture.model.mock.calls.length).toBe(calls);
			} finally {
				lookup.mockRestore();
			}
		},
	);

	it.each(["resume", "letter"] as const)(
		"checks the editor destination kind and ID for a %s and accepts a matching send",
		async (kind) => {
			const id = randomUUID();
			if (kind === "resume") await resume(id);
			else
				await db()
					.insert(tables.coverLetter)
					.values({ id, userId, name: "Letter", content: "<p>Hi</p>", style: copyCoverLetterStyle(defaultResumeData) });
			const { id: threadId } = await agent.threads.start({
				userId,
				...(kind === "letter" ? { coverLetterId: id } : { resumeId: id }),
			});
			const send = (expectedDocument: { kind: "resume" | "letter"; id: string }) =>
				agent.messages.send({
					userId,
					threadId,
					expectedProviderId: "provider",
					expectedDocument,
					message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Hello" }] },
				});
			for (const wrong of [
				{ kind, id: randomUUID() },
				{ kind: kind === "letter" ? ("resume" as const) : ("letter" as const), id },
			])
				await expect(send(wrong)).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "document-changed" } });
			for await (const _ of await send({ kind, id })) {
				/* drain the scripted response */
			}
			expect((await agent.threads.get({ id: threadId, userId })).messages.map((m) => m.role)).toEqual([
				"user",
				"assistant",
			]);
		},
	);

	it("keeps a claimed document in place until the reply finishes, then allows the edit move", async () => {
		const resumeId = await resume(randomUUID());
		const copy = await resume(randomUUID());
		const { id: threadId } = await agent.threads.start({ userId, resumeId });
		const move = () => agent.threads.update({ id: threadId, userId, workingResumeId: copy });
		const runs = await import("./runs");
		const original = runs.claimActiveAgentRun;
		let refusal: unknown;
		const claim = vi.spyOn(runs, "claimActiveAgentRun").mockImplementationOnce(async (...args) => {
			const result = await original(...args);
			await move().catch((error: unknown) => {
				refusal = error;
			});
			return result;
		});
		try {
			const stream = await agent.messages.send({
				userId,
				threadId,
				expectedProviderId: "provider",
				expectedDocument: { kind: "resume", id: resumeId },
				message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Question" }] },
			});
			for await (const _ of stream) {
				/* drain the scripted response */
			}
			expect(refusal).toMatchObject({ code: "CONFLICT" });
			const saved = await agent.threads.get({ id: threadId, userId });
			expect(saved.thread.workingResumeId).toBe(resumeId);
			expect(saved.messages).toHaveLength(2);
			await expect(move()).resolves.toMatchObject({ workingResumeId: copy });
		} finally {
			claim.mockRestore();
		}
	});

	it.each(["before lookup", "before claim"])(
		"rejects a changed connection %s without saving the message or using its file",
		async (timing) => {
			const resumeId = await resume("destination-" + randomUUID());
			const { id: threadId } = await agent.threads.start({ userId, resumeId, aiProviderId: "provider" });
			const fileId = randomUUID();
			await db().insert(tables.agentAttachment).values({
				id: fileId,
				userId,
				threadId,
				filename: "notes.txt",
				storageKey: fileId,
				mediaType: "text/plain",
				size: 5,
			});
			const switchProvider = () => agent.threads.update({ id: threadId, userId, aiProviderId: "other-provider" });
			const { aiProvidersService } = await import("../ai-providers/service");
			if (timing === "before lookup") await switchProvider();
			const original = aiProvidersService.getRunnableById;
			const lookup = vi.spyOn(aiProvidersService, "getRunnableById");
			if (timing === "before claim")
				lookup.mockImplementationOnce(async (...args) => {
					const provider = await original(...args);
					await switchProvider();
					return provider;
				});
			try {
				await expect(
					agent.messages.send({
						userId,
						threadId,
						expectedProviderId: "provider",
						message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Private note" }] },
						attachmentIds: [fileId],
					}),
				).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "provider-changed" } });
				if (timing === "before lookup") expect(lookup).not.toHaveBeenCalled();
				const saved = await agent.threads.get({ id: threadId, userId });
				expect(saved.messages).toEqual([]);
				expect(saved.attachments).toMatchObject([{ id: fileId, messageId: null }]);
				expect(saved.thread).toMatchObject({ aiProviderId: "other-provider", activeRunId: null });
			} finally {
				lookup.mockRestore();
			}
		},
	);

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

	it("gives a subject's conversation without a connection the one passed or the default, and keeps one it has", async () => {
		const withoutConnection = async (thread: { id: string }) =>
			pool.query("UPDATE agent_threads SET ai_provider_id = NULL WHERE id = $1", [thread.id]);

		// A resume's conversation whose connection was deleted takes the connection passed in.
		const resumeId = await resume(`orphan-${randomUUID()}`);
		const resumeThread = await agent.threads.start({ userId, resumeId });
		await withoutConnection(resumeThread);
		await expect(agent.threads.start({ userId, resumeId, aiProviderId: "other-provider" })).resolves.toMatchObject({
			id: resumeThread.id,
			aiProviderId: "other-provider",
			providerLabel: "other-provider",
		});
		// Once it has one, it keeps it: the connection passed in is ignored.
		await expect(agent.threads.start({ userId, resumeId, aiProviderId: "provider" })).resolves.toMatchObject({
			id: resumeThread.id,
			aiProviderId: "other-provider",
		});

		// An application's conversation whose connection was deleted takes the default when none is passed.
		const applicationId = await application(`orphan-${randomUUID()}`);
		const applicationThread = await agent.threads.start({ userId, scope: "application", applicationId });
		await withoutConnection(applicationThread);
		await expect(agent.threads.start({ userId, scope: "application", applicationId })).resolves.toMatchObject({
			id: applicationThread.id,
			aiProviderId: "provider",
		});

		// A letter's conversation brought in by an account import has no connection; the next start gives it the default.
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
		const { accountImportService } = await import("../account-import/service");
		const { accountImportDto } = await import("../../dto/account-import");
		await accountImportService.run(
			userId,
			accountImportDto.run.input.parse({
				area: "coach",
				mode: "append",
				ids: { letter: { "old-letter": letterId } },
				threads: [{ id: "old", scope: "document", coverLetterId: "old-letter", title: "Imported", status: "active" }],
				messages: [],
				transcripts: [],
			}),
		);
		const [imported] = (await agent.threads.list({ userId })).filter((thread) => thread.coverLetterId === letterId);
		expect(imported).toMatchObject({ title: "Imported", aiProviderId: null, archivedAt: null });
		await expect(agent.threads.start({ userId, coverLetterId: letterId })).resolves.toMatchObject({
			id: imported?.id,
			aiProviderId: "provider",
		});
	});

	it("returns a conversation with a connection on every way out of start, and keeps the one it had", async () => {
		const kinds = [
			{
				kind: "application",
				make: () => application(`path-${randomUUID()}`),
				start: (subject: string) => ({ scope: "application" as const, applicationId: subject }),
				columns: (subject: string) => ({ scope: "application", application_id: subject }),
			},
			{
				kind: "resume",
				make: () => resume(`path-${randomUUID()}`),
				start: (subject: string) => ({ resumeId: subject }),
				columns: (subject: string) => ({ scope: "document", source_resume_id: subject, working_resume_id: subject }),
			},
			{
				kind: "letter",
				make: async () => {
					const id = randomUUID();
					await db()
						.insert(tables.coverLetter)
						.values({
							id,
							userId,
							name: "Letter",
							content: "<p>Hi</p>",
							style: copyCoverLetterStyle(defaultResumeData),
						});
					return id;
				},
				start: (subject: string) => ({ coverLetterId: subject }),
				columns: (subject: string) => ({ scope: "document", cover_letter_id: subject }),
			},
		];
		const insert = async (
			client: Pool | PoolClient,
			columns: Record<string, string>,
			extra: Record<string, unknown>,
		) => {
			const values = { id: randomUUID(), user_id: userId, title: "Other", ...columns, ...extra };
			const names = Object.keys(values);
			await client.query(
				`INSERT INTO agent_threads (${names.join(", ")}) VALUES (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
				Object.values(values),
			);
			return values.id;
		};
		// Writes in an open transaction while start runs: start's lookup misses it, its insert waits on it, then loses.
		const whileStarting = async (
			write: (client: PoolClient) => Promise<string>,
			starting: () => Promise<{ id: string; aiProviderId: string | null }>,
		) => {
			const holder = await pool.connect();
			let pending: ReturnType<typeof starting> | undefined;
			try {
				await holder.query("BEGIN");
				const id = await write(holder);
				pending = starting();
				await waitForBlocked(admin, schemaName);
				await holder.query("COMMIT");
				return { id, result: await pending };
			} finally {
				await holder.query("ROLLBACK");
				holder.release();
				await Promise.allSettled([pending]);
			}
		};

		for (const { kind, make, start, columns } of kinds)
			for (const had of ["other-provider", null]) {
				const expected = had ?? "provider";
				const label = { kind, had };
				// Found on the first lookup.
				const first = await make();
				const found = await insert(pool, columns(first), { ai_provider_id: had });
				expect({ ...label, ...(await agent.threads.start({ userId, ...start(first) })) }).toMatchObject({
					...label,
					id: found,
					aiProviderId: expected,
				});
				// Created.
				const fresh = await make();
				expect({ ...label, ...(await agent.threads.start({ userId, ...start(fresh) })) }).toMatchObject({
					...label,
					aiProviderId: "provider",
				});
				// Lost the insert to another start (it has a connection) or an import (it has none).
				const racedSubject = await make();
				const raced = await whileStarting(
					(client) => insert(client, columns(racedSubject), { ai_provider_id: had }),
					() => agent.threads.start({ userId, ...start(racedSubject) }),
				);
				expect({ ...label, ...raced.result }).toMatchObject({ ...label, id: raced.id, aiProviderId: expected });
				// Lost the insert to an unarchive.
				const unarchivedSubject = await make();
				const archived = await insert(pool, columns(unarchivedSubject), {
					ai_provider_id: had,
					status: "archived",
					archived_at: new Date(),
				});
				const unarchived = await whileStarting(
					async (client) => {
						await client.query("UPDATE agent_threads SET status = 'active', archived_at = NULL WHERE id = $1", [
							archived,
						]);
						return archived;
					},
					() => agent.threads.start({ userId, ...start(unarchivedSubject) }),
				);
				expect({ ...label, ...unarchived.result }).toMatchObject({ ...label, id: archived, aiProviderId: expected });
			}
	}, 30_000);

	it("leaves a conversation without a connection as it is when the account has no usable connection", async () => {
		const data = structuredClone(defaultResumeData);
		await db().insert(tables.resume).values({ id: "nora-resume", userId: nobodyId, name: "Nora", slug: "nora", data });
		const [thread] = await db()
			.insert(tables.agentThread)
			.values({
				userId: nobodyId,
				scope: "document",
				sourceResumeId: "nora-resume",
				workingResumeId: "nora-resume",
				title: "Earlier",
			})
			.returning();
		await expect(agent.threads.start({ userId: nobodyId, resumeId: "nora-resume" })).resolves.toMatchObject({
			id: thread?.id,
			aiProviderId: null,
		});
		await expect(
			agent.messages.send({
				userId: nobodyId,
				threadId: thread?.id ?? "",
				message: { id: randomUUID(), role: "user", parts: [{ type: "text", text: "Hello?" }] },
			}),
		).rejects.toThrow("read-only");

		// A job review there sends nothing and says why, before it makes or writes anything.
		await db()
			.insert(tables.application)
			.values({
				id: "nora-job",
				userId: nobodyId,
				company: "Northwind Fiction",
				role: "Designer",
				resumeId: "nora-resume",
				jobDescription: "Accessible design.",
				requirements: ["Accessible design"],
			});
		await pool.query("UPDATE resume SET application_id = 'nora-job' WHERE id = 'nora-resume'");
		const { reviewApplicationResume } = await import("../applications/resume-review");
		await expect(reviewApplicationResume({ userId: nobodyId, id: "nora-job" })).rejects.toThrow(
			"Set up an enabled, tested AI provider first.",
		);
		const { rows } = await pool.query(
			"SELECT (SELECT count(*) FROM agent_threads WHERE user_id = $1)::int AS threads, (SELECT count(*) FROM agent_messages WHERE user_id = $1)::int AS messages, (SELECT count(*) FROM resume WHERE user_id = $1)::int AS resumes",
			[nobodyId],
		);
		expect(rows[0]).toEqual({ threads: 1, messages: 0, resumes: 1 });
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

	it("looks one conversation up by its ID past the first page, and only its owner's", async () => {
		// An account of its own: the full first page would slow the others down.
		const owner = `reader-${randomUUID()}`;
		await db()
			.insert(tables.user)
			.values({
				id: owner,
				name: owner,
				email: `${owner}@example.test`,
				username: owner,
				displayUsername: owner,
			});
		await pool.query(
			`INSERT INTO agent_threads (id, user_id, scope, title, last_message_at)
			 SELECT 'page-' || i, $1, 'career', 'Chat ' || i, '2026-01-01'::timestamptz + i * interval '1 minute'
			 FROM generate_series(1, $2::int) i`,
			[owner, THREAD_LIST_MAX + 3],
		);
		await db()
			.insert(tables.agentMessage)
			.values({
				userId: owner,
				threadId: "page-1",
				role: "user",
				sequence: 0,
				uiMessage: { ...userMessage("The oldest numbat"), id: randomUUID() },
			});
		const ids = async (input: { id?: string; query?: string; limit?: number; offset?: number }, reader = owner) =>
			(await agent.threads.list({ userId: reader, ...input })).map((row) => row.id);

		const first = await ids({});
		expect(first).toHaveLength(THREAD_LIST_MAX);
		expect(first).not.toContain("page-1");
		// The next page takes over where the first one ends.
		expect(await ids({ offset: THREAD_LIST_MAX, limit: 100 })).toEqual(["page-3", "page-2", "page-1"]);

		const [row] = await agent.threads.list({ userId: owner, id: "page-1" });
		expect(row).toMatchObject({ id: "page-1", title: "Chat 1", firstMessage: "The oldest numbat", messageCount: 1 });
		expect((await agent.threads.get({ userId: owner, id: "page-1" })).messages).toHaveLength(1);
		// An ID and a search both apply.
		expect(await ids({ id: "page-1", query: "numbat" })).toEqual(["page-1"]);
		expect(await ids({ id: "page-2", query: "numbat" })).toEqual([]);

		// Another account sees none of it: by ID, by search or on any page.
		expect(await ids({ id: "page-1" }, strangerId)).toEqual([]);
		expect(await ids({ query: "numbat" }, strangerId)).toEqual([]);
		const theirs = [...(await ids({}, strangerId)), ...(await ids({ offset: 0, limit: 100 }, strangerId))];
		expect(theirs.filter((id) => id.startsWith("page-"))).toEqual([]);
		await expect(agent.threads.get({ userId: strangerId, id: "page-1" })).rejects.toMatchObject({ code: "NOT_FOUND" });

		// Archived, it is still found; deleted or never there, it isn't.
		await agent.threads.update({ userId: owner, id: "page-1", archived: true });
		expect(await agent.threads.list({ userId: owner, id: "page-1" })).toMatchObject([
			{ id: "page-1", archivedAt: expect.any(Date) },
		]);
		await agent.threads.delete({ userId: owner, id: "page-1" });
		expect(await ids({ id: "page-1" })).toEqual([]);
		expect(await ids({ id: "never-there" })).toEqual([]);
	});

	it("finds a phrase across a message's text parts, the way the list reads them, in every scope", async () => {
		const resumeId = await resume(`search-${randomUUID()}`);
		const applicationId = await application(`search-${randomUUID()}`);
		const [document, job, career] = await Promise.all([
			agent.threads.start({ userId, resumeId }),
			agent.threads.start({ userId, scope: "application", applicationId }),
			agent.threads.start({ userId, scope: "career" }),
		]);
		const parts = (...texts: string[]) => ({
			role: "user",
			parts: texts.flatMap((text, index) => [
				...(index > 0 ? [{ type: "file", url: "agent-attachment:notes", mediaType: "text/plain" }] : []),
				{ type: "text", text },
			]),
		});
		await db()
			.insert(tables.agentMessage)
			.values([
				{
					userId,
					threadId: document.id,
					role: "user",
					sequence: 0,
					uiMessage: parts("Tighten the Quokka", "Ledger summary"),
				},
				{ userId, threadId: job.id, role: "assistant", sequence: 0, uiMessage: parts("Ask about the  quokka\nledger") },
				{ userId, threadId: career.id, role: "user", sequence: 0, uiMessage: parts("Quokka", "ledger") },
			]);
		const ids = async (query: string) => (await agent.threads.list({ userId, query })).map((row) => row.id).sort();
		// Parts join with a space and whitespace collapses, in the message and in the query.
		expect(await ids("quokka ledger")).toEqual([document.id, job.id, career.id].sort());
		expect(await ids("QUOKKA   LEDGER")).toEqual([document.id, job.id, career.id].sort());
		expect(await ids("the quokka ledger")).toEqual([document.id, job.id].sort());
		expect((await agent.threads.list({ userId })).find((row) => row.id === document.id)?.firstMessage).toBe(
			"Tighten the Quokka Ledger summary",
		);
	});

	it("never fails the list or a search on a stored message of any shape, and reads only its string text parts", async () => {
		// Shapes a message can have after an import or from an older version, each with a word that must not be found.
		const shapes: Record<string, unknown>[] = [
			{ role: "user" },
			{ role: "user", parts: null },
			{ role: "user", parts: { type: "text", text: "Wombat" } },
			{ role: "user", parts: "Wombat" },
			{ role: "user", parts: 7 },
			{ role: "user", parts: [] },
			{ role: "user", parts: [{ text: "Wombat" }] },
			{ role: "user", parts: [{ type: "text" }] },
			{ role: "user", parts: [{ type: "text", text: null }] },
			{ role: "user", parts: [{ type: "text", text: 4242 }] },
			{ role: "user", parts: [{ type: "text", text: { words: "Wombat" } }] },
			{ role: "user", parts: ["Wombat", null, 7, [{ type: "text", text: "Wombat" }]] },
			{},
		];
		const valid = await agent.threads.start({ userId, scope: "career" });
		const broken = await Promise.all(shapes.map(() => agent.threads.start({ userId, scope: "career" })));
		await db()
			.insert(tables.agentMessage)
			.values([
				// A valid opening, then every shape as a later message in the same conversation.
				{ userId, threadId: valid.id, role: "user", sequence: 0, uiMessage: userMessage("Find the Okapi notes") },
				...shapes.map((uiMessage, index) => ({
					userId,
					threadId: valid.id,
					role: "user",
					sequence: index + 1,
					uiMessage,
				})),
				// And every shape as the opening message of its own conversation, so the preview reads it first.
				...shapes.map((uiMessage, index) => ({
					userId,
					threadId: broken[index]?.id ?? "",
					role: "user",
					sequence: 0,
					uiMessage,
				})),
			]);

		const listed = await agent.threads.list({ userId });
		expect(listed.find((thread) => thread.id === valid.id)?.firstMessage).toBe("Find the Okapi notes");
		for (const thread of broken) expect(listed.find((row) => row.id === thread.id)?.firstMessage ?? null).toBeNull();
		// A search across the account still works and finds the valid match.
		expect((await agent.threads.list({ userId, query: "okapi" })).map((thread) => thread.id)).toEqual([valid.id]);
		// Text that isn't a string text part is never searchable.
		expect(await agent.threads.list({ userId, query: "wombat" })).toEqual([]);
		expect(await agent.threads.list({ userId, query: "4242" })).toEqual([]);

		// The same through an account import: a later message whose parts are null.
		const { accountImportService } = await import("../account-import/service");
		const { accountImportDto } = await import("../../dto/account-import");
		await accountImportService.run(
			userId,
			accountImportDto.run.input.parse({
				area: "coach",
				mode: "append",
				ids: {},
				threads: [{ id: "old", scope: "career", title: "Imported chat", status: "active" }],
				messages: [
					{
						threadId: "old",
						role: "user",
						sequence: 0,
						uiMessage: { role: "user", parts: [{ type: "text", text: "Hello Kinkajou" }] },
					},
					{ threadId: "old", role: "assistant", sequence: 1, uiMessage: { role: "assistant", parts: null } },
				],
				transcripts: [],
			}),
		);
		const [imported] = await agent.threads.list({ userId, query: "kinkajou" });
		expect(imported).toMatchObject({ title: "Imported chat", firstMessage: "Hello Kinkajou", messageCount: 2 });
		expect((await agent.threads.list({ userId, query: "okapi" })).map((thread) => thread.id)).toEqual([valid.id]);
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

	it("gives each review of a resume copy a new conversation of its own, with the resume's own one live, archived or absent", async () => {
		const applicationId = `review-${randomUUID()}`;
		const copy = await resume(`tailored-${randomUUID()}`);
		await application(applicationId, copy);
		await pool.query("UPDATE resume SET application_id = $1 WHERE id = $2", [applicationId, copy]);
		const { reviewApplicationResume } = await import("../applications/resume-review");
		const seen = new Set<string>();
		// As on main: a new conversation each time, on the default connection, holding only this review's turn.
		const review = async () => {
			const result = await reviewApplicationResume({ userId, id: applicationId });
			const thread = result.conversation?.thread;
			expect(result).toMatchObject({ resumeId: copy, generationStatus: "ready" });
			expect(thread).toMatchObject({ review: true, workingResumeId: copy, aiProviderId: "provider", archivedAt: null });
			expect(result.conversation?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
			expect(seen.has(thread?.id ?? "")).toBe(false);
			seen.add(thread?.id ?? "");
			return thread?.id ?? "";
		};

		// The resume has no conversation of its own: a first and a second review.
		await review();
		await review();
		// Its own conversation is live: reviews still get their own, and leave it as it was.
		const own = await agent.threads.start({ userId, resumeId: copy });
		expect(own.review).toBe(false);
		expect(seen.has(own.id)).toBe(false);
		await review();
		await review();
		expect((await agent.threads.list({ userId })).find((thread) => thread.id === own.id)?.messageCount).toBe(0);
		expect((await agent.threads.start({ userId, resumeId: copy })).id).toBe(own.id);
		// Its own conversation is archived: the same.
		await agent.threads.update({ id: own.id, userId, archived: true });
		await review();

		// The list returns review conversations with the marker, and archive and search treat them like any other.
		const reviews = (await agent.threads.list({ userId })).filter((thread) => seen.has(thread.id));
		expect(reviews).toHaveLength(5);
		expect(reviews.every((thread) => thread.review)).toBe(true);
		const [first] = reviews;
		await agent.threads.update({ id: first?.id ?? "", userId, archived: true });
		expect(
			(await agent.threads.list({ userId, query: "Here are two edits" })).filter((thread) => seen.has(thread.id)),
		).toHaveLength(5);
	});

	it("keeps review conversations out of one per subject: start, unarchive, a move to a copy, an import and the indexes", async () => {
		const reviewOn = async (resumeId: string) => {
			const thread = await agent.threads.start({ userId, resumeId, review: true });
			expect(thread.review).toBe(true);
			return thread;
		};

		// start: a live review doesn't stand in for the resume's own conversation, and a review start always creates.
		const resumeId = await resume(`kept-${randomUUID()}`);
		const firstReview = await reviewOn(resumeId);
		const own = await agent.threads.start({ userId, resumeId });
		expect(own.id).not.toBe(firstReview.id);
		expect((await reviewOn(resumeId)).id).not.toBe(firstReview.id);

		// unarchive: a live review doesn't block bringing the resume's own conversation back.
		await agent.threads.update({ id: own.id, userId, archived: true });
		await expect(agent.threads.update({ id: own.id, userId, archived: false })).resolves.toMatchObject({
			archivedAt: null,
		});

		// A move to a copy: a live review on the copy doesn't block it, and a review moves as on main.
		const data = structuredClone(defaultResumeData);
		data.summary.content = "<p>Same</p>";
		await db()
			.insert(tables.resume)
			.values([
				{ id: `source-${resumeId}`, userId, name: "Source", slug: `source-${resumeId}`, data },
				{ id: `copy-${resumeId}`, userId, name: "Copy", slug: `copy-${resumeId}`, data },
				{ id: `taken-${resumeId}`, userId, name: "Taken", slug: `taken-${resumeId}`, data },
			]);
		const moving = await agent.threads.start({ userId, resumeId: `source-${resumeId}` });
		await reviewOn(`copy-${resumeId}`);
		await expect(
			agent.threads.update({ id: moving.id, userId, workingResumeId: `copy-${resumeId}` }),
		).resolves.toMatchObject({ workingResumeId: `copy-${resumeId}` });
		const reviewMoving = await reviewOn(`source-${resumeId}`);
		await agent.threads.start({ userId, resumeId: `taken-${resumeId}` });
		await expect(
			agent.threads.update({ id: reviewMoving.id, userId, workingResumeId: `taken-${resumeId}` }),
		).resolves.toMatchObject({ workingResumeId: `taken-${resumeId}`, review: true });

		// An import: a live review doesn't push the imported conversation into the archive, and an imported review
		// keeps its marker beside the resume's own conversation.
		const imported = await resume(`imported-${randomUUID()}`);
		await reviewOn(imported);
		const { accountImportService } = await import("../account-import/service");
		const { accountImportDto } = await import("../../dto/account-import");
		await accountImportService.run(
			userId,
			accountImportDto.run.input.parse({
				area: "coach",
				mode: "append",
				ids: { resume: { old: imported } },
				threads: [
					{
						id: "own",
						scope: "document",
						sourceResumeId: "old",
						workingResumeId: "old",
						title: "Own",
						status: "active",
					},
					{
						id: "review",
						scope: "document",
						sourceResumeId: "old",
						workingResumeId: "old",
						title: "Review",
						review: true,
						status: "active",
					},
				],
				messages: [],
				transcripts: [],
			}),
		);
		const rows = (await agent.threads.list({ userId })).filter((thread) => thread.workingResumeId === imported);
		expect(
			rows
				.filter((thread) => thread.archivedAt === null)
				.map((thread) => [thread.title, thread.review])
				.sort(),
		).toEqual([
			["New conversation", true],
			["Own", false],
			["Review", true],
		]);

		// The three indexes: any number of live reviews on one application, resume or letter.
		const applicationId = await application(`indexed-${randomUUID()}`);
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
		const live = (extra: Record<string, unknown>) => ({ userId, title: "Review", review: true, ...extra });
		await expect(
			db()
				.insert(tables.agentThread)
				.values([
					live({ scope: "application", applicationId }),
					live({ scope: "application", applicationId }),
					live({ scope: "document", workingResumeId: resumeId, sourceResumeId: resumeId }),
					live({ scope: "document", workingResumeId: resumeId, sourceResumeId: resumeId }),
					live({ scope: "document", coverLetterId: letterId }),
					live({ scope: "document", coverLetterId: letterId }),
				]),
		).resolves.toBeDefined();
		// And without the marker the second one is refused, so the indexes still hold for everything else.
		await db().insert(tables.agentThread).values({ userId, title: "Own", scope: "application", applicationId });
		await expect(
			db().insert(tables.agentThread).values({ userId, title: "Own", scope: "application", applicationId }),
		).rejects.toMatchObject({ cause: { code: "23505" } });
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

	it("imports beside a start for the same application, resume and letter, at once or after it, without failing", async () => {
		const { accountImportService } = await import("../account-import/service");
		const { accountImportDto } = await import("../../dto/account-import");
		const kinds = [
			{ kind: "application", make: async () => application(`kind-${randomUUID()}`) },
			{ kind: "resume", make: async () => resume(`kind-${randomUUID()}`) },
			{
				kind: "letter",
				make: async () => {
					const id = randomUUID();
					await db()
						.insert(tables.coverLetter)
						.values({
							id,
							userId,
							name: "Letter",
							content: "<p>Hi</p>",
							style: copyCoverLetterStyle(defaultResumeData),
						});
					return id;
				},
			},
		] as const;
		for (const { kind, make } of kinds)
			for (const when of ["together", "after", "mid-write"] as const) {
				const subject = await make();
				const start = () =>
					agent.threads.start({
						userId,
						...(kind === "application"
							? { scope: "application" as const, applicationId: subject }
							: kind === "resume"
								? { resumeId: subject }
								: { coverLetterId: subject }),
					});
				const imported = () =>
					accountImportService.run(
						userId,
						accountImportDto.run.input.parse({
							area: "coach",
							mode: "append",
							ids: { [kind]: { old: subject } },
							threads: [
								{
									id: "old-thread",
									scope: kind === "application" ? "application" : "document",
									...(kind === "application"
										? { applicationId: "old" }
										: kind === "resume"
											? { sourceResumeId: "old", workingResumeId: "old" }
											: { coverLetterId: "old" }),
									title: "Imported",
									status: "active",
								},
							],
							messages: [],
							transcripts: [],
						}),
					);
				const column =
					kind === "application" ? "application_id" : kind === "resume" ? "working_resume_id" : "cover_letter_id";
				if (when === "together") await Promise.all([imported(), start()]);
				else if (when === "after") {
					await start();
					await imported();
				} else {
					// A start's insert not yet committed when the import writes: the import waits on it, then comes in archived.
					const holder = await pool.connect();
					try {
						await holder.query("BEGIN");
						await holder.query(
							`INSERT INTO agent_threads (id, user_id, title, scope, ${column}) VALUES ($1, $2, 'New conversation', $3, $4)`,
							[randomUUID(), userId, kind === "application" ? "application" : "document", subject],
						);
						const pending = imported();
						await new Promise((resolve) => setTimeout(resolve, 300));
						await holder.query("COMMIT");
						await pending;
					} finally {
						holder.release();
					}
				}
				const { rows } = await pool.query(
					`SELECT title, archived_at IS NULL AS live FROM agent_threads WHERE ${column} = $1 ORDER BY title`,
					[subject],
				);
				// Whichever writes first stays live; a start that comes second returns the imported one instead of adding a row.
				expect({ kind, when, live: rows.filter((row) => row.live).length }).toEqual({ kind, when, live: 1 });
				if (when !== "together")
					expect(rows).toEqual([
						{ title: "Imported", live: false },
						{ title: "New conversation", live: true },
					]);
			}
	});
});
