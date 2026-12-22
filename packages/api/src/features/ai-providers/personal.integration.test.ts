import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { generateText } from "ai";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { Pool } from "pg";
import { db, withDatabasePool } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { truncateCascade } from "../../test-database";
import { getModel } from "../ai/service";
import { aiUsageTransport, createAiUsage } from "../ai/usage";
import { serverProviderId } from "./identity";
import { aiProvidersService as ai } from "./service";

const settings = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return { env: new Proxy(actual.env, { get: (env, name) => ({ ...env, ...settings })[name as string] }) };
});
/** Names under rebind.test look public and answer with this Mac's own address. */
vi.mock("node:dns", async (original) => {
	const actual = await original<typeof import("node:dns")>();
	const lookup = (host: string, options: object, done: (error: Error | null, found: object[]) => void) =>
		host.endsWith(".rebind.test")
			? done(null, [{ address: "127.0.0.1", family: 4 }])
			: actual.lookup(host, options as { all: true }, done);
	return { ...actual, default: { ...actual, lookup }, lookup };
});

type Received = { url: string; authorization: string | undefined };
/** An OpenAI-compatible service on this machine that notes who called it, down to the bare connection. */
function service() {
	const received: Received[] = [];
	const seen = { connections: 0 };
	const http = createServer((req, res) => {
		req.resume().on("end", () => {
			received.push({ url: req.url ?? "", authorization: req.headers.authorization });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "reply",
					created: 1,
					model: "made-up",
					choices: [{ index: 0, message: { role: "assistant", content: "1" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
				}),
			);
		});
	});
	http.on("connection", () => void seen.connections++);
	const port = () => (http.address() as AddressInfo).port;
	return {
		received,
		seen,
		url: () => `http://127.0.0.1:${port()}/v1`,
		port,
		listen: () => new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve)),
		close: () => {
			http.closeAllConnections();
			return new Promise((resolve) => http.close(resolve));
		},
	};
}

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
const alice = { userId: "alice" };
const SERVER = serverProviderId("alice");

describe.skipIf(!databaseUrl)("personal AI connections beside the server's", () => {
	const namespace = `ai_personal_${randomUUID().replaceAll("-", "")}`;
	const admin = new Pool({ connectionString: databaseUrl });
	const shared = service();
	const own = service();
	let pool: Pool;
	let serverAi: Record<string, unknown>;
	const migration = async (name: RegExp) => {
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const found = (await readdir(migrations)).filter((directory) => /^\d+_/.test(directory) && name.test(directory));
		for (const directory of found.sort())
			await pool.query(
				(await readFile(new URL(`${directory}/migration.sql`, migrations), "utf8")).replaceAll('"public".', ""),
			);
		return found.length;
	};
	const test = (name: string, run: () => Promise<void>) => it(name, () => withDatabasePool(pool, run));
	const connect = (label: string, userId = "alice") =>
		ai.create({
			userId,
			label,
			provider: "openai-compatible",
			model: `${label}-model`,
			baseURL: own.url(),
			apiKey: `${label}-key`,
		});
	/** A connection as it is once saved and tested. */
	const add = async (label: string, userId = "alice") => ai.test({ userId, id: (await connect(label, userId)).id });
	const listed = async () => (await ai.list(alice)).map(({ id, isDefault }) => [id, isDefault]);
	const defaults = async () =>
		(await pool.query<{ id: string }>("select id from ai_providers where user_id='alice' and is_default")).rows.map(
			(row) => row.id,
		);
	const ask = async (runnable: Awaited<ReturnType<typeof ai.getRunnableById>> | null) => {
		if (!runnable) throw new Error("No connection");
		const { provider, model, apiKey, baseURL } = runnable;
		const usage = createAiUsage("alice", "assistant", runnable);
		return generateText({ model: getModel({ provider, model, apiKey, baseURL, usage }), prompt: "Hi", maxRetries: 0 });
	};

	beforeAll(async () => {
		await admin.query(`create schema ${namespace}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${namespace} -c statement_timeout=10000`,
		});
		await migration(/./);
		await Promise.all([shared.listen(), own.listen()]);
	}, 60_000);
	beforeEach(async () => {
		serverAi = {
			AI_PROVIDER: "openai-compatible",
			AI_MODEL: "server-model",
			AI_API_KEY: "server-key",
			AI_BASE_URL: shared.url(),
		};
		Object.assign(settings, serverAi, {
			AI_PERSONAL_PROVIDERS: true,
			FLAG_ALLOW_UNSAFE_AI_BASE_URL: true,
			ENCRYPTION_SECRET: "integration-test-encryption-secret-32-chars", // gitleaks:allow (made up)
		});
		for (const { received, seen } of [shared, own]) {
			received.length = 0;
			seen.connections = 0;
		}
		await truncateCascade(pool, ["user"]);
		await withDatabasePool(pool, async () => {
			await db.insert(tables.user).values(
				["alice", "bob"].map((id) => ({
					id,
					name: id,
					email: `${id}@example.test`,
					username: `${namespace}-${id}`,
					displayUsername: id,
				})),
			);
		});
	});
	afterEach(() => {
		for (const name of Object.keys(settings)) delete settings[name];
	});
	afterAll(async () => {
		await Promise.all([shared.close(), own.close()]);
		await pool?.end();
		await admin.query(`drop schema if exists ${namespace} cascade`);
		await admin.end();
	});

	test("a new connection is used at once, and removing it goes back to the server's", async () => {
		expect(await listed()).toEqual([[SERVER, true]]);
		await ask(await ai.getDefaultRunnable(alice));
		expect(shared.received).toEqual([{ url: "/v1/chat/completions", authorization: "Bearer server-key" }]);

		const mine = await add("mine");
		expect(mine).toMatchObject({ managed: false, enabled: true, testStatus: "success", isDefault: true });
		expect(await listed()).toEqual([
			[mine.id, true],
			[SERVER, false],
		]);
		await ask(await ai.getDefaultRunnable(alice));
		await ask(await ai.getRunnableById({ ...alice, id: mine.id }));
		expect(await ai.getDefaultId("alice", db)).toBe(mine.id);
		// The test and both replies carried the user's key to the user's address, and nothing more reached the server's.
		expect(own.received.map((request) => request.authorization)).toEqual(Array(3).fill("Bearer mine-key"));
		expect(shared.received).toHaveLength(1);
		// The server's stays there to choose, with its own key and address.
		await ask(await ai.getRunnableById({ ...alice, id: SERVER }));
		expect(shared.received.at(-1)?.authorization).toBe("Bearer server-key");
		expect(own.received).toHaveLength(3);

		await ai.delete({ ...alice, id: mine.id });
		// Read before the list, which would set the server's row right again.
		expect(await defaults()).toEqual([]);
		expect(await listed()).toEqual([[SERVER, true]]);
		expect((await ai.getDefaultRunnable(alice))?.id).toBe(SERVER);
		expect(await ai.getDefaultId("alice", db)).toBe(SERVER);
	});

	test("turning the only one off also goes back, and the server's is then the one default", async () => {
		const mine = await add("mine");
		await ai.update({ ...alice, id: mine.id, enabled: false });
		expect(await listed()).toEqual([
			[mine.id, false],
			[SERVER, true],
		]);
		expect((await ai.getDefaultRunnable(alice))?.id).toBe(SERVER);
		await expect(ai.getRunnableById({ ...alice, id: mine.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await ai.update({ ...alice, id: mine.id, enabled: true });
		expect(await listed()).toEqual([
			[mine.id, true],
			[SERVER, false],
		]);
	});

	test("an account that had a default before the server's AI was set keeps it", async () => {
		for (const name of Object.keys(serverAi)) settings[name] = undefined;
		const [first, second] = [await add("first"), await add("second")];
		await ai.setDefault({ ...alice, id: second.id });
		Object.assign(settings, serverAi);
		expect(await listed()).toEqual([
			[second.id, true],
			[first.id, false],
			[SERVER, false],
		]);
		expect(await defaults()).toEqual([second.id]);
		await ai.setDefault({ ...alice, id: first.id });
		expect(await defaults()).toEqual([first.id]);
		// Removing it promotes the other one, never the server's row.
		await ai.delete({ ...alice, id: first.id });
		expect(await defaults()).toEqual([second.id]);
	});

	test("an id only ever runs its own connection", async () => {
		const [mine, bobs] = [await add("mine"), await add("bobs", "bob")];
		await ai.list({ userId: "bob" });
		for (const id of ["unknown", bobs.id, serverProviderId("bob")])
			await expect(ai.getRunnableById({ ...alice, id })).rejects.toMatchObject({ code: "NOT_FOUND" });
		await ai.delete({ ...alice, id: mine.id });
		await expect(ai.getRunnableById({ ...alice, id: mine.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("the server's connection can't be edited, tested, removed or made the default", async () => {
		await ai.list(alice);
		await db.insert(tables.agentThread).values({ id: "chat", userId: "alice", aiProviderId: SERVER, title: "Chat" });
		for (const change of [
			() => ai.update({ ...alice, id: SERVER, enabled: false }),
			() => ai.test({ ...alice, id: SERVER }),
			() => ai.delete({ ...alice, id: SERVER }),
			() => ai.setDefault({ ...alice, id: SERVER }),
		])
			await expect(change()).rejects.toMatchObject({ code: "FORBIDDEN" });
		const [chat] = await db.select().from(tables.agentThread).where(eq(tables.agentThread.id, "chat"));
		expect(chat?.aiProviderId).toBe(SERVER);
	});

	test("without personal connections everything runs on the server's, as before", async () => {
		const mine = await add("mine");
		settings["AI_PERSONAL_PROVIDERS"] = false;
		expect(await listed()).toEqual([[SERVER, true]]);
		for (const id of [mine.id, SERVER, "unknown"])
			expect(await ai.getRunnableById({ ...alice, id })).toMatchObject({ id: SERVER, apiKey: "server-key" });
		expect((await ai.getDefaultRunnable(alice))?.id).toBe(SERVER);
		expect(await ai.getDefaultId("alice", db)).toBe(SERVER);
		for (const change of [
			() => connect("another"),
			() => ai.update({ ...alice, id: mine.id, enabled: false }),
			() => ai.test({ ...alice, id: mine.id }),
			() => ai.delete({ ...alice, id: mine.id }),
			() => ai.setDefault({ ...alice, id: mine.id }),
		])
			await expect(change()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: "AI is set up by the server administrator and can't be changed here.",
			});
	});

	test("without ENCRYPTION_SECRET the server's keeps working and a personal one says what is missing", async () => {
		const mine = await add("mine");
		settings["ENCRYPTION_SECRET"] = undefined;
		expect(await listed()).toEqual([[SERVER, true]]);
		expect((await ai.getDefaultRunnable(alice))?.id).toBe(SERVER);
		await ask(await ai.getRunnableById({ ...alice, id: SERVER }));
		const missing = { code: "PRECONDITION_FAILED", message: expect.stringContaining("ENCRYPTION_SECRET") };
		await expect(connect("another")).rejects.toMatchObject(missing);
		await expect(ai.getRunnableById({ ...alice, id: mine.id })).rejects.toMatchObject(missing);
		for (const name of Object.keys(serverAi)) settings[name] = undefined;
		await expect(ai.list(alice)).rejects.toMatchObject(missing);
		await expect(ai.getDefaultRunnable(alice)).rejects.toMatchObject(missing);
	});

	test("the migration takes the default off the server's rows only", async () => {
		await ai.list(alice);
		const bobs = await add("bobs", "bob");
		await pool.query("update ai_providers set is_default=true where id=$1", [SERVER]);
		expect(await migration(/_personal_ai_beside_server$/)).toBe(1);
		expect((await pool.query("select id from ai_providers where is_default")).rows).toEqual([{ id: bobs.id }]);
	});

	test("the list's first usable connection is the one used, and one is the default, whatever the account has", async () => {
		const saved = fc.record({ enabled: fc.boolean(), testStatus: fc.constantFrom("success", "failure", "untested") });
		await fc.assert(
			fc.asyncProperty(
				fc.array(saved, { maxLength: 4 }),
				fc.nat({ max: 4 }),
				fc.boolean(),
				async (connections, chosen, allowed) => {
					settings["AI_PERSONAL_PROVIDERS"] = true;
					await db.delete(tables.aiProvider);
					for (const [i, connection] of connections.entries()) {
						const { id } = await connect(`c${i}`);
						await db
							.update(tables.aiProvider)
							.set({ ...connection, isDefault: i === chosen })
							.where(eq(tables.aiProvider.id, id));
					}
					settings["AI_PERSONAL_PROVIDERS"] = allowed;
					const list = await ai.list(alice);
					const usable = list.filter((row) => row.enabled && row.testStatus === "success");
					expect((await ai.getDefaultRunnable(alice))?.id).toBe(usable[0]?.id);
					expect(await ai.getDefaultId("alice", db)).toBe(usable[0]?.id);
					expect(list.at(-1)?.id).toBe(SERVER);
					expect(list).toHaveLength(allowed ? connections.length + 1 : 1);
					expect(list.filter((row) => row.isDefault).length).toBeLessThanOrEqual(1);
					// The server's is the default exactly when nothing of the account's own can be used.
					expect(list.at(-1)?.isDefault).toBe(usable[0]?.id === SERVER);
					expect((await defaults()).includes(SERVER)).toBe(false);
				},
			),
			{ numRuns: 25 },
		);
	});

	describe("the request guard", () => {
		const send = (id: string, url: string) =>
			aiUsageTransport(createAiUsage("alice", "assistant", { id, label: "Any" }), "openai-compatible", "any").fetch(
				url,
			);

		it.each([true, false])(
			"lets only the server's connection reach a private address (server's AI: %s)",
			(withServer) =>
				withDatabasePool(pool, async () => {
					const mine = await add("mine");
					await ai.list(alice);
					own.received.length = own.seen.connections = 0;
					settings["FLAG_ALLOW_UNSAFE_AI_BASE_URL"] = false;
					if (withServer) {
						expect((await send(SERVER, `${shared.url()}/models`)).status).toBe(200);
						expect(shared.received).toEqual([{ url: "/v1/models", authorization: undefined }]);
					} else for (const name of Object.keys(serverAi)) settings[name] = undefined;
					for (const address of [
						`http://127.0.0.1:${own.port()}/v1`,
						`http://localhost:${own.port()}/v1`,
						`http://[::ffff:127.0.0.1]:${own.port()}/v1`,
						`http://gateway.rebind.test:${own.port()}/v1`,
					])
						await expect(send(mine.id, address)).rejects.toThrow("Private network address refused");
					expect(own).toMatchObject({ received: [], seen: { connections: 0 } });
				}),
		);

		test("refuses a private address when it's saved, and one that a public name turns out to have", async () => {
			settings["FLAG_ALLOW_UNSAFE_AI_BASE_URL"] = false;
			await expect(connect("mine")).rejects.toThrow("INVALID_AI_BASE_URL");
			const rebound = await ai.create({
				...alice,
				label: "Rebound",
				provider: "openai-compatible",
				model: "any",
				baseURL: `https://gateway.rebind.test:${own.port()}/v1`,
				apiKey: "mine-key",
			});
			expect(await ai.test({ ...alice, id: rebound.id })).toMatchObject({ enabled: false, testStatus: "failure" });
			// Also when it worked while it was tested.
			await db
				.update(tables.aiProvider)
				.set({ enabled: true, testStatus: "success" })
				.where(eq(tables.aiProvider.id, rebound.id));
			await expect(ask(await ai.getDefaultRunnable(alice))).rejects.toThrow("Private network address refused");
			// And one saved while the unsafe flag was on.
			await db.update(tables.aiProvider).set({ baseUrl: own.url() }).where(eq(tables.aiProvider.id, rebound.id));
			await expect(ai.getDefaultRunnable(alice).then(ask)).rejects.toThrow("INVALID_AI_BASE_URL");
			expect(own.seen.connections).toBe(0);
			expect(shared.seen.connections).toBe(0);
		});

		test("lets a personal connection through with the unsafe flag", async () => {
			const mine = await add("mine");
			expect((await send(mine.id, `${own.url()}/models`)).status).toBe(200);
		});
	});
});
