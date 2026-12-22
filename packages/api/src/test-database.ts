import type { Pool } from "pg";

const statements = new WeakMap<Pool, Map<string, string>>();

/**
 * Empties the tables like `TRUNCATE <tables> CASCADE`, for suites that reset before every test. TRUNCATE replaces the
 * files of each of the ~50 tables that reference a user, about 200 ms per test; deleting a test's few rows takes a
 * few milliseconds. Like TRUNCATE it fires no triggers and checks no foreign keys, which needs a superuser, as the
 * local and CI test databases have. SET LOCAL ends with the transaction, so no pooled connection keeps it.
 */
export async function truncateCascade(pool: Pool, tables: string[]) {
	const cache = statements.get(pool) ?? new Map<string, string>();
	statements.set(pool, cache);
	const key = tables.join();
	let statement = cache.get(key);
	if (!statement) {
		const { rows } = await pool.query<{ name: string }>(
			`WITH RECURSIVE closure(oid) AS (
				SELECT unnest($1::regclass[])::oid
				UNION SELECT constraints.conrelid FROM pg_constraint constraints
				JOIN closure ON constraints.confrelid = closure.oid WHERE constraints.contype = 'f'
			) SELECT oid::regclass::text AS name FROM closure`,
			[tables],
		);
		statement = ["SET LOCAL session_replication_role = replica", ...rows.map((row) => `DELETE FROM ${row.name}`)].join(
			";\n",
		);
		cache.set(key, statement);
	}
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		await client.query(statement);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
}

/**
 * Waits until `count` connections of one suite are blocked on a lock. Give that suite's pools its schema name as their
 * `application_name`: suites run side by side on one database, and another suite's lock must not end this wait. It
 * counts by name rather than by which connection holds the lock, because a second waiter is blocked by the first.
 * Throws when nothing blocks in time, so a test never goes on without the race it is about.
 */
export async function waitForBlocked(
	observer: Pool,
	application: string,
	{ count = 1, query, timeout = 15_000 }: { count?: number; query?: RegExp; timeout?: number } = {},
) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const { rows } = await observer.query<{ query: string }>(
			"SELECT query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
			[application],
		);
		const blocked = rows.filter((row) => !query || query.test(row.query));
		if (blocked.length >= count) return;
		if (Date.now() >= deadline)
			throw new Error(
				`Expected ${count} blocked connections of ${application}${query ? ` matching ${query}` : ""}, saw ${blocked.length} ` +
					`after ${timeout} ms. Blocked queries: ${rows.map((row) => row.query).join("; ") || "none"}`,
			);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
