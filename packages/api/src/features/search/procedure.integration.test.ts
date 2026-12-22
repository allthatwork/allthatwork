import type { DbOrTx } from "@reactive-resume/db/client";
import type { RoleAssessment, RoleTerms } from "@reactive-resume/schema/role-search";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { FOUND_BY_IN_APP_SEARCH } from "@reactive-resume/schema/applications/data";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { roleAssessmentSchema } from "@reactive-resume/schema/role-search";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { truncateCascade } from "../../test-database";
import { encryptCredential } from "../ai/credentials";
import { WebAccessError } from "../web-access/contracts";
import { CONNECTION_CHANGED, NO_KNOWLEDGE, NO_TARGET_ROLES, REPLIES_UNREADABLE, SEARCH_TIMED_OUT } from "./errors";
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
const web = vi.hoisted(() => ({
	read: vi.fn(),
	search: vi.fn(),
	searches: false,
	connection: null as { provider: "firecrawl" } | null,
}));
vi.mock("../applications/posting", async (original) => ({
	...(await original<typeof import("../applications/posting")>()),
	readPostingPage: web.read,
	searchJobPostings: web.search,
}));
vi.mock("../web-access/credentials", async (original) => {
	const actual = await original<typeof import("../web-access/credentials")>();
	return {
		webAccessService: {
			...actual.webAccessService,
			resolve: async () => web.connection,
			canSearch: async () => web.searches,
			usesBuiltInSearch: async () => false,
		},
	};
});
const boardFetch = vi.hoisted(() => vi.fn());
vi.mock("../boards/ats", async (original) => ({
	...(await original<typeof import("../boards/ats")>()),
	fetchBoard: boardFetch,
}));
type Asked = { text: string; prompt: unknown; model: string; action: string; maxOutputTokens: number | undefined };
type ScoreSent = {
	today: string;
	preferences: object;
	jobs: { title: string; company: string; period: string }[];
	posting: { text: string };
	facts: { id: string }[];
	stories: { id: string }[];
};
type TitlesSent = {
	targetRoles: string[];
	places: string[];
	priorities: string;
	maxOfficeDays: number | null;
	maxTravelPercent: number | null;
	titles: { id: string; title: string; company: string; place: string }[];
};
const ai = vi.hoisted(() => ({
	asked: [] as Asked[],
	reply: (_text: string, _signal?: AbortSignal): string | Promise<string> => "",
	/** Requests to score a role, apart from the ones above, which read terms. */
	scoring: [] as (Asked & { sent: ScoreSent })[],
	score: (_sent: ScoreSent, _signal?: AbortSignal): string | Promise<string> => "",
	/** Requests to pick from new titles, apart from both. */
	picking: [] as (Asked & { sent: TitlesSent })[],
	pick: (_sent: TitlesSent, _signal?: AbortSignal): string | Promise<string> => "",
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
				} else if (JSON.stringify(prompt[0]).includes("which new job postings are worth opening")) {
					const sent = JSON.parse(text);
					ai.picking.push({ ...asked, sent });
					reply = ai.pick(sent, abortSignal);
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
const picking = (ids: string[]) => JSON.stringify({ ids });
const refuses = (statusCode: number, headers: Record<string, string> = {}) =>
	new APICallError({
		message: "made-up refusal echoing the posting",
		url: "https://provider.example.test/v1/chat",
		requestBodyValues: {},
		statusCode,
		responseHeaders: headers,
	});
const outOfBudget = (resetAt: Date) =>
	new ORPCError("AI_BUDGET_REACHED", {
		status: 429,
		message: "You've used this month's AI budget on this server. It starts again on January 1.",
		data: { resetAt: resetAt.toISOString() },
	});
const hours = (count: number) => count * 60 * 60_000;
const ago = (count: number) => new Date(Date.now() - hours(count));

describe.skipIf(!databaseUrl)("role search", () => {
	let search: typeof import("./service");
	let runs: typeof import("../runs/service").runsService;
	let worker: typeof import("../runs/worker");
	let jobs: typeof import("../career/jobs").careerJobs;
	let career: typeof import("../career/service").careerService;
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
		({ careerService: career } = await import("../career/service"));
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
		ai.picking.length = 0;
		ai.pick = ({ titles }) => picking(titles.map(({ id }) => id));
		web.searches = false;
		web.search.mockReset();
		web.search.mockResolvedValue([]);
		boardFetch.mockReset();
		boardFetch.mockRejectedValue(new Error("unreachable"));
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
		await prefer({});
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
	/** Saves Preferences, with the target role a search needs. */
	const prefer = async (values: object, aiLimits: object = {}) => {
		const data = careerProfileDataSchema.parse({ targetRoles: ["Platform engineer"], ...values });
		await getDb()
			.insert(tables.careerProfile)
			.values({ userId: "alice", data, aiLimits: aiLimits as never })
			.onConflictDoUpdate({ target: tables.careerProfile.userId, set: { data, aiLimits: aiLimits as never } });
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
		await prefer({ targetRoles: ["Platform engineer"], maxOfficeDays: 2 });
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
			["Check your preferences", "Looking for 1 target role."],
			["Look for new roles", "0 new titles. Web search was skipped."],
			["Pick which to read", "0 picked, 6 to read now."],
			["Check they're open", "3 open, 2 closed, 1 couldn't be checked."],
			["Read the terms", "4 read."],
			["Score against Knowledge", "3 scored, 1 left out by a dealbreaker."],
			["Finish", "4 with terms, 3 scored, 3 at or above your lowest score, 1 left out by a dealbreaker, 2 closed."],
		]);
		expect(run.steps[4]).toMatchObject({ model: "made-up-fast", usage: { inputTokens: 40, outputTokens: 20 } });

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
		await prefer(
			{ targetRoles: ["SECRET target"], priorities: "SECRET priority" },
			{ actionPostingChars: 500, jsonOutputTokens: 2048 },
		);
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
		await prefer({ excludeTitles: ["intern"], maxOfficeDays: 2 });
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
		const [left] = (await jobs.leftOutRoles("alice")).companies;
		expect(left?.roles.map((row) => row.id).sort()).toEqual(["blocked", "scored"]);
		const first = await drive((await start(2)).id);
		expect(outputs(first)["shortlist"]).toMatchObject({ roles: ["newest", "middle"] });
		const second = await drive((await start()).id);
		expect(outputs(second)["shortlist"]).toMatchObject({ roles: ["oldest"] });
		expect((await jobs.opportunities("alice")).map((row) => row.id).sort()).toEqual(shown);
	});

	it("completes with zero counts and no AI call when nothing waits", async () => {
		const run = await drive((await start()).id);
		expect(run.status).toBe("completed");
		expect(outputs(run)["finish"]).toEqual({
			lookedFrom: expect.any(String),
			read: 0,
			closed: 0,
			terms: 0,
			leftOut: 0,
			scored: 0,
			good: 0,
			failed: 0,
			left: 0,
		});
		expect([...ai.picking, ...ai.asked, ...ai.scoring]).toEqual([]);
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

	it("started by hand, pauses until next month when the AI budget is used up", async () => {
		await role("one");
		const until = new Date(Date.now() + hours(200));
		ai.reply = () => {
			throw outOfBudget(until);
		};
		const paused = await drive((await start()).id);
		expect(paused).toMatchObject({ status: "paused", display: { pause: { kind: "provider-limit", until } } });
		expect(askedFor("Text of one")).toBe(1);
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
		expect(run.steps[4]?.display.summary).toBe("1 read, 2 left for the next search.");
		expect((await roleOf("two")).assessment).toBeNull();

		ai.reply = () => saying();
		const next = await drive((await start()).id);
		expect(outputs(next)["shortlist"]).toMatchObject({ roles: ["two", "three"] });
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
		await prefer({}, { actionTimeoutSeconds: 31, buildCallTimeoutSeconds: 900 });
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
			expect(run).toMatchObject({ status: "failed", error: `Status ${code}`, display: { failure: `Status ${code}.` } });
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
		expect(run.steps[5]).toMatchObject({ key: "score", model: "made-up-capable", usage: { inputTokens: 20 } });

		expect(scoredTexts()).toEqual(["Text of good", "Text of weak"]);
		expect(ai.scoring[0]).toMatchObject({
			model: "made-up-capable",
			action: "role-search",
			sent: {
				terms: silent,
				preferences: { targetRoles: ["Platform engineer"], priorities: "Calm teams", maxOfficeDays: 2 },
				jobs: [],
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

	describe("the jobs a score is sent", () => {
		/** A resume with one job at `company`, changed `days` days ago. */
		const resume = async (id: string, days: number, values: Partial<typeof tables.resume.$inferInsert> = {}) => {
			const { experience } = defaultResumeData.sections;
			const job = {
				id: "job",
				hidden: false,
				company: `Company ${id}`,
				position: "Engineer",
				location: "SECRET town",
				period: "2013 – Present",
				website: { url: "", label: "", inlineLink: false },
				description: "<ul><li>SECRET bullet</li></ul>",
				roles: [],
			};
			await getDb()
				.insert(tables.resume)
				.values({
					id,
					userId: "alice",
					name: "SECRET resume",
					slug: id,
					data: {
						...defaultResumeData,
						basics: { ...defaultResumeData.basics, name: "SECRET name", email: "secret@example.test", phone: "SECRET" },
						summary: { ...defaultResumeData.summary, content: "<p>SECRET summary</p>" },
						sections: { ...defaultResumeData.sections, experience: { ...experience, items: [job] } },
					},
					updatedAt: ago(days * 24),
					...values,
				});
		};
		const base = (baseResumeId: string) => career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId }));
		const sentJobs = async () => {
			await role("one", { firstSeenAt: ago(1) });
			await role("two", { firstSeenAt: ago(2) });
			expect((await drive((await start()).id)).status).toBe("completed");
			expect(ai.scoring).toHaveLength(2);
			expect(ai.scoring[1]?.sent.jobs).toEqual(ai.scoring[0]?.sent.jobs);
			return ai.scoring[0]?.sent.jobs.map(({ company }) => company);
		};
		const ignored = async () => {
			await getDb()
				.insert(tables.application)
				.values({ id: "app", userId: "alice", company: "Fictional", role: "Engineer" });
			await resume("made-for-a-job", 0, { applicationId: "app" });
			await resume("trashed", 0, { trashedAt: new Date() });
			await resume("archived", 0, { archivedAt: new Date() });
			await resume("bobs", 0, { userId: "bob" });
		};

		it("come from the resume rules' base, over a newer resume, with nothing else of it", async () => {
			await prefer({ maxOfficeDays: 1, dealbreakers: { maxTravelPercent: 20 } });
			await resume("chosen", 30);
			await resume("newest", 1);
			await base("chosen");
			expect(await sentJobs()).toEqual(["Company chosen"]);
			expect(ai.scoring[0]?.sent).toMatchObject({
				today: new Date().toISOString().slice(0, 10),
				preferences: { maxOfficeDays: 1, maxTravelPercent: 20 },
				jobs: [{ title: "Engineer", company: "Company chosen", period: "2013 – Present" }],
			});
			expect(JSON.stringify([...ai.scoring, ...ai.asked, ...ai.picking])).not.toMatch(/secret/i);
		});

		it("come from the newest resume not made for an application without a base", async () => {
			await ignored();
			await resume("older", 9);
			await resume("newest", 3);
			expect(await sentJobs()).toEqual(["Company newest"]);
		});

		it("come from that one too once the base is in Trash", async () => {
			await resume("chosen", 1);
			await resume("other", 5);
			await base("chosen");
			await getDb().update(tables.resume).set({ trashedAt: new Date() }).where(eq(tables.resume.id, "chosen"));
			expect(await sentJobs()).toEqual(["Company other"]);
		});

		it("are none without a resume to take them from", async () => {
			await ignored();
			expect(await sentJobs()).toEqual([]);
		});

		it("are none on a resume that can't be read, and the roles are scored all the same", async () => {
			await resume("broken", 1, { data: { sections: "not a resume" } as never });
			expect(await sentJobs()).toEqual([]);
		});

		it("are read once for a step, however many roles it scores", async () => {
			await resume("only", 1);
			ai.score = async () => {
				await getDb().delete(tables.resume);
				return scoring();
			};
			expect(await sentJobs()).toEqual(["Company only"]);
		});
	});

	it("scores a role it left out once the dealbreaker is cleared, without reading its terms again", async () => {
		await prefer({ maxOfficeDays: 2 });
		await role("office");
		await role("gone", { firstSeenAt: ago(2) });
		ai.reply = () => saying(inOffice);
		await drive((await start()).id);
		expect(ai.scoring).toEqual([]);
		expect(outputs(await drive((await start()).id))["shortlist"]).toMatchObject({ roles: [] });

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
		expect(run.steps[4]?.display.summary).toBe("0 read, 1 read before.");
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
		expect(run.steps[5]?.display.summary).toBe("1 scored, 1 left for the next search.");
		expect(outputs(run)["finish"]).toMatchObject({ terms: 2, scored: 1, left: 1 });

		ai.score = () => scoring();
		const next = await drive((await start()).id);
		expect(outputs(next)).toMatchObject({ shortlist: { roles: ["two"] }, terms: { kept: 1 }, score: { scored: 1 } });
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
		expect(outputs(await drive((await start()).id))["shortlist"]).toMatchObject({ roles: [] });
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
			const [company] = (await jobs.leftOutRoles("alice")).companies;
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

	describe("what the assistant says about a search", () => {
		const said = async () =>
			(
				await getDb()
					.select({ message: tables.agentMessage.uiMessage, title: tables.agentThread.title })
					.from(tables.agentMessage)
					.innerJoin(tables.agentThread, eq(tables.agentThread.id, tables.agentMessage.threadId))
					.orderBy(tables.agentMessage.createdAt)
			).map(({ message, title }) => [title, (message["parts"] as { text?: string }[])[0]?.text]);

		it("names the roles it kept, best first, and what left out most of the others, as the notice counts them", async () => {
			await prefer({ maxOfficeDays: 2, minRoleScore: 80 });
			for (const id of ["strong", "good", "weak", "office", "remote", "broken"])
				await role(id, { role: `Role ${id}`, ...(id === "good" ? { company: "" } : {}) });
			await role("earlier", { assessment: assessed("earlier", { status: "scored", score: 95 }) });
			ai.reply = (text) =>
				text === "Text of broken"
					? "no terms"
					: saying(["Text of office", "Text of remote"].includes(text) ? inOffice : {});
			ai.score = ({ posting }) => scoring({ score: { "Text of strong": 91, "Text of weak": 41 }[posting.text] ?? 84 });
			expect((await drive((await start()).id)).status).toBe("completed");
			expect(await said()).toEqual([
				[
					"AI search",
					"I read 5 roles and kept 2: Role strong at Fictional Robotics (91), Role good at jobs.example.test (84). 3 were left out, most often for office days.",
				],
			]);
			// Nothing new since: no second message.
			await jobs.dismissOpportunity("alice", "broken");
			expect((await drive((await start()).id)).status).toBe("completed");
			expect(await said()).toHaveLength(1);
		});

		it("says why it failed with the message the app shows", async () => {
			await role("one");
			ai.reply = () => "no terms";
			const run = await drive((await start()).id);
			expect(run.status).toBe("failed");
			expect(run.display.failure).toBeTruthy();
			expect(await said()).toEqual([["AI search", `The AI search failed. ${run.display.failure}`]]);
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
		expect(outputs(await drive((await start()).id))).toMatchObject({
			shortlist: { roles: ["two"] },
			terms: { read: 1 },
		});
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

	describe("finding new roles", () => {
		const url = (id: string) => `https://jobs.example.test/${id}`;
		const posted = (id: string, title: string, values: Partial<typeof tables.jobBoardPosting.$inferInsert> = {}) => ({
			id,
			externalId: id,
			title,
			url: url(id),
			description: `Text of ${id}`,
			firstSeenAt: ago(24),
			...values,
		});
		/** Watches a board read just now, or one that is due when `checkedAt` is null. */
		const watch = async (
			name: string,
			postings: ReturnType<typeof posted>[],
			{ confirmedAt = ago(24 * 30), checkedAt = new Date() as Date | null } = {},
		) => {
			const id = name.toLowerCase();
			await getDb().insert(tables.company).values({ id, userId: "alice", name, normalizedKey: id });
			await getDb()
				.insert(tables.jobBoard)
				.values({ id, ats: "ashby", host: "api.ashbyhq.com", slug: id, checkedAt, fetchedAt: checkedAt });
			await getDb()
				.insert(tables.companyBoard)
				.values({ userId: "alice", companyId: id, boardId: id, source: "link", confirmedAt });
			if (postings.length) await list(name, postings);
		};
		const list = (name: string, postings: ReturnType<typeof posted>[]) =>
			getDb()
				.insert(tables.jobBoardPosting)
				.values(postings.map((posting) => ({ ...posting, boardId: name.toLowerCase() })));
		const atUrl = async (id: string) => {
			const rows = await getDb()
				.select()
				.from(tables.careerOpportunity)
				.where(eq(tables.careerOpportunity.url, id.startsWith("https:") ? id : url(id)));
			expect(rows.length).toBeLessThan(2);
			return rows[0];
		};
		const pickedIn = (call: number) => ai.picking[call]?.sent.titles.map(({ title }) => title);
		/** Picks the titles that name one of these, in this order. */
		const picks =
			(...wanted: string[]) =>
			({ titles }: TitlesSent) =>
				picking(wanted.flatMap((want) => titles.filter(({ title }) => title === want).map(({ id }) => id)));
		const hit = (id: string, title: string) => ({ url: id, title, description: `About ${title}` });
		const onePage = (role: string, company: string, text: string) => ({
			text,
			closesAt: null,
			page: { role, company, location: "Lisbon" },
		});
		const finished = async (postings?: number) => {
			const run = await drive((await start(postings)).id);
			expect(run.status).toBe("completed");
			return run;
		};
		const statuses = async (ids: string[]) => Promise.all(ids.map(async (id) => (await atUrl(id))?.assessment?.status));

		it("reads what the AI picks from the watched boards and the web, and names the board it couldn't read", async () => {
			await prefer({
				targetRoles: ["Platform engineer"],
				locations: ["Lisbon"],
				priorities: "Calm teams",
				maxOfficeDays: 2,
				dealbreakers: { maxTravelPercent: 20 },
			});
			await watch("Harbor", [], { checkedAt: null });
			await watch("Quarry", [posted("old-quarry", "Kept by the board", { firstSeenAt: ago(24 * 20) })], {
				checkedAt: null,
			});
			boardFetch.mockImplementation(async ({ slug }: { slug: string }) => {
				if (slug === "quarry") throw new Error("unreachable");
				const job = { location: "Lisbon", remote: false, workplace: null, pay: [], postedAt: null };
				return {
					name: null,
					postings: [
						{
							...job,
							externalId: "1",
							title: "Keeper of the lights",
							url: url("lights"),
							description: "Text of lights",
						},
						{ ...job, externalId: "2", title: "Chef", url: url("chef"), description: "Text of chef" },
						{ ...job, externalId: "3", title: "Desk job", url: url("desk"), description: "", workplace: "onsite" },
					],
				};
			});
			web.searches = true;
			const general = "https://www.linkedin.com/jobs/view/1";
			const alone = "https://www.linkedin.com/jobs/view/2";
			web.search.mockImplementation(async (query: string) => {
				if (query === "Platform engineer")
					return [
						hit(general, "Platform Engineer - Marlow"),
						hit(alone, "Infra Engineer - Tern"),
						hit(url("list"), "Platform jobs in Lisbon"),
						hit(url("shut"), "Platform Lead - Shut"),
					];
				return query.includes("Marlow") ? [hit("https://marlow.example/careers/7", "Platform Engineer - Marlow")] : [];
			});
			web.read.mockImplementation(async (page: string) => {
				if (page === url("list")) return "not-one";
				if (page === url("shut")) return "closed";
				if (page === alone) return onePage("Infra Engineer", "Tern", "Text of tern");
				return onePage("Platform Engineer", "Marlow", page === general ? "A copy" : "Text of marlow");
			});
			ai.pick = ({ titles }) =>
				picking(["made-up-id", ...titles.filter(({ title }) => title !== "Chef").map(({ id }) => id)]);

			const run = await finished();
			expect(run.steps.slice(0, 4).map(({ display }) => [display.label, display.summary])).toEqual([
				["Check your preferences", "Looking for 1 target role."],
				["Look for new roles", "6 new titles, 1 dropped on pay or office days, 1 company couldn't be read."],
				["Pick which to read", "5 picked, 5 to read now."],
				["Check they're open", "3 open, 1 closed, 1 not a posting."],
			]);
			expect(outputs(run)).toMatchObject({
				find: { dropped: [{ company: "Harbor", count: 1 }], failed: ["Quarry"], web: { failed: 0, cutShort: false } },
				finish: { read: 5, closed: 1, scored: 3, good: 3 },
			});

			// What the AI picked from: titles, companies and places, and what the user looks for.
			expect(ai.picking).toHaveLength(1);
			expect(ai.picking[0]).toMatchObject({ model: "made-up-fast", action: "role-search" });
			expect(ai.picking[0]?.sent).toEqual({
				targetRoles: ["Platform engineer"],
				places: ["Lisbon"],
				priorities: "Calm teams",
				maxOfficeDays: 2,
				maxTravelPercent: 20,
				titles: expect.arrayContaining([
					{ id: expect.any(String), title: "Keeper of the lights", company: "Harbor", place: "Lisbon" },
					{ id: expect.any(String), title: "Platform Engineer", company: "Marlow", place: "" },
				]),
			});
			expect(JSON.stringify([ai.picking[0]?.prompt, web.search.mock.calls])).not.toMatch(/Kubernetes/i);

			const lights = await atUrl("lights");
			expect(lights).toMatchObject({
				source: "board",
				companyId: "harbor",
				role: "Keeper of the lights",
				assessment: { status: "scored", foundBySearch: true, score: 84 },
			});
			expect(roleAssessmentSchema.parse(lights?.assessment)).toEqual(lights?.assessment);
			// The employer's own page took the place of the copy, which stays known.
			expect(await atUrl("https://marlow.example/careers/7")).toMatchObject({
				role: "Platform Engineer",
				company: "Marlow",
				location: "Lisbon",
				description: "Text of marlow",
				assessment: { status: "scored", openChecked: true, foundBySearch: true },
			});
			expect(await atUrl(general)).toMatchObject({ dismissedAt: expect.any(Date), assessment: null });
			expect(await atUrl(alone)).toMatchObject({ assessment: { status: "scored", employerPage: false } });
			expect(await atUrl("list")).toMatchObject({ dismissedAt: expect.any(Date), discoverySource: null });
			expect(await atUrl("shut")).toMatchObject({ closedAt: expect.any(Date), dismissedAt: null });
			// Passed over, and dropped on its office days: neither is stored.
			expect([await atUrl("chef"), await atUrl("desk")]).toEqual([undefined, undefined]);

			const shown = await jobs.opportunities("alice");
			expect(shown.map((row) => row.role).sort()).toEqual([
				"Infra Engineer",
				"Keeper of the lights",
				"Platform Engineer",
			]);
			expect(shown.find((row) => row.company === "Tern")?.notStated).toContain("employerPage");
			const [notice] = await getDb().select().from(tables.careerNotification);
			expect(notice?.notice).toMatchObject({ source: "role-search", count: 3, failed: ["Quarry"] });

			// Nothing is new right after, so nothing is asked of the AI.
			const calls = () => ai.picking.length + ai.asked.length + ai.scoring.length;
			const before = calls();
			web.search.mockResolvedValue([]);
			expect(outputs(await finished())["shortlist"]).toEqual({ picked: 0, missed: 0, waiting: 0, roles: [] });
			expect(calls()).toBe(before);
		});

		it("completes from the watched boards without web search, and says it was skipped", async () => {
			await watch("Harbor", [posted("lights", "Keeper of the lights")]);
			const run = await finished();
			expect(run.steps[1]?.display.summary).toBe("1 new title. Web search was skipped.");
			expect(await statuses(["lights"])).toEqual(["scored"]);
			expect(web.search).not.toHaveBeenCalled();
			const calls = ai.picking.length + ai.asked.length + ai.scoring.length;
			expect(outputs(await finished())["find"]).toMatchObject({ titles: 0 });
			expect(ai.picking.length + ai.asked.length + ai.scoring.length).toBe(calls);
		});

		it("looks back a week at first, then from where the last completed search looked", async () => {
			await watch("Harbor", [
				posted("week", "Six days old", { firstSeenAt: ago(24 * 6) }),
				posted("older", "Eight days old", { firstSeenAt: ago(24 * 8) }),
				posted("gone", "Closed", { closedAt: new Date() }),
			]);
			// Watched since: every open posting is new to the account.
			await watch("Quarry", [posted("kept", "On the board for months", { firstSeenAt: ago(24 * 90) })], {
				confirmedAt: ago(1),
			});
			ai.pick = () => picking([]);
			await finished();
			expect(pickedIn(0)?.sort()).toEqual(["On the board for months", "Six days old"]);

			await list("Harbor", [posted("fresh", "Fresh", { firstSeenAt: new Date() })]);
			// A search that fails or is canceled leaves the mark, so its titles are looked at again.
			ai.pick = () => {
				throw refuses(401);
			};
			expect((await drive((await start()).id)).status).toBe("failed");
			const { id } = await start();
			ai.pick = async () => {
				await runs.cancelRun("alice", id);
				return picking([]);
			};
			expect((await drive(id)).status).toBe("canceled");
			ai.pick = () => picking([]);
			await finished();
			expect([1, 2, 3].map(pickedIn)).toEqual([["Fresh"], ["Fresh"], ["Fresh"]]);
			await finished();
			expect(ai.picking).toHaveLength(4);
		});

		it("reads the cap, and leaves the rest of the picks to the next searches, the oldest first", async () => {
			const ids = ["one", "two", "three", "four", "five"];
			await watch(
				"Harbor",
				ids.map((id) => posted(id, id)),
			);
			await role("keyword-find", { firstSeenAt: new Date() });
			ai.pick = picks("three", "one", "five", "two", "four");
			const first = await finished(2);
			expect(first.steps[2]?.display.summary).toBe("5 picked, 2 to read now, 3 waiting for the next search.");
			expect(await statuses(ids)).toEqual(["scored", "waiting", "scored", "waiting", "waiting"]);
			expect(await jobs.leftOutRoles("alice")).toEqual({ companies: [], pending: 3 });
			expect((await jobs.opportunities("alice")).map((row) => row.role).sort()).toEqual([
				"Platform engineer",
				"one",
				"three",
			]);

			// The ones that wait go before what a later search picks, and that before what the schedules brought.
			await list("Harbor", [posted("six", "six", { firstSeenAt: new Date() })]);
			ai.pick = picks("six");
			await finished(2);
			expect(await statuses([...ids, "six"])).toEqual(["scored", "scored", "scored", "waiting", "scored", "waiting"]);
			await finished(2);
			expect(await statuses([...ids, "six"])).toEqual(Array(6).fill("scored"));
			expect(scoredTexts()).toEqual(["three", "one", "five", "two", "four", "six"].map((id) => `Text of ${id}`));
			await finished(2);
			expect(scoredTexts().at(-1)).toBe("Text of keyword-find");
			expect((await jobs.leftOutRoles("alice")).pending).toBe(0);
		});

		it("keeps a role waiting through a failed search and an outage, until it is read or found closed", async () => {
			const ids = ["one", "two", "three", "four"];
			await watch(
				"Harbor",
				ids.map((id) => posted(id, id)),
			);
			ai.pick = picks(...ids);
			await finished(1);
			ai.reply = () => {
				throw refuses(401);
			};
			expect((await drive((await start(1)).id)).status).toBe("failed");
			expect(await statuses(ids)).toEqual(["scored", "waiting", "waiting", "waiting"]);

			// The board no longer lists the next one.
			ai.reply = () => saying();
			await getDb()
				.update(tables.jobBoardPosting)
				.set({ closedAt: new Date() })
				.where(eq(tables.jobBoardPosting.id, "two"));
			expect(outputs(await finished(2))["read"]).toMatchObject({ closed: 1, roles: [{ openChecked: true }] });
			expect((await atUrl("two"))?.closedAt).toEqual(expect.any(Date));
			expect(await statuses(["three", "four"])).toEqual(["scored", "waiting"]);
			expect((await jobs.leftOutRoles("alice")).pending).toBe(1);
		});

		it("doesn't add a role the account dismissed, tracked or was scored on again", async () => {
			await getDb()
				.insert(tables.application)
				.values({ id: "app", userId: "alice", company: "Tern", role: "Sent", sourceUrl: url("sent") });
			await role("dismissed", { dismissedAt: new Date(), role: "Other", company: "Other" });
			await role("tracked", { trackedApplicationId: "app", role: "Other", company: "Other" });
			await role("scored", { assessment: assessed("scored", { status: "scored", score: 40 }), role: "Other" });
			await role("elsewhere", { role: "Copied", company: "Harbor", dismissedAt: new Date() });
			const ids = ["dismissed", "tracked", "scored", "sent", "copied", "new"];
			await watch(
				"Harbor",
				ids.map((id) => posted(id, id === "copied" ? "Copied" : id)),
			);
			web.searches = true;
			web.search.mockResolvedValue(ids.map((id) => hit(url(id), id)));
			await finished();
			expect(ai.picking.map((_call, at) => pickedIn(at))).toEqual([["new"]]);
			expect((await roleOf("dismissed")).dismissedAt).not.toBeNull();
			expect((await roleOf("scored")).assessment?.score).toBe(40);
		});

		it("asks for each part once and leaves one row for each link when the step starts again", async () => {
			await prefer({}, { actionPostingChars: 500 });
			const ids = Array.from({ length: 9 }, (_, index) => `role-${index}`);
			await watch(
				"Harbor",
				ids.map((id) => posted(id, id)),
			);
			const { id } = await start();
			const stop = new AbortController();
			ai.pick = ({ titles }, signal) => {
				if (ai.picking.length !== 2) return picking(titles.map((title) => title.id));
				stop.abort();
				return never(signal);
			};
			while (!stop.signal.aborted) await worker.workNextRun(undefined, stop.signal);
			const saved = () => getDb().select().from(tables.careerOpportunity);
			expect((await saved()).every((row) => row.assessment?.status === "waiting")).toBe(true);
			const first = (await saved()).length;
			expect(first).toBe(ai.picking[0]?.sent.titles.length);

			const run = await drive(id);
			expect(run.status).toBe("completed");
			expect(outputs(run)["shortlist"]).toMatchObject({ picked: 9, missed: 0 });
			expect(await saved()).toHaveLength(9);
			// Only the part that was cut off went twice.
			const sent = ai.picking.flatMap((call) => call.sent.titles.map(({ title }) => title));
			expect(ai.picking[2]?.sent).toEqual(ai.picking[1]?.sent);
			expect(new Set(sent).size).toBe(9);
			expect(sent).toHaveLength(9 + (ai.picking[1]?.sent.titles.length ?? 0));
			// The best of every part are read before the second best of any.
			const firsts = [0, 2, 3].flatMap((call) => ai.picking[call]?.sent.titles[0]?.title ?? []);
			expect(ai.asked.slice(0, firsts.length).map((call) => call.text)).toEqual(firsts.map((id) => `Text of ${id}`));
		});

		it("pauses at the provider's limit, and after 24 hours leaves the titles to the next search", async () => {
			await watch("Harbor", [posted("lights", "Keeper of the lights")]);
			ai.pick = () => {
				throw refuses(402);
			};
			const { id } = await start();
			expect(await drive(id)).toMatchObject({ status: "paused", display: { pause: { provider: "Made-up alice" } } });
			expect((await runOf(id)).pauseReason).toMatchObject({ step: "shortlist" });
			await getDb()
				.update(tables.careerRun)
				.set({ createdAt: ago(25) })
				.where(eq(tables.careerRun.id, id));
			await runs.resumeRun("alice", id);
			const run = await drive(id);
			expect(run.status).toBe("completed");
			expect(run.steps[2]?.display.summary).toBe("0 picked, 1 not looked at.");

			ai.pick = ({ titles }) => picking(titles.map((title) => title.id));
			await finished();
			expect(await statuses(["lights"])).toEqual(["scored"]);
		});

		it("fails when the AI gives no usable answer for any title, and looks at them again on Retry", async () => {
			await watch("Harbor", [posted("lights", "Keeper of the lights")]);
			ai.pick = () => "I'd pick them all.";
			const { id } = await start();
			expect(await drive(id)).toMatchObject({ status: "failed", display: { failure: REPLIES_UNREADABLE } });
			ai.pick = ({ titles }) => picking(titles.map((title) => title.id));
			await runs.retryRun("alice", id);
			expect(outputs(await drive(id))["finish"]).toMatchObject({ scored: 1 });
		});

		it("keeps a find whose page can't be read out of both lists, for three searches at most", async () => {
			web.searches = true;
			web.search.mockResolvedValueOnce([hit(url("walled"), "Platform Engineer - Tern")]);
			web.read.mockRejectedValue(new WebAccessError("unreachable"));
			for (const tries of [1, 2, 3]) {
				const run = await finished();
				expect(outputs(run)).toMatchObject({ read: { unread: 1, roles: [] }, finish: { failed: 1, scored: 0 } });
				expect((await atUrl("walled"))?.assessment).toMatchObject({ status: "failed", tries, foundBySearch: true });
			}
			expect(outputs(await finished())["shortlist"]).toMatchObject({ roles: [] });
			expect(await jobs.opportunities("alice")).toEqual([]);
			expect(await jobs.leftOutRoles("alice")).toEqual({ companies: [], pending: 1 });
			expect(ai.asked).toEqual([]);
		});

		it("dismisses the copy of a role whose employer's page the account already has", async () => {
			const copy = "https://www.indeed.com/viewjob?jk=1";
			await role("own", { role: "Platform Engineer II", company: "Tern", dismissedAt: new Date() });
			web.searches = true;
			web.search.mockImplementation(async (query: string) =>
				query.includes("Tern")
					? [hit(url("own"), "Platform Engineer - Tern")]
					: [hit(copy, "Platform Engineer - Tern")],
			);
			web.read.mockResolvedValue(onePage("Platform Engineer", "Tern", "Text of tern"));
			expect(outputs(await finished())["read"]).toMatchObject({ known: 1, roles: [] });
			expect((await atUrl(copy))?.dismissedAt).toEqual(expect.any(Date));
			expect(ai.asked).toEqual([]);
		});

		it("leaves a role in New roles when a schedule brings it while its page is being read", async () => {
			const { saveFoundRoles } = await import("../boards/service");
			await watch("Harbor", [posted("walled", "Platform Engineer", { firstSeenAt: ago(24 * 30) })]);
			web.searches = true;
			web.search.mockResolvedValueOnce([hit(url("walled"), "Platform Engineer - Harbor Labs")]);
			web.read.mockImplementationOnce(async () => {
				const [posting] = await getDb().select().from(tables.jobBoardPosting);
				const [company] = await getDb().select().from(tables.company);
				if (!posting || !company) throw new Error("No posting");
				expect(await saveFoundRoles(getDb() as unknown as DbOrTx, "alice", [{ posting, company }])).toBe(1);
				throw new WebAccessError("unreachable");
			});
			await finished();
			expect(await jobs.opportunities("alice")).toHaveLength(1);
			expect((await atUrl("walled"))?.description).toBe("Text of walled");
			expect((await jobs.leftOutRoles("alice")).pending).toBe(0);
			// And the next search reads it with the text it has now.
			await finished();
			expect(await statuses(["walled"])).toEqual(["scored"]);
		});

		it("scores a role a schedule brings while an earlier page is being read, without opening its page", async () => {
			const { saveFoundRoles } = await import("../boards/service");
			await watch("Harbor", [posted("later", "Platform Engineer", { firstSeenAt: ago(24 * 30) })]);
			web.searches = true;
			web.search.mockResolvedValueOnce([
				hit(url("first"), "Infra Engineer - Tern"),
				hit(url("later"), "Platform Engineer - Harbor Labs"),
			]);
			web.read.mockImplementation(async (page: string) => {
				if (page === url("later")) return "not-one";
				const [posting] = await getDb().select().from(tables.jobBoardPosting);
				const [company] = await getDb().select().from(tables.company);
				if (!posting || !company) throw new Error("No posting");
				await saveFoundRoles(getDb() as unknown as DbOrTx, "alice", [{ posting, company }]);
				return onePage("Infra Engineer", "Tern", "Text of first");
			});
			await finished();
			expect(web.read.mock.calls.map(([page]) => page)).toEqual([url("first")]);
			expect(await statuses(["first", "later"])).toEqual(["scored", "scored"]);
			expect((await atUrl("later"))?.dismissedAt).toBeNull();
		});

		it("reads each role once and counts the same when the worker stops halfway through the pages", async () => {
			const copy = (id: string) => `https://www.linkedin.com/jobs/view/${id}`;
			await role("own", { role: "Other", company: "Other", dismissedAt: new Date() });
			web.searches = true;
			web.search.mockImplementation(async (query: string) => {
				if (query === "Platform engineer")
					return [
						hit(copy("1"), "First - Marlow"),
						hit(url("list"), "Jobs in Lisbon"),
						hit(copy("2"), "Second - Tern"),
						hit(url("slow"), "Third - Quarry"),
					];
				return [hit(query.includes("Marlow") ? "https://marlow.example/careers/1" : url("own"), query)];
			});
			const stop = new AbortController();
			web.read.mockImplementation(async (page: string, { signal }: { signal: AbortSignal }) => {
				if (page === url("list")) return "not-one";
				if (page === url("slow") && !stop.signal.aborted) {
					stop.abort();
					await never(signal);
				}
				if (page === copy("1") || page.startsWith("https://marlow")) return onePage("First", "Marlow", "Text of first");
				return page === url("slow") ? onePage("Third", "Quarry", "Text of slow") : onePage("Second", "Tern", "Text");
			});
			const { id } = await start();
			while (!stop.signal.aborted) await worker.workNextRun(undefined, stop.signal);
			const run = await drive(id);
			expect(run.status).toBe("completed");
			expect(outputs(run)).toMatchObject({
				read: { notOne: 1, known: 1, closed: 0, unread: 0, roles: [{ openChecked: true }, { openChecked: true }] },
				finish: { read: 4, scored: 2 },
			});
			expect(web.read.mock.calls.filter(([page]) => page === copy("1"))).toHaveLength(1);
			expect((await atUrl("https://marlow.example/careers/1"))?.assessment).not.toHaveProperty("employerPage");
		});

		it("ends with the roles that wait when one part can't be read and the rest is at the provider's limit", async () => {
			await prefer({}, { actionPostingChars: 500, modelRetries: 0 });
			await watch(
				"Harbor",
				Array.from({ length: 9 }, (_, index) => posted(`role-${index}`, `role-${index}`)),
			);
			await role("waits");
			ai.pick = ({ titles }) => {
				if (titles.some(({ id }) => id === "t1")) return "No JSON here.";
				throw refuses(402);
			};
			const { id } = await start();
			await getDb()
				.update(tables.careerRun)
				.set({ createdAt: ago(25) })
				.where(eq(tables.careerRun.id, id));
			const run = await drive(id);
			expect(run.status).toBe("completed");
			expect(outputs(run)).toMatchObject({ shortlist: { picked: 0, missed: 9 }, finish: { scored: 1 } });
		});

		it("asks for target roles first", async () => {
			await prefer({ targetRoles: [] });
			await role("one");
			expect(await drive((await start()).id)).toMatchObject({
				status: "failed",
				error: NO_TARGET_ROLES,
				display: { failure: "Add target roles in Preferences first." },
			});
		});

		it("says on Track who found the role", async () => {
			await watch("Harbor", [posted("lights", "Keeper of the lights")]);
			await finished();
			await role("keyword-find", { company: "Tern" });
			const { careerService } = await import("../career/service");
			const foundBy = async (id: string) => {
				const { applicationId } = await careerService.trackOpportunity("alice", id);
				const [row] = await getDb()
					.select({ foundBy: tables.application.foundBy })
					.from(tables.application)
					.where(eq(tables.application.id, applicationId));
				return row?.foundBy;
			};
			expect(await foundBy((await atUrl("lights"))?.id ?? "")).toBe(ASSISTANT_NAME);
			expect(await foundBy("keyword-find")).toBe(FOUND_BY_IN_APP_SEARCH);
		});
	});

	describe("a search a schedule started", () => {
		const later = () => new Date(Date.now() + hours(24));
		const input = (values: object = {}) => ({
			applicationId: null,
			kind: "role-search" as const,
			query: "",
			interviewId: null,
			lead: null,
			enabled: true,
			email: false,
			nextRunAt: new Date(Date.now() + 1_000),
			timezone: "UTC",
			intervalDays: 1,
			aiProviderId: "alice-ai",
			postingsPerRun: null,
			...values,
		});
		/** Runs the scheduler once, as the server does, with nothing else due. */
		const tick = async () => (await import("../career/jobs")).runCareerJobs();
		/** Saves the schedule, comes to its time and lets the scheduler start the search. */
		const scheduled = async () => {
			const { id } = await jobs.save("alice", input({ nextRunAt: later() }));
			await due(id);
			await tick();
			return { schedule: id, ...(await latest()) };
		};
		const due = (id: string) =>
			getDb()
				.update(tables.careerSchedule)
				.set({ nextRunAt: ago(0.01) })
				.where(eq(tables.careerSchedule.id, id));
		const latest = async () => {
			const run = await search.latestRoleSearch("alice");
			if (!run) throw new Error("No search started");
			const { jobId } = (await runOf(run.id)).input as { jobId?: string };
			return { run: run.id, job: jobId ?? "" };
		};
		const scheduleOf = async (id: string) => {
			const [row] = await getDb().select().from(tables.careerSchedule).where(eq(tables.careerSchedule.id, id));
			return row;
		};
		const notices = () => getDb().select().from(tables.careerNotification).orderBy(tables.careerNotification.key);
		const changeModel = () =>
			providers.update({ id: "alice-ai", userId: "alice", model: "another-model" }).then(() => undefined);
		const failed = (job: string, schedule: string) => ({
			key: `failed:${job}`,
			readAt: null,
			url: `/dashboard/career?schedule=${schedule}`,
			notice: { type: "schedule-failed", reason: "failed" },
		});
		const on = { enabled: true, aiProviderVersion: expect.stringMatching(/^[a-f0-9]{64}$/) };
		const off = { enabled: false, aiProviderVersion: null };

		it("leaves its notice under the job's id, where the schedule's email looks for it", async () => {
			await role("one");
			const { run, job, schedule } = await scheduled();
			expect((await drive(run)).status).toBe("completed");
			expect(job).not.toBe("");
			expect(await notices()).toMatchObject([{ key: job, notice: { source: "role-search", count: 1 } }]);
			expect(await scheduleOf(schedule)).toMatchObject(on);
		});

		it("turns its schedule off with a notice when the connection changes while it runs", async () => {
			await role("one", { firstSeenAt: ago(1) });
			await role("two", { firstSeenAt: ago(2) });
			ai.score = async () => {
				await getDb()
					.update(tables.aiProvider)
					.set({ capableModel: "another-model" })
					.where(eq(tables.aiProvider.id, "alice-ai"));
				return scoring();
			};
			const { run, job, schedule } = await scheduled();
			await getDb()
				.insert(tables.careerJob)
				.values({ id: "waiting", userId: "alice", scheduleId: schedule, dueAt: later() });
			expect(await drive(run)).toMatchObject({ status: "failed", error: CONNECTION_CHANGED });
			expect(scoredTexts()).toEqual(["Text of one"]);
			expect(await scheduleOf(schedule)).toMatchObject(off);
			expect(await notices()).toMatchObject([failed(job, schedule)]);
			const [waiting] = await getDb().select().from(tables.careerJob).where(eq(tables.careerJob.id, "waiting"));
			expect(waiting?.status).toBe("canceled");
		});

		it("keeps the schedule on when its new connection was approved before the search failed", async () => {
			await role("one", { firstSeenAt: ago(1) });
			await role("two", { firstSeenAt: ago(2) });
			ai.score = async () => {
				await getDb()
					.update(tables.aiProvider)
					.set({ capableModel: "another-model" })
					.where(eq(tables.aiProvider.id, "alice-ai"));
				const [row] = await getDb().select().from(tables.careerSchedule);
				await jobs.save("alice", { ...input({ nextRunAt: later() }), id: row?.id });
				return scoring();
			};
			const { run, job, schedule } = await scheduled();
			expect(await drive(run)).toMatchObject({ status: "failed", error: CONNECTION_CHANGED });
			expect(await scheduleOf(schedule)).toMatchObject(on);
			expect(await notices()).toMatchObject([failed(job, schedule)]);
		});

		it("keeps the schedule on when it fails for another reason, and says so again after a failed Retry", async () => {
			await role("one");
			ai.reply = () => "no terms";
			const { run, job, schedule } = await scheduled();
			expect((await drive(run)).status).toBe("failed");
			expect(await scheduleOf(schedule)).toMatchObject(on);
			expect(await notices()).toMatchObject([failed(job, schedule)]);

			await getDb().update(tables.careerNotification).set({ readAt: new Date() });
			await runs.retryRun("alice", run);
			expect((await drive(run)).status).toBe("failed");
			expect(await notices()).toMatchObject([failed(job, schedule)]);
		});

		it("fails with the reason when the AI budget is used up, and stays on for its next time", async () => {
			await role("one");
			ai.reply = () => {
				throw outOfBudget(new Date(Date.now() + hours(200)));
			};
			const { run, job, schedule } = await scheduled();
			const ended = await drive(run);
			expect(ended.status).toBe("failed");
			expect(ended.display.failure).toBe(
				"You've used this month's AI budget on this server. It starts again on January 1.",
			);
			expect(await scheduleOf(schedule)).toMatchObject(on);
			expect(await notices()).toMatchObject([failed(job, schedule)]);
		});

		it("says nothing once its schedule was deleted, and a search started by hand never does", async () => {
			await role("one");
			ai.reply = () => "no terms";
			const { run, schedule } = await scheduled();
			await jobs.delete("alice", schedule);
			expect((await drive(run)).status).toBe("failed");
			expect((await drive((await start()).id)).status).toBe("failed");
			expect(await notices()).toEqual([]);
		});

		it.each([
			["another model", changeModel],
			["the connection switched off", () => providers.update({ id: "alice-ai", userId: "alice", enabled: false })],
			["no connection", () => providers.delete({ id: "alice-ai", userId: "alice" })],
		])("starts nothing at its next run with %s, turns off and says so", async (_name, change) => {
			await role("one");
			const { id } = await jobs.save("alice", input({ nextRunAt: later() }));
			await change();
			// Until then it stays on, so that the run says why it stopped.
			expect(await scheduleOf(id)).toMatchObject({ enabled: true });
			await due(id);
			await tick();
			expect(await search.latestRoleSearch("alice")).toBeNull();
			expect(await scheduleOf(id)).toMatchObject(off);
			const [job] = await getDb().select().from(tables.careerJob);
			expect(await notices()).toMatchObject([failed(job?.id ?? "", id)]);
			await due(id);
			await tick();
			expect(await getDb().select().from(tables.careerJob)).toHaveLength(1);
		});
	});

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
