import type { Entry } from "./entries";
import type { Call, Read, World } from "./run";
import { rm } from "node:fs/promises";
import { Socket } from "node:net";
import { afterAll, beforeAll } from "vite-plus/test";
import { Pool } from "pg";
import { enableResumeBuild, markResumeBuild } from "@reactive-resume/api/features/runs/resume-build";
import { enableRoleSearch } from "@reactive-resume/api/features/search/procedure";
import { getPool } from "@reactive-resume/db/client";
import { setup } from "./environment";
import { seed, seedShared } from "./fixture";
import { migrate, snapshot, startAiStandIn } from "./harness";
import { checkOwned, checkPublic } from "./run";

/** Seeds both accounts before a file's tests and answers the function that checks one entry of the table. */
export function twoAccounts() {
	let admin: Pool;
	let world: World;
	const connect = Socket.prototype.connect;

	beforeAll(async () => {
		admin = new Pool({ connectionString: setup.databaseUrl });
		await admin.query(`CREATE SCHEMA ${setup.schema}`);
		const pool = getPool();
		await migrate(pool);
		Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
			const [first] = (Array.isArray(args[0]) ? args[0] : args) as [{ host?: string; path?: string } | undefined];
			const host = typeof first === "object" ? first.host : undefined;
			if (host && !["127.0.0.1", "::1", "localhost", setup.databaseHost].includes(host)) {
				queueMicrotask(() => this.destroy(new Error(`${host} isn't reached in this test`)));
				return this;
			}
			return Reflect.apply(connect, this, args) as Socket;
		} as typeof connect;
		enableResumeBuild();
		enableRoleSearch();
		const ai = await startAiStandIn();
		await seedShared();
		const alice = await seed("alice", ai);
		const bob = await seed("bob", ai);
		const saved = await snapshot(pool, setup.schema, setup.files);
		world = { alice, bob, pool, saved, ai };
	}, 60_000);

	afterAll(async () => {
		Socket.prototype.connect = connect;
		markResumeBuild(null);
		enableRoleSearch(false);
		await world?.ai.stop();
		await world?.saved.drop();
		await getPool().end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${setup.schema} CASCADE`);
		await admin?.end();
		await rm(setup.files, { recursive: true, force: true });
	});

	return {
		/** Tables of the schema without a row of Alice's. */
		tablesWithoutAlice: () => world.saved.tablesWithoutAlice,
		check: (entry: Entry, call: Call, read?: Read) =>
			entry.kind === "public"
				? checkPublic(world, call, entry.calls, read)
				: checkOwned(world, call, entry.inputs, entry.options, read),
	};
}
