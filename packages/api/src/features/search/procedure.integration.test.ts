import type { RoleAssessment, RoleTerms } from "@reactive-resume/schema/role-search";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { roleAssessmentSchema } from "@reactive-resume/schema/role-search";
import { truncateCascade } from "../../test-database";
import { encryptCredential } from "../ai/credentials";
import { WebAccessError } from "../web-access/contracts";
import { CONNECTION_CHANGED, NO_KNOWLEDGE, REPLIES_UNREADABLE, SEARCH_TIMED_OUT } from "./errors";
import { SCORE_SYSTEM, TERMS_SYSTEM } from "./prompts";
import { knownTerms, textHash } from "./roles";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("../runs/limits", () => ({
	RUN_STEP_ATTEMPTS: 3,
	RUN_LEASE_MS: 30_000,
	RUN_HEARTBEAT_MS: 1_000,
	RUN_WORKER_IDLE_MS: 20,
	RUN_RETRY_DELAY_MS: 0,
	RUN_CLAIM_CANDIDATES: 20,
	RUN_ERROR_CHARS: 2_000,
}));
vi.mock("./limits", async (original) => ({
	...(await original<typeof import("./limits")>()),
	PAGE_ROOM_WAIT_MS: 1,
}));
// The account's own connections, never a server-wide one.
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return {
		env: { ...actual.env, AI_PROVIDER: undefined, AI_MODEL: undefined, AI_API_KEY: undefined, AI_BASE_URL: undefined },
	};
});
// No test opens a page or asks a provider: pages and replies are whatever the test says.
const web = vi.hoisted(() => ({ read: vi.fn(), connection: null as { provider: "firecrawl" } | null }));
vi.mock("../applications/posting", async (original) => ({
	...(await original<typeof import("../applications/posting")>()),
	readPostingPage: web.read,
}));
vi.mock("../web-access/credentials", async (original) => {
	const actual = await original<typeof import("../web-access/credentials")>();
	return { webAccessService: { ...actual.webAccessService, resolve: async () => web.connection } };
});
type Asked = { text: string; prompt: unknown; model: string; action: string; maxOutputTokens: number | undefined };
type ScoreSent = { posting: { text: string }; facts: { id: string }[]; stories: { id: string }[] };
const ai = vi.hoisted(() => ({
	asked: [] as Asked[],
	reply: (_text: string, _signal?: AbortSignal): string | Promise<string> => "",
	/** Requests to score a role, apart from the ones above, which read terms. */
	scoring: [] as (Asked & { sent: ScoreSent })[],
	score: (_sent: ScoreSent, _signal?: AbortSignal): string | Promise<string> => "",
}));
vi.mock("../ai/service", async (original) => ({
	...(await original<typeof import("../ai/service")>()),
	getModel: ({ model, usage }: { model: string; usage: { action: string } }) =>
		new MockLanguageModelV4({
			modelId: model,
			doGenerate: async ({ prompt, maxOutputTokens, abortSignal }) => {
				const last = prompt.at(-1)?.content;
				const text = Array.isArray(last) && last[0]?.type === "text" ? last[0].text : "";
				const asked = { text, prompt, model, action: usage.action, maxOutputTokens };
				let reply: string | Promise<string>;
				if (JSON.stringify(prompt[0]).includes("how well one job posting fits")) {
					const sent = JSON.parse(text);
					ai.scoring.push({ ...asked, sent });
					reply = ai.score(sent, abortSignal);
				} else {
					ai.asked.push(asked);
					reply = ai.reply(text, abortSignal);
				}
				return {
					content: [{ type: "text", text: await reply }],
					finishReason: { unified: "stop", raw: "stop" },
					usage: {
						inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
						outputTokens: { total: 5, text: 5, reasoning: 0 },
					},
					warnings: [],
				};
			},
		}),
}));

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

function getDb() {
	if (!fixture.db) throw new Error("Database unavailable");
	return fixture.db;
}

const silent: RoleTerms = {
	pay: null,
	employment: null,
	officeDays: null,
	onCall: null,
	travelPercent: null,
	clearance: null,
	seniority: null,
};
const saying = (terms: Partial<RoleTerms> = {}) => JSON.stringify({ ...silent, ...terms });
const scoring = (values: object = {}) =>
	JSON.stringify({
		strengths: [{ text: "Runs Kubernetes", factIds: ["kubernetes"] }],
		gaps: ["No Rust yet"],
		note: "Close to your work.",
		score: 84,
		...values,
	});
const refuses = (statusCode: number, headers: Record<string, string> = {}) =>
	new APICallError({
		message: "made-up refusal echoing the posting",
		url: "https://provider.example.test/v1/chat",
		requestBodyValues: {},
		statusCode,
		responseHeaders: headers,
	});
const hours = (count: number) => count * 60 * 60_000;
const ago = (count: number) => new Date(Date.now() - hours(count));

describe.skipIf(!databaseUrl)("role search", () => {
	let search: typeof import("./service");
	let runs: typeof import("../runs/service").runsService;
	let worker: typeof import("../runs/worker");
	let jobs: typeof import("../career/jobs").careerJobs;
	let providers: typeof import("../ai-providers/service").aiProvidersService;
	let procedure: typeof import("./procedure");
	let admin: Pool;
	let pool: Pool;
	const schemaName = `atw_search_${randomUUID().replaceAll("-", "")}`;

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${schemaName} -c statement_timeout=10000`,
		});
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		search = await import("./service");
		procedure = await import("./procedure");
		({ runsService: runs } = await import("../runs/service"));
		worker = await import("../runs/worker");
		({ careerJobs: jobs } = await import("../career/jobs"));
		({ aiProvidersService: providers } = await import("../ai-providers/service"));
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	beforeEach(async () => {
		procedure.enableRoleSearch();
		web.connection = null;
		web.read.mockReset();
		web.read.mockImplementation(async (url: string) => ({ text: `Fresh text of ${url}`, closesAt: null }));
		ai.asked.length = 0;
		ai.reply = () => saying();
		ai.scoring.length = 0;
		ai.score = () => scoring();
		await truncateCascade(pool, ["user", "job_board"]);
		const suffix = randomUUID().slice(0, 8);
		for (const id of ["alice", "bob"]) {
			await getDb()
				.insert(tables.user)
				.values({
					id,
					name: `${id} Example`,
					email: `${id}@example.test`,
					username: `${id}-${suffix}`,
					displayUsername: `${id}-${suffix}`,
				});
			await getDb()
				.insert(tables.aiProvider)
				.values({
					id: `${id}-ai`,
					userId: id,
					label: `Made-up ${id}`,
					provider: "openai",
					model: "made-up-main",
					fastModel: "made-up-fast",
					capableModel: "made-up-capable",
					enabled: true,
					isDefault: true,
					testStatus: "success",
					...encryptCredential("made-up-key"),
				});
		}
		await addFact("kubernetes", { text: "Ran Kubernetes clusters" });
	});

	afterEach(() => {
		procedure.enableRoleSearch(false);
		vi.useRealTimers();
	});

	const addFact = async (id: string, values: Partial<typeof tables.careerFact.$inferInsert> = {}) => {
		await getDb()
			.insert(tables.careerFact)
			.values({
				id,
				userId: "alice",
				text: `Fact ${id}`,
				category: "accomplishment",
				source: { kind: "manual", id, quote: id },
				sourceKey: id,
				...values,
			});
	};
	const prefer = async (values: object, aiLimits: object = {}) => {
		const data = careerProfileDataSchema.parse(values);
		await getDb()
			.insert(tables.careerProfile)
			.values({ userId: "alice", data, aiLimits: aiLimits as never })
			.onConflictDoUpdate({ target: tables.careerProfile.userId, set: { data } });
	};
	/** Which roles' postings were sent to be scored, in order. */
	const scoredTexts = () => ai.scoring.map(({ sent }) => sent.posting.text);
	const inOffice = { officeDays: { value: 5, quote: "Text of" } };
	/** Waits until the call is stopped, as a slow provider's would be. */
	const never = (signal?: AbortSignal) =>
		new Promise<string>((_resolve, reject) => {
			if (signal?.aborted) return reject(signal.reason);
			signal?.addEventListener("abort", () => reject(signal.reason));
		});

	type Role = typeof tables.careerOpportunity.$inferInsert;
	/** A found role whose page was read an hour ago, so a search takes its text as it is. */
	const role = async (id: string, values: Partial<Role> = {}) => {
		await getDb()
			.insert(tables.careerOpportunity)
			.values({
				id,
				userId: "alice",
				url: `https://jobs.example.test/${id}`,
				role: "Platform engineer",
				company: "Fictional Robotics",
				snippet: "",
				description: `Text of ${id}`,
				discoverySource: { query: "platform", checkedAt: ago(1).toISOString() },
				...values,
			});
	};
	const roleOf = async (id: string) => {
		const [row] = await getDb().select().from(tables.careerOpportunity).where(eq(tables.careerOpportunity.id, id));
		if (!row) throw new Error("No role");
		return row;
	};
	const assessed = (id: string, values: Partial<RoleAssessment> = {}): RoleAssessment => ({
		status: "terms",
		terms: silent,
		openChecked: true,
		termsModel: "made-up-fast",
		runId: "an-earlier-run",
		textHash: textHash(`Text of ${id}`),
		tries: 0,
		at: ago(48).toISOString(),
		...values,
	});
	const start = async (postings = 20, userId = "alice") => {
		const { recipientVersion } = await providers.getRunnableById({ id: `${userId}-ai`, userId });
		return search.startRoleSearch(userId, { providerId: `${userId}-ai`, recipientVersion, postings });
	};
	const runOf = async (id: string) => {
		const [run] = await getDb().select().from(tables.careerRun).where(eq(tables.careerRun.id, id));
		if (!run) throw new Error("No run");
		return run;
	};
	/** Works the run until it stops waiting for a worker. */
	const drive = async (id: string) => {
		for (let claims = 0; claims < 20; claims++) {
			const { status } = await runOf(id);
			if (status !== "queued" && status !== "running") return runs.getRun("alice", id);
			await worker.workNextRun();
		}
		throw new Error("The run didn't settle");
	};
	const outputs = (run: Awaited<ReturnType<typeof drive>>) =>
		Object.fromEntries(run.steps.map((step) => [step.key, step.output]));
	const askedFor = (text: string) => ai.asked.filter((call) => call.text === text).length;

	it("checks each waiting role, reads the open ones' terms and counts the rest", async () => {
		await getDb()
			.insert(tables.careerProfile)
			.values({
				userId: "alice",
				data: careerProfileDataSchema.parse({ targetRoles: ["Platform engineer"], maxOfficeDays: 2 }),
			});
		await getDb()
			.insert(tables.jobBoard)
			.values({ id: "board", ats: "ashby", host: "api.ashbyhq.com", slug: "made-up" });
		const posting = { boardId: "board", title: "Platform engineer" };
		await getDb()
			.insert(tables.jobBoardPosting)
			.values([
				{ ...posting, id: "listed", externalId: "1", url: "https://jobs.example.test/listed" },
				{ ...posting, id: "gone", externalId: "2", url: "https://jobs.example.test/gone", closedAt: new Date() },
			]);
		const pay = [{ min: 90_000, max: 120_000, currency: "EUR", period: "year" as const }];
		await role("board-open", { source: "board", postingId: "listed", pay, discoverySource: null });
		await role("board-closed", { source: "board", postingId: "gone", discoverySource: null });
		await role("page-open", { discoverySource: { query: "platform", checkedAt: ago(25).toISOString() } });
		await role("page-closed", { discoverySource: { query: "platform", checkedAt: ago(25).toISOString() } });
		await role("page-broken", { discoverySource: null });
		await role("page-recent", { updatedAt: ago(72) });
		web.read.mockImplementation(async (url: string) => {
			if (url.endsWith("page-closed")) return "closed";
			if (url.endsWith("page-broken")) throw new WebAccessError("unreachable");
			return { text: "Fresh text: hybrid, 4 days in the office", closesAt: new Date("2031-01-02T00:00:00Z") };
		});
		ai.reply = (text) =>
			text.startsWith("Fresh")
				? saying({
						officeDays: { value: 4, quote: "4 days in the office" },
						seniority: { value: "senior", quote: "a senior role" },
					})
				: saying({ pay: { value: [{ min: 1, max: 2, currency: "EUR", period: "year" }], quote: "Text of" } });

		const { id } = await start();
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(outputs(run)).toMatchObject({
			read: { closed: 2 },
			terms: { read: 4, kept: 0, failed: 0, left: 0 },
			score: { scored: 3, leftOut: 1, failed: 0, left: 0 },
			finish: { read: 6, closed: 2, terms: 4, leftOut: 1, scored: 3, good: 3, failed: 0, left: 0 },
		});
		expect(run.steps.map(({ display }) => [display.label, display.summary])).toEqual([
			["Choose the roles", "Chose 6 roles."],
			["Check they're open", "3 open, 2 closed, 1 couldn't be checked."],
			["Read the terms", "4 read."],
			["Score against Knowledge", "3 scored, 1 left out by a dealbreaker."],
			["Finish", "4 with terms, 3 scored, 3 at or above your lowest score, 1 left out by a dealbreaker, 2 closed."],
		]);
		expect(run.steps[2]).toMatchObject({ model: "made-up-fast", usage: { inputTokens: 40, outputTokens: 20 } });

		// Only the pages whose last reading is over a day old, or unknown, were opened.
		expect(web.read.mock.calls.map(([url]) => String(url).split("/").at(-1)).sort()).toEqual([
			"page-broken",
			"page-closed",
			"page-open",
		]);
		for (const closed of ["board-closed", "page-closed"])
			expect(await roleOf(closed)).toMatchObject({ closedAt: expect.any(Date), assessment: null });

		const open = await roleOf("page-open");
		expect(open.description).toBe("Fresh text: hybrid, 4 days in the office");
		expect(open.closesAt).toEqual(new Date("2031-01-02T00:00:00Z"));
		expect(Date.parse(open.discoverySource?.checkedAt ?? "")).toBeGreaterThan(ago(1).getTime());
		expect(roleAssessmentSchema.parse(open.assessment)).toEqual({
			status: "terms",
			// The quote about seniority isn't in the posting.
			terms: { ...silent, officeDays: { value: 4, quote: "4 days in the office" } },
			openChecked: true,
			termsModel: "made-up-fast",
			runId: id,
			textHash: textHash(open.description),
			tries: 0,
			at: expect.any(String),
		});
		// The board's pay counts while the board posts it, so it isn't saved with what the model read.
		const listed = await roleOf("board-open");
		expect(listed.assessment?.terms?.pay?.quote).toBe("Text of");
		expect(knownTerms(listed)?.terms.pay).toEqual({ value: pay, quote: "EUR 90,000–120,000 a year" });
		expect(await roleOf("page-broken")).toMatchObject({
			description: "Text of page-broken",
			closedAt: null,
			assessment: { status: "scored", openChecked: false },
		});
		// Discovery rereads pages by this date, so a search that didn't read the page leaves it.
		const recent = await roleOf("page-recent");
		expect(recent.assessment?.openChecked).toBe(true);
		expect(recent.updatedAt.getTime()).toBeLessThan(ago(71).getTime());
	});

	it("sends the posting's text and the instructions, and nothing about the user", async () => {
		await getDb()
			.insert(tables.careerProfile)
			.values({
				userId: "alice",
				data: careerProfileDataSchema.parse({ targetRoles: ["SECRET target"], priorities: "SECRET priority" }),
				aiLimits: { actionPostingChars: 500, jsonOutputTokens: 2048 } as never,
			});
		await getDb()
			.insert(tables.careerFact)
			.values({
				id: "fact",
				userId: "alice",
				text: "SECRET fact",
				category: "accomplishment",
				source: { kind: "manual", id: "fact", quote: "SECRET" },
				sourceKey: "fact",
			});
		await role("long", { description: "word ".repeat(400) });
		await drive((await start()).id);
		expect(ai.asked).toHaveLength(1);
		const [call] = ai.asked;
		expect(call).toMatchObject({ model: "made-up-fast", action: "role-search", maxOutputTokens: 2048 });
		expect(call?.text).toBe("word ".repeat(100).trim());
		expect(JSON.stringify(call?.prompt)).not.toContain("SECRET");
		expect(call?.prompt).toEqual([
			{ role: "system", content: expect.stringContaining(TERMS_SYSTEM) },
			{ role: "user", content: [expect.objectContaining({ type: "text", text: call?.text })] },
		]);
	});

	it("picks what New roles shows and still needs reading, newest find first, up to the number asked for", async () => {
		await getDb()
			.insert(tables.careerProfile)
			.values({
				userId: "alice",
				data: careerProfileDataSchema.parse({ excludeTitles: ["intern"], maxOfficeDays: 2 }),
			});
		await getDb()
			.insert(tables.application)
			.values({ id: "app", userId: "alice", company: "Fictional", role: "Engineer" });
		await role("oldest", { firstSeenAt: ago(9), lastSeenAt: new Date() });
		await role("middle", { firstSeenAt: ago(5), assessment: assessed("middle", { textHash: textHash("Older text") }) });
		await role("newest", {
			firstSeenAt: ago(1),
			assessment: assessed("newest", { status: "failed", terms: null, tries: 2 }),
		});
		// None of these: scored, left out by a dealbreaker, no text to score, failed three times, tracked, dismissed, closed, a title left out, another account's.
		await role("scored", { assessment: assessed("scored", { status: "scored", score: 70 }) });
		await role("blocked", { assessment: assessed("blocked", { terms: { ...silent, ...inOffice } }) });
		await role("no-text", { description: "", assessment: assessed("", { textHash: textHash("") }) });
		await role("given-up", { assessment: assessed("given-up", { status: "failed", terms: null, tries: 3 }) });
		await role("tracked", { trackedApplicationId: "app" });
		await role("dismissed", { dismissedAt: new Date() });
		await role("closed", { closedAt: new Date() });
		await role("excluded", { role: "Platform intern" });
		await role("bobs", { userId: "bob" });

		const shown = (await jobs.opportunities("alice")).map((row) => row.id).sort();
		expect(shown).toEqual(["given-up", "middle", "newest", "no-text", "oldest", "tracked"]);
		const [left] = await jobs.leftOutRoles("alice");
		expect(left?.roles.map((row) => row.id).sort()).toEqual(["blocked", "scored"]);
		const first = await drive((await start(2)).id);
		expect(outputs(first)["setup"]).toEqual({ roles: ["newest", "middle"] });
		const second = await drive((await start()).id);
		expect(outputs(second)["setup"]).toEqual({ roles: ["oldest"] });
		expect((await jobs.opportunities("alice")).map((row) => row.id).sort()).toEqual(shown);
	});

	it("completes with zero counts and no AI call when nothing waits", async () => {
		const run = await drive((await start()).id);
		expect(run.status).toBe("completed");
		expect(outputs(run)["finish"]).toEqual({
			read: 0,
			closed: 0,
			terms: 0,
			leftOut: 0,
			scored: 0,
			good: 0,
			failed: 0,
			left: 0,
		});
		expect(run.steps[0]?.display.summary).toBe("No roles to read.");
		expect([...ai.asked, ...ai.scoring]).toEqual([]);
	});

	it("reads a page through the web connection when the built-in reader gives nothing", async () => {
		web.connection = { provider: "firecrawl" };
		await role("rendered", { discoverySource: null });
		await role("unsure", { discoverySource: null });
		await role("blocked", { discoverySource: null });
		await role("gone", { discoverySource: null });
		await role("filled", { discoverySource: null });
		web.read.mockImplementation(async (url: string, { connection }: { connection: unknown }) => {
			if (/blocked|filled$/.test(url) && !connection) throw new WebAccessError("unreachable");
			if (url.endsWith("filled")) return "closed";
			if (!connection || /blocked|gone$/.test(url)) return "not-one";
			if (url.endsWith("unsure")) throw new WebAccessError("timeout");
			return { text: "Rendered text", closesAt: null };
		});
		expect((await drive((await start()).id)).status).toBe("completed");
		expect((await roleOf("rendered")).description).toBe("Rendered text");
		// One reader failed and the other didn't recognize the page: that isn't a closed role, whichever came first.
		for (const id of ["unsure", "blocked"])
			expect(await roleOf(id)).toMatchObject({ closedAt: null, assessment: { openChecked: false } });
		for (const id of ["gone", "filled"])
			expect(await roleOf(id)).toMatchObject({ closedAt: expect.any(Date), assessment: null });
	});

	it("waits for room when the app's own page limit is reached, for a while", async () => {
		await role("patient", { discoverySource: null });
		web.read.mockRejectedValueOnce(new WebAccessError("rate-limit"));
		await drive((await start()).id);
		expect((await roleOf("patient")).assessment?.openChecked).toBe(true);

		await role("crowded", { discoverySource: null });
		web.read.mockReset();
		web.read.mockRejectedValue(new WebAccessError("rate-limit"));
		await drive((await start()).id);
		expect(web.read).toHaveBeenCalledTimes(6);
		expect((await roleOf("crowded")).assessment?.openChecked).toBe(false);
	});

	it("doesn't ask again for finished roles after the worker stops halfway through the terms", async () => {
		for (const [at, id] of ["one", "two", "three", "four"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		const { id } = await start();
		const stop = new AbortController();
		ai.reply = (text, signal) => {
			if (text !== "Text of three" || stop.signal.aborted) return saying();
			stop.abort();
			return new Promise((_resolve, reject) => {
				if (signal?.aborted) return reject(signal.reason);
				signal?.addEventListener("abort", () => reject(signal.reason));
			});
		};
		while (!stop.signal.aborted) await worker.workNextRun(undefined, stop.signal);
		expect((await runOf(id)).status).toBe("queued");
		expect(ai.asked.map((call) => call.text)).toEqual(["Text of one", "Text of two", "Text of three"]);
		expect((await roleOf("two")).assessment?.runId).toBe(id);
		expect((await roleOf("three")).assessment).toBeNull();

		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(ai.asked.map((call) => call.text)).toEqual([
			"Text of one",
			"Text of two",
			"Text of three",
			"Text of three",
			"Text of four",
		]);
		expect(outputs(run)["terms"]).toEqual({ read: 4, kept: 0, failed: 0, left: 0 });
	});

	it("pauses at the provider's limit until its reset, then goes on by itself with the roles that are left", async () => {
		for (const [at, id] of ["one", "two", "three"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		let limited = true;
		ai.reply = (text) => {
			if (text === "Text of two" && limited) throw refuses(429, { "retry-after": "600" });
			return saying();
		};
		const { id } = await start();
		const before = Date.now();
		const paused = await drive(id);
		expect(paused.status).toBe("paused");
		const until = paused.display.pause?.kind === "provider-limit" ? paused.display.pause.until : null;
		expect(until?.getTime()).toBeGreaterThanOrEqual(before + 600_000);
		expect(until?.getTime()).toBeLessThan(before + 660_000);
		expect(paused.display.pause).toMatchObject({ provider: "Made-up alice" });
		expect((await runOf(id)).pauseReason).toMatchObject({
			kind: "provider-limit",
			step: "terms",
			detail: {
				limited: [
					{
						connection: { id: "alice-ai", label: "Made-up alice", model: "made-up-fast" },
						reason: "provider-limit",
						until: until?.toISOString(),
					},
				],
			},
		});
		// Nothing to do before the reset.
		expect(await worker.workNextRun()).toBe(false);

		limited = false;
		vi.setSystemTime((until?.getTime() ?? 0) + 1);
		await worker.workNextRun();
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(outputs(run)["terms"]).toEqual({ read: 3, kept: 0, failed: 0, left: 0 });
		expect([askedFor("Text of one"), askedFor("Text of two"), askedFor("Text of three")]).toEqual([1, 2, 1]);
	});

	it("ends with what it has when the provider is still at its limit after 24 hours", async () => {
		for (const [at, id] of ["one", "two", "three"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		ai.reply = (text) => {
			if (text !== "Text of one") throw refuses(402);
			return saying();
		};
		const { id } = await start();
		expect((await drive(id)).status).toBe("paused");
		const later = { runAfter: new Date(), pauseReason: null, status: "queued" as const };
		const resume = async (createdAt: Date) => {
			await getDb()
				.update(tables.careerRun)
				.set({ ...later, createdAt })
				.where(eq(tables.careerRun.id, id));
			await getDb().update(tables.careerRunStep).set({ pauseReason: null }).where(eq(tables.careerRunStep.runId, id));
		};
		await resume(ago(23));
		expect((await drive(id)).status).toBe("paused");
		await resume(ago(25));
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(outputs(run)["finish"]).toMatchObject({ terms: 1, failed: 0, left: 2 });
		expect(run.steps[2]?.display.summary).toBe("1 read, 2 left for the next search.");
		expect((await roleOf("two")).assessment).toBeNull();

		ai.reply = () => saying();
		const next = await drive((await start()).id);
		expect(outputs(next)["setup"]).toEqual({ roles: ["two", "three"] });
	});

	it("tries a role again after a transient error or an unreadable reply, then leaves it as failed and goes on", async () => {
		await role("flaky", { firstSeenAt: ago(1) });
		await role("hopeless", {
			firstSeenAt: ago(2),
			assessment: assessed("hopeless", { status: "failed", terms: null, tries: 1 }),
		});
		await role("refused", { firstSeenAt: ago(3) });
		await role("fine", { firstSeenAt: ago(4) });
		ai.reply = (text) => {
			if (text === "Text of flaky" && askedFor(text) === 1) throw refuses(503);
			if (text === "Text of flaky" && askedFor(text) === 2) return "I'd rather not.";
			if (text === "Text of hopeless") return '{"pay":"plenty"}';
			if (text === "Text of refused") throw refuses(400);
			return saying();
		};
		const run = await drive((await start()).id);
		expect(run.status).toBe("completed");
		expect(outputs(run)["finish"]).toMatchObject({ read: 4, terms: 2, failed: 2 });
		expect(askedFor("Text of flaky")).toBe(3);
		expect(askedFor("Text of hopeless")).toBe(3);
		expect(askedFor("Text of refused")).toBe(1);
		expect((await roleOf("flaky")).assessment).toMatchObject({ status: "scored", tries: 0 });
		expect((await roleOf("hopeless")).assessment).toMatchObject({ status: "failed", terms: null, tries: 2 });
		expect((await roleOf("refused")).assessment).toMatchObject({ status: "failed", tries: 1 });
	});

	it("fails when no role could be read, counts that once, and asks for them all again on Retry", async () => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.reply = () => "No JSON here.";
		const { id } = await start();
		const run = await drive(id);
		expect(run).toMatchObject({
			status: "failed",
			error: REPLIES_UNREADABLE,
			display: { failure: REPLIES_UNREADABLE },
		});
		expect((await roleOf("two")).assessment).toMatchObject({ status: "failed", tries: 1, runId: id });
		// Two roles, three tries of the step, three asks each.
		expect(ai.asked).toHaveLength(18);

		ai.reply = () => saying();
		await runs.retryRun("alice", id);
		expect(outputs(await drive(id))["terms"]).toEqual({ read: 2, kept: 0, failed: 0, left: 0 });
	});

	it("names the time limit a search uses when every call times out", async () => {
		await getDb()
			.insert(tables.careerProfile)
			.values({
				userId: "alice",
				data: careerProfileDataSchema.parse({}),
				aiLimits: { actionTimeoutSeconds: 31, buildCallTimeoutSeconds: 900 } as never,
			});
		await role("slow");
		// Only the search's own limit runs out, and at once.
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 31_000 ? 1 : ms));
		ai.reply = (_text, signal) =>
			new Promise((_resolve, reject) => {
				if (signal?.aborted) return reject(signal.reason);
				signal?.addEventListener("abort", () => reject(signal.reason));
			});
		const run = await drive((await start()).id).finally(() => timer.mockRestore());
		expect(run).toMatchObject({ status: "failed", error: SEARCH_TIMED_OUT, display: { failure: SEARCH_TIMED_OUT } });
		expect(run.display.failure).toContain('"Time limit for Fit, Apply and other actions"');
	});

	it("asks for every role again after they all failed, even when the next try pauses halfway", async () => {
		for (const [at, id] of ["one", "two", "three"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		// The outage: three roles, three asks each.
		ai.reply = (text) => {
			if (ai.asked.length <= 9) throw refuses(503);
			if (text === "Text of two" && ai.asked.length === 11) throw refuses(429);
			if (text === "Text of three") return "No JSON here.";
			return saying();
		};
		const { id } = await start();
		expect((await drive(id)).status).toBe("paused");
		await runs.resumeRun("alice", id);
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(outputs(run)["terms"]).toEqual({ read: 2, kept: 0, failed: 1, left: 0 });
		expect((await roleOf("three")).assessment).toMatchObject({ status: "failed", tries: 1, runId: id });
	});

	it.each([401, 404])(
		"stops at once when the provider refuses the connection with %i, and counts no role",
		async (code) => {
			await role("one", { firstSeenAt: ago(1) });
			await role("two", { firstSeenAt: ago(2) });
			ai.reply = () => {
				throw refuses(code);
			};
			const run = await drive((await start()).id);
			expect(run).toMatchObject({ status: "failed", error: `Status ${code}`, display: { failure: `Status ${code}` } });
			expect(ai.asked).toHaveLength(1);
			expect((await roleOf("one")).assessment).toBeNull();
		},
	);

	it.each([
		["changed", { model: "another-model" }],
		["switched off", { enabled: false }],
	])("fails without another call once the connection is %s", async (_what, change) => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.reply = async () => {
			await getDb().update(tables.aiProvider).set(change).where(eq(tables.aiProvider.id, "alice-ai"));
			return saying();
		};
		const run = await drive((await start()).id);
		expect(run).toMatchObject({
			status: "failed",
			error: CONNECTION_CHANGED,
			display: { failure: CONNECTION_CHANGED },
		});
		expect(ai.asked).toHaveLength(1);
		expect((await roleOf("two")).assessment).toBeNull();
	});

	it("writes nothing after it is canceled", async () => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		const { id } = await start();
		ai.reply = async (text) => {
			if (text === "Text of two") await runs.cancelRun("alice", id);
			return saying();
		};
		expect((await drive(id)).status).toBe("canceled");
		expect((await roleOf("one")).assessment?.runId).toBe(id);
		expect((await roleOf("two")).assessment).toBeNull();
	});

	it.each(["dismissed", "tracked", "closed"])("leaves out a role %s while the search runs", async (how) => {
		await getDb()
			.insert(tables.application)
			.values({ id: "app", userId: "alice", company: "Fictional", role: "Engineer" });
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.reply = async () => {
			if (how === "dismissed") await jobs.dismissOpportunity("alice", "two");
			else
				await getDb()
					.update(tables.careerOpportunity)
					.set(how === "tracked" ? { trackedApplicationId: "app" } : { closedAt: new Date() })
					.where(eq(tables.careerOpportunity.id, "two"));
			return saying();
		};
		const run = await drive((await start()).id);
		expect(outputs(run)["terms"]).toEqual({ read: 1, kept: 0, failed: 0, left: 0 });
		expect(ai.asked).toHaveLength(1);
	});

	it("scores each role that passes the dealbreakers with the capable model, and sends no fact for the others", async () => {
		await prefer({ maxOfficeDays: 2, targetRoles: ["Platform engineer"], priorities: "Calm teams" });
		for (const [at, id] of ["good", "office", "weak"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		ai.reply = (text) => saying(text === "Text of office" ? inOffice : {});
		ai.score = ({ posting }) => scoring(posting.text === "Text of weak" ? { score: 41, strengths: [] } : {});
		const { id } = await start();
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(outputs(run)).toMatchObject({
			score: { scored: 2, leftOut: 1, failed: 0, left: 0 },
			finish: { terms: 3, leftOut: 1, scored: 2, good: 1 },
		});
		expect(run.steps[3]).toMatchObject({ key: "score", model: "made-up-capable", usage: { inputTokens: 20 } });

		expect(scoredTexts()).toEqual(["Text of good", "Text of weak"]);
		expect(ai.scoring[0]).toMatchObject({
			model: "made-up-capable",
			action: "role-search",
			sent: {
				terms: silent,
				targetRoles: ["Platform engineer"],
				priorities: "Calm teams",
				facts: [{ id: "kubernetes", text: "Ran Kubernetes clusters" }],
			},
		});
		expect(JSON.stringify(ai.scoring[0]?.prompt)).toContain(JSON.stringify(SCORE_SYSTEM).slice(1, -1));
		// The role left out was only ever asked about without anything of the user's.
		for (const { prompt } of ai.asked) expect(JSON.stringify(prompt)).not.toMatch(/Kubernetes clusters|Calm teams/);

		const good = await roleOf("good");
		expect(roleAssessmentSchema.parse(good.assessment)).toEqual({
			status: "scored",
			terms: silent,
			openChecked: true,
			termsModel: "made-up-fast",
			score: 84,
			note: "Close to your work.",
			strengths: [{ text: "Runs Kubernetes", factIds: ["kubernetes"] }],
			gaps: ["No Rust yet"],
			scoreModel: "made-up-capable",
			scoredAt: expect.any(String),
			runId: id,
			textHash: textHash("Text of good"),
			tries: 0,
			at: expect.any(String),
		});
		// Below the lowest score the user keeps, and saved all the same.
		expect((await roleOf("weak")).assessment).toMatchObject({ status: "scored", score: 41 });
		const office = (await roleOf("office")).assessment;
		expect(office).toMatchObject({ status: "terms", runId: id });
		expect(office).not.toHaveProperty("score");
	});

	it("scores a role it left out once the dealbreaker is cleared, without reading its terms again", async () => {
		await prefer({ maxOfficeDays: 2 });
		await role("office");
		await role("gone", { firstSeenAt: ago(2) });
		ai.reply = () => saying(inOffice);
		await drive((await start()).id);
		expect(ai.scoring).toEqual([]);
		expect(outputs(await drive((await start()).id))["setup"]).toEqual({ roles: [] });

		await prefer({});
		// A day later its page is opened again, and that one says the other role has closed.
		const checkedAt = ago(30).toISOString();
		await getDb()
			.update(tables.careerOpportunity)
			.set({ discoverySource: { query: "platform", checkedAt } });
		web.read.mockImplementation(async (url: string) =>
			url.endsWith("gone") ? "closed" : { text: "Text of office", closesAt: null },
		);
		ai.asked.length = 0;
		const run = await drive((await start()).id);
		expect(outputs(run)).toMatchObject({
			read: { closed: 1 },
			terms: { read: 0, kept: 1, failed: 0 },
			finish: { terms: 1, scored: 1, leftOut: 0, closed: 1 },
		});
		expect(run.steps[2]?.display.summary).toBe("0 read, 1 read before.");
		expect(ai.asked).toEqual([]);
		expect(scoredTexts()).toEqual(["Text of office"]);
		expect((await roleOf("office")).assessment).toMatchObject({
			status: "scored",
			terms: { ...silent, ...inOffice },
			termsModel: "made-up-fast",
			score: 84,
		});
		expect((await roleOf("gone")).assessment).not.toHaveProperty("score");
	});

	it("sends only shared Knowledge that is switched on when each call is prepared", async () => {
		await getDb()
			.insert(tables.application)
			.values({ id: "app", userId: "alice", company: "Fictional", role: "Engineer" });
		await getDb().insert(tables.careerFactGroup).values({ userId: "alice", group: "health", private: true });
		await addFact("private", { group: "health" });
		await addFact("private-below", { group: "health/more" });
		await addFact("off", { status: "excluded" });
		await addFact("archived", { status: "archived" });
		await addFact("one-job", { applicationId: "app" });
		await addFact("later-off");
		await addFact("retried-off");
		await addFact("bobs", { userId: "bob" });
		const data = { situation: "", task: "", action: "", result: "", reflection: "", tags: [], applicationId: null };
		await getDb()
			.insert(tables.careerStory)
			.values([
				{ id: "told", userId: "alice", data: { ...data, title: "Told", factIds: ["kubernetes"] } },
				{ id: "untold", userId: "alice", data: { ...data, title: "Untold", factIds: ["private"] } },
				{ id: "later", userId: "alice", data: { ...data, title: "Later", factIds: ["later-off"] } },
			] as never);
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		const switchOff = (id: string) =>
			getDb().update(tables.careerFact).set({ status: "excluded" }).where(eq(tables.careerFact.id, id));
		ai.score = async () => {
			// While the first role is scored, then between two tries for the second.
			if (ai.scoring.length === 1) await switchOff("later-off");
			if (ai.scoring.length === 2) {
				await switchOff("retried-off");
				throw refuses(503);
			}
			return scoring();
		};
		expect((await drive((await start()).id)).status).toBe("completed");
		expect(
			ai.scoring.map(({ sent }) => [sent.facts.map(({ id }) => id).sort(), sent.stories.map(({ id }) => id).sort()]),
		).toEqual([
			[
				["kubernetes", "later-off", "retried-off"],
				["later", "told"],
			],
			[["kubernetes", "retried-off"], ["told"]],
			[["kubernetes"], ["told"]],
		]);
	});

	it.each(["between two tries", "while it waits its turn", "during a pause"])(
		"sends nothing more for a role a dealbreaker set %s leaves out",
		async (when) => {
			await role("one", { firstSeenAt: ago(1) });
			await role("two", { firstSeenAt: ago(2) });
			ai.reply = (text) => saying(text === "Text of two" ? inOffice : {});
			ai.score = async ({ posting }) => {
				const second = posting.text === "Text of two";
				if (when === "while it waits its turn" ? !second : second) await prefer({ maxOfficeDays: 2 });
				if (second) throw refuses(when === "during a pause" ? 429 : 503);
				return scoring();
			};
			const { id } = await start();
			if (when === "during a pause") {
				expect((await drive(id)).status).toBe("paused");
				await runs.resumeRun("alice", id);
			}
			const run = await drive(id);
			expect(run.status).toBe("completed");
			expect(outputs(run)["score"]).toEqual({ scored: 1, leftOut: 1, failed: 0, left: 0 });
			expect(scoredTexts()).toEqual(["Text of one", ...(when === "while it waits its turn" ? [] : ["Text of two"])]);
			expect((await roleOf("two")).assessment).toMatchObject({ status: "terms", tries: 0 });
		},
	);

	it("doesn't score a finished role again after the worker stops halfway through the scores", async () => {
		for (const [at, id] of ["one", "two", "three"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		const { id } = await start();
		const stop = new AbortController();
		ai.score = ({ posting }, signal) => {
			if (posting.text !== "Text of two" || stop.signal.aborted) return scoring();
			stop.abort();
			return never(signal);
		};
		while (!stop.signal.aborted) await worker.workNextRun(undefined, stop.signal);
		expect((await runOf(id)).status).toBe("queued");
		expect((await roleOf("one")).assessment).toMatchObject({ status: "scored", runId: id });
		expect((await roleOf("two")).assessment).toMatchObject({ status: "terms", runId: id });

		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(scoredTexts()).toEqual(["Text of one", "Text of two", "Text of two", "Text of three"]);
		expect(ai.asked).toHaveLength(3);
		expect(outputs(run)["score"]).toEqual({ scored: 3, leftOut: 0, failed: 0, left: 0 });
	});

	it("pauses the scores at the provider's limit until its reset, then scores the roles that are left", async () => {
		for (const [at, id] of ["one", "two", "three"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		let limited = true;
		ai.score = ({ posting }) => {
			if (posting.text === "Text of two" && limited) throw refuses(429, { "retry-after": "600" });
			return scoring();
		};
		const { id } = await start();
		const paused = await drive(id);
		expect(paused.status).toBe("paused");
		expect(paused.display.pause).toMatchObject({ provider: "Made-up alice" });
		expect((await runOf(id)).pauseReason).toMatchObject({
			kind: "provider-limit",
			step: "score",
			detail: { limited: [{ connection: { id: "alice-ai", model: "made-up-capable" } }] },
		});
		const until = paused.display.pause?.kind === "provider-limit" ? paused.display.pause.until : null;
		expect(await worker.workNextRun()).toBe(false);

		limited = false;
		vi.setSystemTime((until?.getTime() ?? 0) + 1);
		await worker.workNextRun();
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(scoredTexts()).toEqual(["Text of one", "Text of two", "Text of two", "Text of three"]);
		expect(ai.asked).toHaveLength(3);
	});

	it("ends with the scores it has when the provider is still at its limit after 24 hours", async () => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.score = ({ posting }) => {
			if (posting.text === "Text of two") throw refuses(402);
			return scoring();
		};
		const { id } = await start();
		await getDb()
			.update(tables.careerRun)
			.set({ createdAt: ago(25) })
			.where(eq(tables.careerRun.id, id));
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(run.steps[3]?.display.summary).toBe("1 scored, 1 left for the next search.");
		expect(outputs(run)["finish"]).toMatchObject({ terms: 2, scored: 1, left: 1 });

		ai.score = () => scoring();
		const next = await drive((await start()).id);
		expect(outputs(next)).toMatchObject({ setup: { roles: ["two"] }, terms: { kept: 1 }, score: { scored: 1 } });
		expect(ai.asked).toHaveLength(2);
	});

	it("keeps the terms of a role whose score failed, and scores it in a later search, three searches at most", async () => {
		await role("fine", { firstSeenAt: ago(1) });
		await role("mute", { firstSeenAt: ago(2) });
		ai.score = ({ posting }) => (posting.text === "Text of mute" ? scoring({ score: undefined }) : scoring());
		const { id } = await start();
		expect(outputs(await drive(id))["score"]).toEqual({ scored: 1, leftOut: 0, failed: 1, left: 0 });
		// A reply without a score is asked for again, twice by default.
		expect(scoredTexts().filter((text) => text === "Text of mute")).toHaveLength(3);
		expect((await roleOf("mute")).assessment).toMatchObject({
			status: "failed",
			terms: silent,
			termsModel: "made-up-fast",
			tries: 1,
			runId: id,
		});
		for (const tries of [2, 3]) {
			await role(`fine-${tries}`);
			expect(outputs(await drive((await start()).id))["terms"]).toMatchObject({ read: 1, kept: 1 });
			expect((await roleOf("mute")).assessment).toMatchObject({ status: "failed", terms: silent, tries });
		}
		expect(outputs(await drive((await start()).id))["setup"]).toEqual({ roles: [] });
		expect(askedFor("Text of mute")).toBe(1);
	});

	it("fails when no role could be scored, beside one it left out, and scores them all on Retry", async () => {
		await prefer({ maxOfficeDays: 2 });
		for (const [at, id] of ["one", "two", "office"].entries()) await role(id, { firstSeenAt: ago(at + 1) });
		ai.reply = (text) => saying(text === "Text of office" ? inOffice : {});
		ai.score = () => "I'd rather not.";
		const { id } = await start();
		expect(await drive(id)).toMatchObject({ status: "failed", display: { failure: REPLIES_UNREADABLE } });
		expect((await roleOf("two")).assessment).toMatchObject({ status: "failed", terms: silent, tries: 1 });
		// Two roles, three tries of the step, three asks each.
		expect(ai.scoring).toHaveLength(18);

		ai.score = () => scoring();
		await runs.retryRun("alice", id);
		expect(outputs(await drive(id))["score"]).toEqual({ scored: 2, leftOut: 1, failed: 0, left: 0 });
		expect(ai.asked).toHaveLength(3);
	});

	it("scores a role it had left out even when no new role's terms can be read", async () => {
		await role("cleared", { firstSeenAt: ago(2), assessment: assessed("cleared") });
		await role("new", { firstSeenAt: ago(1) });
		ai.reply = () => "No JSON here.";
		const run = await drive((await start()).id);
		expect(run.status).toBe("completed");
		expect(outputs(run)).toMatchObject({
			terms: { read: 0, kept: 1, failed: 1 },
			finish: { terms: 1, scored: 1, failed: 1 },
		});
		expect(scoredTexts()).toEqual(["Text of cleared"]);
		expect((await roleOf("new")).assessment).toMatchObject({ status: "failed", tries: 1 });
	});

	it("gives a role back its terms when a dealbreaker leaves it out after every score failed", async () => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.reply = (text) => saying(text === "Text of two" ? inOffice : {});
		ai.score = () => "I'd rather not.";
		const { id } = await start();
		expect((await drive(id)).status).toBe("failed");
		await prefer({ maxOfficeDays: 2 });
		ai.score = ({ posting }) => {
			// The dealbreaker counts from the next try of the step, so the one it leaves out isn't asked about again.
			expect(posting.text).toBe("Text of one");
			return scoring();
		};
		await runs.retryRun("alice", id);
		await drive(id);
		expect((await roleOf("one")).assessment?.status).toBe("scored");
		const out = (await roleOf("two")).assessment;
		expect(out).toMatchObject({ status: "terms", terms: { ...silent, ...inOffice }, tries: 0 });
	});

	describe("the notice a search leaves", () => {
		const notices = () => getDb().select().from(tables.careerNotification).orderBy(tables.careerNotification.key);
		const unread = (key: string, notice: typeof tables.careerNotification.$inferInsert.notice, userId = "alice") =>
			getDb().insert(tables.careerNotification).values({ userId, key, notice });
		const schedules = { type: "opportunities" as const, count: 1, query: "" };

		it("counts the scored roles shown and the ones left out, and replaces older unread ones", async () => {
			await prefer({ maxOfficeDays: 2, minRoleScore: 80 });
			for (const id of ["strong", "good", "weak", "office", "broken"]) await role(id);
			// Shown too, and none of this search's: read by an earlier one, or by nobody.
			await role("earlier", { assessment: assessed("earlier", { status: "scored", score: 95 }) });
			await role("earlier-weak", { assessment: assessed("earlier-weak", { status: "scored", score: 5 }) });
			ai.reply = (text) => (text === "Text of broken" ? "no terms" : saying(text === "Text of office" ? inOffice : {}));
			ai.score = ({ posting }) => scoring(posting.text === "Text of weak" ? { score: 41 } : {});
			await unread("boards", { ...schedules, source: "boards" });
			await unread("web", { ...schedules, query: "platform" });
			await unread("email", { type: "email-failed" });
			await unread("bobs", schedules, "bob");

			const { id } = await start();
			expect((await drive(id)).status).toBe("completed");
			const rows = await notices();
			expect(rows.map((row) => [row.key, row.readAt !== null])).toEqual([
				["boards", true],
				["bobs", false],
				["email", false],
				[`role-search:${id}`, false],
				["web", true],
			]);
			expect(rows[3]).toMatchObject({
				userId: "alice",
				url: "/dashboard/career",
				notice: { type: "opportunities", source: "role-search", count: 2, leftOut: 2, query: "" },
			});
			const shown = (await jobs.opportunities("alice")).map((row) => row.id).sort();
			expect(shown).toEqual(["broken", "earlier", "good", "strong"]);
			const [company] = await jobs.leftOutRoles("alice");
			expect(company?.roles.map((row) => row.id).sort()).toEqual(["earlier-weak", "office", "weak"]);
		});

		it("isn't written when the search shows none, and doesn't touch the ones there are", async () => {
			await prefer({ minRoleScore: 90 });
			await role("weak");
			await unread("boards", { ...schedules, source: "boards" });
			expect((await drive((await start()).id)).status).toBe("completed");
			expect((await notices()).map((row) => [row.key, row.readAt])).toEqual([["boards", null]]);
		});

		it("is written once when the last step starts again, and says nothing of a role handled since", async () => {
			await role("one");
			await role("two");
			ai.score = async ({ posting }) => {
				if (posting.text === "Text of two") await jobs.dismissOpportunity("alice", "one");
				return scoring();
			};
			// The one scored first is dismissed while the other is scored.
			await getDb()
				.update(tables.careerOpportunity)
				.set({ firstSeenAt: ago(5) })
				.where(eq(tables.careerOpportunity.id, "two"));
			const { id } = await start();
			const run = await drive(id);
			const [written] = await notices();
			expect(written?.notice).toEqual({ type: "opportunities", source: "role-search", count: 1, query: "" });

			// A newer notice came before the worker that stopped is replaced.
			await unread("web", { ...schedules, query: "platform" });
			const { finish } = await import("./finish");
			await finish({
				run: await runOf(id),
				inputs: outputs(run),
				signal: new AbortController().signal,
				lockRun: async () => async () => {},
			} as unknown as Parameters<typeof finish>[0]);
			expect((await notices()).map((row) => [row.key, row.readAt])).toEqual([
				[`role-search:${id}`, null],
				["web", null],
			]);
		});
	});

	it("finishes a search whose terms were read before roles were scored", async () => {
		await role("one");
		ai.score = () => {
			throw refuses(429);
		};
		const { id } = await start();
		expect((await drive(id)).status).toBe("paused");
		const steps = tables.careerRunStep;
		await getDb()
			.update(steps)
			.set({ output: { read: 1, failed: 0, left: 0 } })
			.where(and(eq(steps.runId, id), eq(steps.key, "terms")));
		ai.score = () => scoring();
		await runs.resumeRun("alice", id);
		expect(outputs(await drive(id))["finish"]).toMatchObject({ terms: 1, scored: 1 });
	});

	it("leaves a role whose text changed before its score to the next search", async () => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.score = async () => {
			await getDb()
				.update(tables.careerOpportunity)
				.set({ description: "A new text" })
				.where(eq(tables.careerOpportunity.id, "two"));
			return scoring();
		};
		expect(outputs(await drive((await start()).id))["score"]).toMatchObject({ scored: 1, failed: 0 });
		expect(scoredTexts()).toEqual(["Text of one"]);
		expect(outputs(await drive((await start()).id))).toMatchObject({ setup: { roles: ["two"] }, terms: { read: 1 } });
		expect(scoredTexts()).toEqual(["Text of one", "A new text"]);
	});

	it("scores nothing more once the connection changed", async () => {
		await role("one", { firstSeenAt: ago(1) });
		await role("two", { firstSeenAt: ago(2) });
		ai.score = async () => {
			await getDb()
				.update(tables.aiProvider)
				.set({ capableModel: "another-model" })
				.where(eq(tables.aiProvider.id, "alice-ai"));
			return scoring();
		};
		expect(await drive((await start()).id)).toMatchObject({ status: "failed", error: CONNECTION_CHANGED });
		expect(scoredTexts()).toEqual(["Text of one"]);
	});

	it("needs no connection for a role without a text, and doesn't score it", async () => {
		await role("no-text", { description: "" });
		const { id } = await start();
		await getDb().update(tables.aiProvider).set({ enabled: false }).where(eq(tables.aiProvider.id, "alice-ai"));
		const run = await drive(id);
		expect(run.status).toBe("completed");
		expect(outputs(run)).toMatchObject({ terms: { read: 1 }, score: { scored: 0, failed: 0 } });
		expect([...ai.asked, ...ai.scoring]).toEqual([]);
		expect((await roleOf("no-text")).assessment).toMatchObject({ status: "terms", terms: silent });
	});

	it("saves no score after it is canceled", async () => {
		await role("one");
		const { id } = await start();
		ai.score = async () => {
			await runs.cancelRun("alice", id);
			return scoring();
		};
		expect((await drive(id)).status).toBe("canceled");
		expect((await roleOf("one")).assessment?.status).toBe("terms");
	});

	it.each(["none at all", "only a private one", "none left when it scores"])(
		"asks for facts first when Knowledge has %s",
		async (what) => {
			await role("one");
			const empty = () => getDb().update(tables.careerFact).set({ status: "excluded" });
			if (what === "none left when it scores") {
				ai.reply = async () => {
					await empty();
					return saying();
				};
			} else await empty();
			if (what === "only a private one") {
				await getDb().insert(tables.careerFactGroup).values({ userId: "alice", group: "health", private: true });
				await addFact("private", { group: "health" });
			}
			const run = await drive((await start()).id);
			expect(run).toMatchObject({ status: "failed", error: NO_KNOWLEDGE, display: { failure: NO_KNOWLEDGE } });
			expect(ai.asked).toHaveLength(what === "none left when it scores" ? 1 : 0);
			expect(ai.scoring).toEqual([]);
		},
	);

	it("runs one search at a time for each account", async () => {
		await role("one");
		expect(await search.latestRoleSearch("alice")).toBeNull();
		const first = await start();
		const running = { code: "CONFLICT", message: "An AI search is already running." };
		await expect(start()).rejects.toMatchObject(running);
		await start(20, "bob");
		expect(await search.latestRoleSearch("alice")).toEqual(await runs.getRun("alice", first.id));

		// A failed search can't be retried beside a newer one either.
		await getDb().update(tables.careerRun).set({ status: "failed" }).where(eq(tables.careerRun.id, first.id));
		const second = await start();
		await expect(runs.retryRun("alice", first.id)).rejects.toMatchObject(running);
		expect((await search.latestRoleSearch("alice"))?.id).toBe(second.id);
	});

	it("starts only on a server with a worker, and on the connection as it was approved", async () => {
		await expect(
			search.startRoleSearch("alice", { providerId: "alice-ai", recipientVersion: "0".repeat(64), postings: 1 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			search.startRoleSearch("alice", { providerId: "bob-ai", recipientVersion: "0".repeat(64), postings: 1 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		procedure.enableRoleSearch(false);
		await expect(start()).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: "The AI search isn't available on this server.",
		});
		expect(await search.latestRoleSearch("alice")).toBeNull();
	});
});
