import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { Pool, type PoolClient } from "pg";
import { waitForBlocked } from "./test-database";

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("waitForBlocked", () => {
	const suite = `wait_for_blocked_${randomUUID().replaceAll("-", "")}`;
	const other = `${suite}_other`;
	let admin: Pool;
	let pool: Pool;
	let otherPool: Pool;
	let holder: PoolClient;
	let waiting: Promise<unknown>[];
	// An advisory lock needs no table: whoever asks for it waits until the holder's transaction ends.
	const key = Math.floor(Math.random() * 2 ** 31);
	const block = (from: Pool, label: string) =>
		waiting.push(from.query(`SELECT pg_advisory_xact_lock($1) /* ${label} */`, [key]));

	beforeAll(() => {
		admin = new Pool({ connectionString: databaseUrl });
		pool = new Pool({ connectionString: databaseUrl, application_name: suite });
		otherPool = new Pool({ connectionString: databaseUrl, application_name: other });
	});
	beforeEach(async () => {
		waiting = [];
		holder = await admin.connect();
		await holder.query("BEGIN");
		await holder.query("SELECT pg_advisory_xact_lock($1)", [key]);
		return async () => {
			await holder.query("ROLLBACK");
			holder.release();
			await Promise.all(waiting);
		};
	});
	afterAll(async () => {
		await Promise.all([admin, pool, otherPool].map((each) => each.end()));
	});

	it("returns once two connections are blocked, the second one behind the first", async () => {
		block(pool, "first");
		await waitForBlocked(admin, suite);
		await expect(waitForBlocked(admin, suite, { count: 2, timeout: 100 })).rejects.toThrow("saw 1");
		block(pool, "second");
		await waitForBlocked(admin, suite, { count: 2 });
	}, 30_000);

	it("ignores another suite's blocked connection", async () => {
		block(otherPool, "another suite");
		await waitForBlocked(admin, other);
		await expect(waitForBlocked(admin, suite, { timeout: 100 })).rejects.toThrow(
			`Expected 1 blocked connections of ${suite}, saw 0 after 100 ms. Blocked queries: none`,
		);
	}, 30_000);

	it("counts only the queries asked for, and names what was blocked when it gives up", async () => {
		block(pool, "update resume");
		await waitForBlocked(admin, suite, { query: /update resume/ });
		await expect(waitForBlocked(admin, suite, { query: /update letter/, timeout: 100 })).rejects.toThrow(
			`Expected 1 blocked connections of ${suite} matching /update letter/, saw 0 after 100 ms. ` +
				"Blocked queries: SELECT pg_advisory_xact_lock($1) /* update resume */",
		);
	}, 30_000);
});
