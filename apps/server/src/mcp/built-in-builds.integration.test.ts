import type { RouterClient } from "@orpc/server";
import type { RequestAuthentication } from "@reactive-resume/api/context";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createRouterClient } from "@orpc/server";
import { eq } from "drizzle-orm";
import { Pool } from "pg";
import { markResumeBuild } from "@reactive-resume/api/features/runs/resume-build";
import { workNextRun } from "@reactive-resume/api/features/runs/worker";
import { enableRoleSearch } from "@reactive-resume/api/features/search/procedure";
import { db, withDatabasePool } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { MCP_ROUTER, MCP_TOOL_NAME, registerParityTools, registerTools } from "@reactive-resume/mcp";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";

// No test asks a real search engine: web search counts as not set up.
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return { env: { ...actual.env, WEB_SEARCH_BUILTIN: false } };
});

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

// An outside agent connected through the MCP server, against a real database: the same refusal the API gives.
describe.skipIf(!databaseUrl)("an outside agent's runs through MCP", () => {
	let admin: Pool;
	let pool: Pool;
	let client: Client;
	let server: McpServer;
	let api: RouterClient<typeof MCP_ROUTER>;
	const schemaName = `atw_mcp_builds_${randomUUID().replaceAll("-", "")}`;
	const inDb = <T>(work: () => Promise<T>) => withDatabasePool(pool, work);
	const call = (name: string, args: Record<string, unknown>) =>
		inDb(async () => {
			const result = await client.callTool({ name, arguments: args });
			const content = result.content as { type: string; text: string }[];
			return { isError: result.isError === true, text: content.map((part) => part.text).join("\n") };
		});
	const statusOf = () =>
		inDb(async () => {
			const [row] = await db
				.select({ status: tables.application.targetingBuildStatus })
				.from(tables.application)
				.where(eq(tables.application.id, "job"));
			return row?.status ?? null;
		});
	const switchBuilds = (on: boolean) =>
		inDb(() =>
			db
				.update(tables.careerProfile)
				.set({ data: careerProfileDataSchema.parse({ builtInBuilds: on }) })
				.where(eq(tables.careerProfile.userId, "alice")),
		);

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${schemaName} -c statement_timeout=10000`,
		});
		const migrations = new URL("../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		const user = await inDb(async () => {
			const [row] = await db
				.insert(tables.user)
				.values({
					id: "alice",
					name: "Alice Example",
					email: "alice@example.test",
					username: `${schemaName}-alice`,
					displayUsername: `${schemaName}-alice`,
				})
				.returning();
			if (!row) throw new Error("No user");
			await db.insert(tables.application).values({ id: "job", userId: "alice", company: "Fictional", role: "SRE" });
			await db.insert(tables.careerProfile).values({ userId: "alice", data: careerProfileDataSchema.parse({}) });
			// A tested connection that is switched on: built-in builds count as on only with one.
			await db.insert(tables.aiProvider).values({
				userId: "alice",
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
			return row;
		});
		// A stub marked as the resume build; it never runs here.
		const stub = { name: "stub-build", steps: [{ key: "draft", run: async () => ({ output: null }) }] };
		markResumeBuild(stub, { [stub.name]: stub });

		const authentication = {
			user,
			method: "apiKey",
			permissions: ["read", "write", "delete"],
		} satisfies RequestAuthentication;
		const context = { locale: "en-US" as const, reqHeaders: new Headers(), resHeaders: new Headers(), authentication };
		api = createRouterClient(MCP_ROUTER, { context });
		server = new McpServer({ name: "builds-test", version: "1.0.0" });
		registerTools(server, api, new Headers(), authentication);
		registerParityTools(server, api, new Headers(), { ...context, trustedClient: "127.0.0.1" });
		client = new Client({ name: "builds-client", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
	}, 60_000);

	afterAll(async () => {
		markResumeBuild(null);
		enableRoleSearch(false);
		await client?.close();
		await server?.close();
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	it("refuses update_application setting building while built-in builds are on, saying why, and accepts it while off", async () => {
		await switchBuilds(true);
		const refused = await call(MCP_TOOL_NAME.updateApplication, { id: "job", targetingBuildStatus: "building" });
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain("Built-in builds are on for this account");
		expect(refused.text).toContain("builtInBuilds set to false");
		expect(await statusOf()).toBeNull();

		await switchBuilds(false);
		const accepted = await call(MCP_TOOL_NAME.updateApplication, { id: "job", targetingBuildStatus: "building" });
		expect(accepted.isError).toBe(false);
		expect(await statusOf()).toBe("building");
	});

	it("starts a failed build over once through update_application, and refuses the same request again", async () => {
		await switchBuilds(true);
		await inDb(async () => {
			await db.insert(tables.application).values({
				id: "failed-job",
				userId: "alice",
				company: "Fictional",
				role: "SRE",
				targetingBuildStatus: "failed",
			});
			await db.insert(tables.careerRun).values({
				id: "failed-run",
				userId: "alice",
				applicationId: "failed-job",
				procedure: "stub-build",
				status: "failed",
			});
		});
		const request = {
			id: "failed-job",
			targetingBuildStatus: "build",
			expectedBuild: { runId: "failed-run", status: "failed" },
		};
		const runs = () =>
			inDb(() =>
				db
					.select({ id: tables.careerRun.id, status: tables.careerRun.status })
					.from(tables.careerRun)
					.where(eq(tables.careerRun.applicationId, "failed-job"))
					.orderBy(tables.careerRun.createdAt),
			);
		expect((await call(MCP_TOOL_NAME.updateApplication, request)).isError).toBe(false);
		const started = await runs();
		expect(started).toEqual([
			{ id: "failed-run", status: "failed" },
			{ id: expect.not.stringMatching(/^failed-run$/), status: "queued" },
		]);
		const again = await call(MCP_TOOL_NAME.updateApplication, request);
		expect(again.isError).toBe(true);
		expect(again.text).toContain("The build changed. Check the latest build before starting a new one.");
		expect(await runs()).toEqual(started);
	});

	it("reads and resumes the owner's posting pause through MCP without exposing the setup checkpoint", async () => {
		const id = "own-run";
		const input = "Fictional Robotics needs a platform engineer to build and monitor its toolchain. ".repeat(4).trim();
		const pauseReason = { kind: "needs-input", needs: "Paste the posting.", step: "setup" } as const;
		const checkpoint = { kind: "resume-selection", selectedResumeId: null, submittedId: null, workingCopyId: null };
		await inDb(async () => {
			await db.insert(tables.application).values({
				id: "posting-job",
				userId: "alice",
				company: "Fictional Robotics",
				role: "Platform engineer",
				targetingBuildStatus: "building",
			});
			await db.insert(tables.careerRun).values({
				id,
				userId: "alice",
				applicationId: "posting-job",
				procedure: "resume-package",
				status: "paused",
				pauseReason,
			});
			await db
				.insert(tables.careerRunStep)
				.values({ runId: id, key: "setup", position: 0, status: "pending", pauseReason, output: checkpoint });
		});
		const before = await call("api_runs_get", { id });
		expect(before.isError).toBe(false);
		expect(before.text).not.toContain("resume-selection");
		expect(JSON.parse(before.text)).toMatchObject({
			id,
			status: "paused",
			display: { pause: { kind: "needs-input", posting: true } },
			steps: [{ output: null, display: { label: "Save the posting" } }],
		});
		expect((await call("api_runs_resume", { id, input })).isError).toBe(false);
		const listed = await call("api_agent_threads_list", {});
		expect(listed.isError).toBe(false);
		const [row] = JSON.parse(listed.text);
		expect(row).toMatchObject({ applicationId: "posting-job", unread: true, run: { id, status: "queued" } });
		const read = await call("api_agent_threads_get", { id: row.id });
		expect(read.isError).toBe(false);
		expect(read.text).not.toContain(input);
		expect(JSON.parse(read.text).messages[0].parts).toEqual([
			{ type: "text", text: expect.stringContaining("You pressed Resume on the application.") },
			{ type: "data-run", data: { runId: id, event: expect.objectContaining({ kind: "resume" }) } },
		]);
		const attention = () => call("api_agent_threads_attention", {}).then((result) => JSON.parse(result.text));
		expect(await attention()).toEqual({ unread: 1, total: 0, runs: [] });
		expect((await call("api_agent_threads_update", { id: row.id, read: true })).isError).toBe(true);
		expect(await attention()).toEqual({ unread: 1, total: 0, runs: [] });
		const readMessageId = JSON.parse(read.text).messages.at(-1).id;
		expect((await call("api_agent_threads_update", { id: row.id, read: true, readMessageId })).isError).toBe(false);
		expect(await attention()).toEqual({ unread: 0, total: 0, runs: [] });
		const after = await call("api_runs_get", { id });
		expect(after.isError).toBe(false);
		expect(JSON.parse(after.text)).toMatchObject({
			id,
			status: "queued",
			display: { pause: null },
			steps: [{ status: "pending", output: null }],
		});
		expect(after.text).not.toContain(input);
		const [step] = await inDb(() => db.select().from(tables.careerRunStep).where(eq(tables.careerRunStep.runId, id)));
		expect(step).toMatchObject({ key: "setup", pauseReason: null, input: { value: input }, output: checkpoint });
	});

	it("switches a stopped run's model through resume and retry, and refuses a connection it can't use or an old read", async () => {
		const connection = (id: string) => ({ id, label: `Made-up ${id}`, model: `made-up-${id}` });
		const provider = (id: string, userId = "alice", enabled = true) => ({
			...connection(id),
			userId,
			provider: "openai-compatible" as const,
			baseUrl: "http://127.0.0.1:9/v1",
			encryptedApiKey: "x",
			apiKeySalt: "x",
			apiKeyHash: "x",
			apiKeyPreview: "x",
			testStatus: "success" as const,
			enabled,
		});
		const lineup = {
			mode: "manual",
			writer: connection("w"),
			fallbacks: [],
			reviewers: [{ letter: "A", connection: connection("a"), sameModelAs: null }],
			independent: true,
			quorum: 1,
		};
		const pauseReason = {
			kind: "provider-limit",
			until: new Date(Date.now() + 3_600_000).toISOString(),
			step: "review_1",
		} as const;
		const run = (id: string, values: { status: "paused" | "failed"; pauseReason?: typeof pauseReason }) => ({
			id,
			userId: "alice",
			applicationId: `${id}-job`,
			procedure: "resume-package",
			attempts: 1,
			...values,
		});
		await inDb(async () => {
			await db.insert(tables.user).values({
				id: "dan",
				name: "Dan Example",
				email: "dan@example.test",
				username: schemaName + "-dan",
				displayUsername: schemaName + "-dan",
			});
			await db
				.insert(tables.aiProvider)
				.values([provider("new"), provider("off", "alice", false), provider("dans", "dan")]);
			await db.insert(tables.application).values(
				["limited", "stopped"].map((id) => ({
					id: `${id}-job`,
					userId: "alice",
					company: "Fictional",
					role: "SRE",
					targetingBuildStatus: id === "stopped" ? ("failed" as const) : ("building" as const),
				})),
			);
			await db
				.insert(tables.careerRun)
				.values([run("limited", { status: "paused", pauseReason }), run("stopped", { status: "failed" })]);
			const done = (runId: string, key: string, position: number, output: unknown) => ({
				runId,
				key,
				position,
				status: "done" as const,
				output,
			});
			const writtenBy = { connection: connection("w"), model: "made-up-w", fellBackFrom: [] };
			await db
				.insert(tables.careerRunStep)
				.values([
					...["limited", "stopped"].map((id) => done(id, "setup", 0, { lineup, firstReviewRound: 1 })),
					done("limited", "draft", 1, { writtenBy }),
					done("limited", "fit_editor", 5, { sha256: "made-up-pdf" }),
					{ runId: "limited", key: "review_1", position: 7, status: "pending", pauseReason },
					{ runId: "stopped", key: "draft", position: 1, status: "failed", error: "Status 401" },
				]);
		});
		const saved = () =>
			inDb(async () => ({
				runs: await db.select().from(tables.careerRun).orderBy(tables.careerRun.id),
				steps: await db.select().from(tables.careerRunStep).orderBy(tables.careerRunStep.id),
			}));
		const overridesOf = async (id: string) => (await saved()).runs.find((row) => row.id === id)?.modelOverrides;
		const read = async (id: string) => JSON.parse((await call("api_runs_get", { id })).text);
		const reviewer = { role: "reviewer", letter: "A", attempts: 1 } as const;
		const writer = { role: "writer", attempts: 1 } as const;
		expect((await read("limited")).display.switch).toEqual({
			role: "reviewer",
			letters: [{ letter: "A", current: connection("a") }],
			usedModels: ["made-up-w"],
		});
		expect((await read("stopped")).display.switch).toEqual({ role: "writer", current: connection("w") });

		const before = await saved();
		const unavailable = "That connection is no longer available. Choose another model.";
		for (const connectionId of ["dans", "off", "no-such-connection"]) {
			const resumed = await call("api_runs_resume", { id: "limited", model: { ...reviewer, connectionId } });
			const retried = await call("api_runs_retry", { id: "stopped", model: { ...writer, connectionId } });
			for (const refused of [resumed, retried]) {
				expect(refused.isError).toBe(true);
				expect(refused.text).toContain(unavailable);
			}
			const refusal = { code: "BAD_REQUEST", message: unavailable, data: { reason: "connection-unavailable" } };
			await expect(
				inDb(() => api.runs.resume({ id: "limited", model: { ...reviewer, connectionId } })),
			).rejects.toMatchObject(refusal);
			await expect(
				inDb(() => api.runs.retry({ id: "stopped", model: { ...writer, connectionId } })),
			).rejects.toMatchObject(refusal);
		}
		const stale = await call("api_runs_retry", {
			id: "stopped",
			model: { ...writer, connectionId: "new", attempts: 0 },
		});
		expect(stale).toMatchObject({
			isError: true,
			text: expect.stringContaining("This run changed since you read it."),
		});
		expect(await saved()).toEqual(before);

		const switched = { id: "limited", model: { ...reviewer, connectionId: "new" } };
		expect((await call("api_runs_resume", switched)).isError).toBe(false);
		expect(await overridesOf("limited")).toEqual({ reviewers: { A: connection("new") } });
		expect(await read("limited")).toMatchObject({ status: "queued", display: { switch: null, pause: null } });
		expect((await call("api_runs_retry", { id: "stopped", model: { ...writer, connectionId: "new" } })).isError).toBe(
			false,
		);
		expect(await overridesOf("stopped")).toEqual({ writer: connection("new") });
		// The same press again, from another window: refused, and the first one stands.
		const after = await saved();
		expect((await call("api_runs_resume", switched)).isError).toBe(true);
		await expect(
			inDb(() => api.runs.retry({ id: "stopped", model: { ...writer, connectionId: "w" } })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await saved()).toEqual(after);
		// Nothing here runs a build: the queued runs go before the next test's worker looks for work.
		await inDb(() => db.delete(tables.careerRun).where(eq(tables.careerRun.procedure, "resume-package")));
	});

	it("lists a job's runs through the runs tools and refuses another account's run", async () => {
		const listed = await call("api_runs_for_application", { applicationId: "job" });
		expect(listed).toMatchObject({ isError: false });
		await inDb(async () => {
			await db.insert(tables.user).values({
				id: "bob",
				name: "Bob Example",
				email: "bob@example.test",
				username: schemaName + "-bob",
				displayUsername: schemaName + "-bob",
			});
			await db.insert(tables.careerRun).values({ id: "other-run", userId: "bob", procedure: "stub-build" });
		});
		const missing = await call("api_runs_get", { id: "no-such-run" });
		expect(missing).toMatchObject({ isError: true, text: expect.stringMatching(/not found/i) });
		expect(await call("api_runs_get", { id: "other-run" })).toEqual(missing);
	});

	it("starts an AI search and reads its steps through MCP", async () => {
		const connection = await inDb(async () => {
			const { id } = await api.aiProviders.create({
				label: "Search stand-in",
				provider: "openai-compatible",
				model: "stand-in",
				apiKey: "made-up-key",
				baseURL: "http://127.0.0.1:9/v1",
			});
			await db
				.update(tables.aiProvider)
				.set({ testStatus: "success", enabled: true })
				.where(eq(tables.aiProvider.id, id));
			// A search scores roles against Knowledge, so it needs a fact.
			await db.insert(tables.careerFact).values({
				id: "search-fact",
				userId: "alice",
				text: "Ran Kubernetes clusters",
				category: "accomplishment",
				source: { kind: "manual", id: "search-fact", quote: "Ran Kubernetes clusters" },
				sourceKey: "search-fact",
			});
			await db
				.update(tables.careerProfile)
				.set({ data: careerProfileDataSchema.parse({ targetRoles: ["Platform engineer"] }) })
				.where(eq(tables.careerProfile.userId, "alice"));
			return id;
		});
		const listed = JSON.parse((await call("api_ai_providers_list", {})).text) as { id: string }[];
		const { id: providerId, recipientVersion } = listed.find((row) => row.id === connection) as {
			id: string;
			recipientVersion: string;
		};
		const start = () => call("api_career_start_role_search", { providerId, recipientVersion });
		expect(JSON.parse((await call("api_career_role_search", {})).text)).toBeNull();
		expect((await start()).text).toContain("The AI search isn't available on this server.");

		enableRoleSearch();
		const started = await start();
		expect(started.isError).toBe(false);
		const { id } = JSON.parse(started.text);
		const again = await start();
		expect(again.isError).toBe(true);
		expect(again.text).toContain("An AI search is already running.");

		const read = async () => JSON.parse((await call("api_career_role_search", {})).text);
		expect(await read()).toMatchObject({ id, procedure: "role-search", status: "queued" });
		await inDb(async () => {
			while (await workNextRun());
		});
		expect(await read()).toMatchObject({ status: "completed" });
		expect((await read()).steps.map((step: { display: object }) => step.display)).toMatchObject([
			{ label: "Check your preferences", summary: "Looking for 1 target role." },
			{ label: "Look for new roles", summary: "0 new titles. Web search was skipped." },
			{ label: "Pick which to read", summary: "0 picked." },
			{ label: "Check they're open", summary: "0 open." },
			{ label: "Read the terms", summary: "0 read." },
			{ label: "Score against Knowledge", summary: "0 scored." },
			{ label: "Finish", summary: "0 with terms." },
		]);
	});

	it("looks one conversation up by its ID, and finds nothing for another account's", async () => {
		await inDb(async () => {
			await db.insert(tables.user).values({
				id: "carol",
				name: "Carol Example",
				email: "carol@example.test",
				username: schemaName + "-carol",
				displayUsername: schemaName + "-carol",
			});
			await db.insert(tables.agentThread).values([
				{ id: "own-chat", userId: "alice", scope: "career", title: "Own", archivedAt: new Date() },
				{ id: "newer-chat", userId: "alice", scope: "career", title: "Newer" },
				{ id: "other-chat", userId: "carol", scope: "career", title: "Other" },
			]);
		});
		const ids = async (args: Record<string, unknown>) => {
			const result = await call("api_agent_threads_list", args);
			expect(result.isError).toBe(false);
			return JSON.parse(result.text).map((row: { id: string }) => row.id);
		};
		expect(await ids({ id: "own-chat" })).toEqual(["own-chat"]);
		expect(await ids({ id: "other-chat" })).toEqual([]);
		expect(await ids({ id: "no-such-chat" })).toEqual([]);
		expect(await ids({})).toEqual(expect.arrayContaining(["own-chat", "newer-chat"]));
		expect(await ids({})).not.toContain("other-chat");
	});
});
