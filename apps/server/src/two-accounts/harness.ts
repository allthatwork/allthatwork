import type { Pool } from "pg";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { unzipSync } from "fflate";
import { Hono } from "hono";
import { ALICE } from "./fixture";

/** Runs every migration on a pool whose search_path is the test's own schema. */
export async function migrate(pool: Pool) {
	const migrations = new URL("../../../../migrations/", import.meta.url);
	const directories = (await readdir(migrations, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
		.map((entry) => entry.name)
		.sort();
	for (const directory of directories) {
		const file = new URL(`${directory}/migration.sql`, migrations);
		if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
	}
}

type Change = { table: string; side: "gone" | "new"; row: string };

/** Compares the whole database and the stored files with how the seed left them, and puts them back. */
export async function snapshot(pool: Pool, schema: string, filesRoot: string) {
	const base = `${schema}_base`;
	const { rows } = await pool.query<{ name: string }>(
		"SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1",
		[schema],
	);
	const tables = rows.map(({ name }) => name);
	await pool.query(`CREATE SCHEMA ${base}`);
	for (const table of tables) await pool.query(`CREATE TABLE ${base}."${table}" AS TABLE ${schema}."${table}"`);

	const diff = tables
		.flatMap((table) => {
			const now = `SELECT t::text FROM ${schema}."${table}" t`;
			const before = `SELECT t::text FROM ${base}."${table}" t`;
			return [
				`SELECT '${table}' AS "table", 'gone' AS side, x.t AS row FROM (${before} EXCEPT ALL ${now}) x`,
				`SELECT '${table}' AS "table", 'new' AS side, x.t AS row FROM (${now} EXCEPT ALL ${before}) x`,
			];
		})
		.join(" UNION ALL ");

	const readFiles = async () => {
		const files = new Map<string, Buffer>();
		for (const entry of await readdir(filesRoot, { recursive: true, withFileTypes: true }).catch(() => []))
			if (entry.isFile()) {
				const path = join(entry.parentPath, entry.name);
				files.set(path.slice(filesRoot.length + 1), await readFile(path));
			}
		return files;
	};
	const savedFiles = await readFiles();

	const tablesOfAlice: string[] = [];
	for (const table of tables) {
		const found = await pool.query(`SELECT 1 FROM ${base}."${table}" t WHERE t::text ~* $1 LIMIT 1`, [ALICE.source]);
		if (found.rowCount) tablesOfAlice.push(table);
	}
	// A row's running number must not depend on how many calls came before.
	const { rows: sequences } = await pool.query<{ name: string; last: string | null }>(
		"SELECT sequencename AS name, last_value::text AS last FROM pg_sequences WHERE schemaname = $1",
		[schema],
	);
	const resetSequences = sequences.map(
		({ name, last }) => `SELECT setval('${schema}."${name}"', ${last ?? 1}, ${last !== null})`,
	);
	/** Runs statements without the rules between tables: the rows they put back or take away belong together. */
	const run = async (statements: string[]) => {
		const client = await pool.connect();
		try {
			await client.query(
				["BEGIN", "SET LOCAL session_replication_role = replica", ...statements, ...resetSequences, "COMMIT"].join(
					"; ",
				),
			);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	};

	return {
		tables,
		/** Tables without a row of Alice's. */
		tablesWithoutAlice: tables.filter((table) => !tablesOfAlice.includes(table)),
		/** Takes every row of Alice's out, as if she never had an account. Restoring `tablesOfAlice` brings her back. */
		removeAlice: () =>
			run(tablesOfAlice.map((table) => `DELETE FROM ${schema}."${table}" t WHERE t::text ~* '${ALICE.source}'`)),
		tablesOfAlice,
		// Named, so Postgres plans this long query once on each connection.
		changes: async () => (await pool.query<Change>({ name: "changes", text: diff })).rows,
		restore: async (changed: Iterable<string>) => {
			const names = [...new Set(changed)];
			if (names.length)
				await run(
					names.flatMap((table) => [
						`DELETE FROM ${schema}."${table}"`,
						`INSERT INTO ${schema}."${table}" OVERRIDING SYSTEM VALUE SELECT * FROM ${base}."${table}"`,
					]),
				);
		},
		/** The keys of files that were added, removed or changed since the seed. */
		fileChanges: async () => {
			const files = await readFiles();
			return [...new Set([...files.keys(), ...savedFiles.keys()])].filter((key) => {
				const [now, before] = [files.get(key), savedFiles.get(key)];
				return !now || !before || !now.equals(before);
			});
		},
		restoreFiles: async (keys: string[]) => {
			for (const key of keys) {
				const path = join(filesRoot, key);
				const saved = savedFiles.get(key);
				if (!saved) await rm(path, { force: true });
				else {
					await mkdir(dirname(path), { recursive: true });
					await writeFile(path, saved);
				}
			}
		},
		drop: () => pool.query(`DROP SCHEMA IF EXISTS ${base} CASCADE`),
	};
}

/** Resolves once no query is running or waiting, twice in a row, so work a call left running has written its rows. */
export async function idle(pool: Pool, timeout = 10_000) {
	const deadline = Date.now() + timeout;
	for (let quiet = 0; quiet < 2;) {
		quiet = pool.waitingCount === 0 && pool.idleCount === pool.totalCount ? quiet + 1 : 0;
		if (Date.now() > deadline) throw new Error("The call left a query running for 10 seconds.");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

const latin = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

/** Bytes as text; a zip archive (an export, a Word file) as the text of every file in it. */
function bytesAsText(bytes: Uint8Array): string {
	if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return latin(bytes);
	return Object.entries(unzipSync(bytes))
		.map(([name, data]) => `${name}\n${bytesAsText(data)}`)
		.join("\n");
}

/** Marks what was read out of base64. */
const DECODED = ["\uE000", "\uE001"] as const;
/** Text with everything it holds as base64 (a file in JSON, a cursor, a token) read out after it. */
function stringAsText(value: string): string {
	const encoded = value.match(/[\w+/-]{24,}/g) ?? [];
	return [value, ...encoded.map((run) => `${DECODED[0]}${bytesAsText(Buffer.from(run, "base64"))}${DECODED[1]}`)].join(
		"\n",
	);
}

/** How long a stream that doesn't end by itself is read. */
const STREAM_MS = 300;

/** Everything an answer holds as one text: nested values, dates, files, archives and the first `parts` of a stream. */
export async function asText(value: unknown, parts = Infinity): Promise<string> {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return stringAsText(value);
	if (typeof value !== "object") return String(value);
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
	if (value instanceof Blob) {
		const name = value instanceof File ? value.name : "";
		return `${name}\n${bytesAsText(new Uint8Array(await value.arrayBuffer()))}`;
	}
	if (value instanceof Uint8Array) return bytesAsText(value);
	if (value instanceof Headers) return [...value].map((entry) => entry.join(": ")).join("\n");
	if (Symbol.asyncIterator in value) {
		const iterator = (value as AsyncIterable<unknown>)[Symbol.asyncIterator]();
		const read: string[] = [];
		const end = Date.now() + STREAM_MS;
		while (Date.now() < end && read.length < parts) {
			const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(1, end - Date.now())));
			const next = await Promise.race([iterator.next(), timeout]);
			if (!next || next.done) break;
			read.push(await asText(next.value));
		}
		return read.join("\n");
	}
	const entries = value instanceof Map ? [...value] : Object.entries(value);
	const lines = entries.map(async ([key, item]) => {
		const nested = item !== null && typeof item === "object";
		return `${String(key)}:${nested ? "\n" : " "}${await asText(item)}`;
	});
	return (await Promise.all(lines)).join("\n");
}

const escaped = (value: string) => value.replace(/[^\w\s]/g, "\\$&");

/**
 * A text without the values the caller sent, which an answer may repeat. Only whole ones: the username `alice` hides
 * neither `alicemark` nor `alice-resume`, and `alice-app` not `alice-app-saved`.
 */
export function withoutSent(text: string, sent: readonly string[]) {
	let rest = text;
	for (const value of [...new Set(sent)].sort((a, b) => b.length - a.length))
		if (value) rest = rest.replace(new RegExp(`(?<![\\w-])${escaped(value)}(?![\\w@-]|\\.\\w)`, "gi"), "<sent>");
	return rest;
}

/** Alice's text in an answer, with a few words around it; null when there is none. */
export function findAlice(text: string, secrets: readonly string[], sent: readonly string[] = []) {
	const rest = withoutSent(text, sent);
	const at = rest.search(ALICE);
	if (at >= 0) return rest.slice(Math.max(0, at - 80), at + 120);
	return secrets.some((secret) => rest.includes(secret)) ? "one of Alice's secrets" : null;
}

const HOUR = 3_600_000;
/** Now, or in 30 days, when what a call starts now ends: an old address, a session. */
const isNow = (time: number) => [0, 30 * 24 * HOUR].some((after) => Math.abs(time - after - Date.now()) < HOUR);

/** What is random or measured in an answer or a row, and what stands for it. */
const RANDOM: [RegExp, string][] = [
	[/\b(?!b0b00000)[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi, "<id>"],
	[/\brId[\w-]+/g, "<id>"],
	// Encrypted texts, password hashes, API keys, signatures, checksums and the addresses made up for new resumes.
	[/\$2b\$[\w./$]+/g, "<secret>"],
	[/(?:[\w-]|%2[BF]){40,}%3D/g, "<secret>"],
	[/[\w+/-]{16,}={0,2}\.[\w+/-]{16,}={0,2}\.[\w+/-]+={0,2}/g, "<secret>"],
	[/\b(?:rr_)?[a-z]{64}/gi, "<secret>"],
	[/[\w+/=-]{80,}/g, "<secret>"],
	[/\b[\da-f]{32,64}\b/g, "<checksum>"],
	[/(?<![\w-])(?:[\w-]{22}|[\w-]{32}|[\w-]{43})(?![\w-])/g, "<secret>"],
	[/\brr_\w{3}\b/g, "<secret>"],
	[/(?<![\w-])[\da-z]{12}(?![\w-]|":)/g, "<slug>"],
	[/"(?:uptime|latencyMs)":[^,}]+/g, "<measured>"],
];

/** A text that reads the same on every run: new IDs as `<id>`, the current time as `<now>`. */
export function steady(text: string) {
	// What was no text in base64 reads as noise, which one new ID changes.
	let rest = text.replace(/\uE000[^\uE001]*\uE001/g, (read) =>
		/[^\t\n\r -~\uE000\uE001]/.test(read) ? "<bytes>" : read,
	);
	for (const [random, name] of RANDOM) rest = rest.replace(random, name);
	return rest
		.replace(/\b(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d(?:\.\d+)?)(?:Z|\+00(?::?00)?)?/g, (at, date, time) =>
			isNow(Date.parse(`${date}T${time}Z`)) ? "<now>" : at,
		)
		.replace(/\b\d{13}\b/g, (at) => (isNow(Number(at)) ? "<now>" : at));
}

/** The fields, items and lines of a text, however often each is in it. */
function piecesOf(text: string) {
	const pieces = new Map<string, number>();
	for (const piece of text.split(/[\n,{}[\]]+/)) pieces.set(piece, (pieces.get(piece) ?? 0) + 1);
	return pieces;
}

/**
 * What only one of two texts holds; null when there is nothing. Their order doesn't count: rows with the same date come
 * in the order the database happens to store them.
 */
export function firstDifference(one: string, other: string) {
	if (one === other) return null;
	const [mine, theirs] = [piecesOf(one), piecesOf(other)];
	const only = (pieces: typeof mine, rest: typeof mine) =>
		[...pieces].filter(([piece, times]) => times > (rest.get(piece) ?? 0)).map(([piece]) => piece.slice(0, 120));
	const [here, there] = [only(mine, theirs), only(theirs, mine)];
	return here.length + there.length
		? `${JSON.stringify(here.slice(0, 5))} and ${JSON.stringify(there.slice(0, 5))}`
		: null;
}

/** One answer with a value for every field the app's prompts ask for; each reads the fields it knows. */
export const REPLY = {
	headline: "Headline",
	summary: "Summary",
	title: "Title",
	text: "Text",
	why: "Why",
	company: "Company",
	role: "Role",
	location: "",
	salary: "",
	works: "Works",
	strengthen: "Strengthen",
	opening: "Opening",
	note: "Note",
	focus: "Focus",
	honesty: "Honesty",
	reply: "Reply",
	nextRound: "Next round",
	round: "Technical",
	priority: "Priority",
	linkedin: "Message",
	email: { subject: "Subject", body: "Body" },
	score: 50,
	ask: null,
	remember: null,
	offer: null,
	missingStory: null,
	requirements: [],
	checks: [],
	plan: [],
	questions: [],
	stories: [],
	storyIds: [],
	factIds: [],
	practiceQuestions: [],
	verdicts: [],
	asks: [],
	unconfirmed: [],
	changes: [{ type: "follow-up", at: null, note: "Next step" }],
	suggestions: [],
	findings: [],
};

type AiRequest = { path: string; body: string };

/**
 * The stand-in for every AI provider: OpenAI's chat API on the loopback address, answering with `reply` and keeping
 * what it was sent.
 */
export async function startAiStandIn() {
	const requests: AiRequest[] = [];
	const state = { reply: REPLY as string | object };
	const app = new Hono();
	app.all("*", async (c) => {
		const body = Buffer.from(await c.req.arrayBuffer()).toString("latin1");
		requests.push({ path: c.req.path, body });
		if (c.req.path.includes("/audio/speech")) return c.body("ID3 sound", 200, { "content-type": "audio/mpeg" });
		if (c.req.path.includes("/audio/")) return c.json({ text: "words", segments: [], language: "en", duration: 1 });
		const content = typeof state.reply === "string" ? state.reply : JSON.stringify(state.reply);
		const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
		const common = { id: "stand-in", created: 1, model: "stand-in" };
		if (!/"stream":\s*true/.test(body))
			return c.json({
				...common,
				object: "chat.completion",
				choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
				usage,
			});
		const chunk = (delta: object, finish: string | null) =>
			`data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], usage: finish ? usage : null })}\n\n`;
		const stream = `${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
		return c.body(stream, 200, { "content-type": "text/event-stream" });
	});
	const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const started = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(started));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("The AI stand-in has no port");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		state,
		stop: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				if ("closeAllConnections" in server) server.closeAllConnections();
			}),
	};
}
