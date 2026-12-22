import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { truncateCascade } from "../../test-database";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
const env = vi.hoisted(() => ({
	AUTH_SECRET: "synthetic-test-auth-secret",
	ENCRYPTION_SECRET: "integration-test-encryption-secret-32-chars",
	WEB_ACCESS_PROVIDER: "" as "" | "firecrawl" | "tavily" | "exa",
	WEB_ACCESS_API_KEY: "",
	WEB_ACCESS_API_URL: "",
	WEB_SEARCH_SEARXNG_URL: "",
	WEB_SEARCH_BUILTIN: false,
	AI_PROVIDER: "",
	AI_MODEL: "",
	AI_API_KEY: "",
	AI_BASE_URL: "",
}));
vi.mock("@reactive-resume/env/server", () => ({ env }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));

vi.mock("../ai/service", () => ({ testConnection: vi.fn(async () => ({ ok: true as const })) }));

// Opt in with a disposable PostgreSQL database. Each run owns and removes a separate schema.
describe.skipIf(!process.env.INTEGRATIONS_TEST_DATABASE_URL)("integration credentials and server precedence", () => {
	let web: typeof import("./credentials").webAccessService;
	let ai: typeof import("../ai-providers/service").aiProvidersService;
	let pool: Pool;
	let admin: Pool;
	const schemaName = `integrations_test_${randomUUID().replaceAll("-", "")}`;
	beforeAll(async () => {
		admin = new Pool({ connectionString: process.env.INTEGRATIONS_TEST_DATABASE_URL });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({
			connectionString: process.env.INTEGRATIONS_TEST_DATABASE_URL,
			options: `-c search_path=${schemaName}`,
		});
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		for (const name of (await readdir(migrations)).filter((name) => /^\d+_/.test(name)).sort()) {
			await pool.query(
				(await readFile(new URL(`${name}/migration.sql`, migrations), "utf8")).replaceAll('"public".', ""),
			);
		}
		web = (await import("./credentials")).webAccessService;
		ai = (await import("../ai-providers/service")).aiProvidersService;
	}, 30_000);
	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});
	beforeEach(async () => {
		Object.assign(env, {
			ENCRYPTION_SECRET: "integration-test-encryption-secret-32-chars",
			WEB_ACCESS_PROVIDER: "",
			WEB_ACCESS_API_KEY: "",
			WEB_ACCESS_API_URL: "",
			WEB_SEARCH_SEARXNG_URL: "",
			WEB_SEARCH_BUILTIN: false,
			AI_PROVIDER: "",
			AI_MODEL: "",
			AI_API_KEY: "",
			AI_BASE_URL: "",
		});
		await truncateCascade(pool, ["user", "released_username"]);
		await pool.query(
			"INSERT INTO \"user\" (id,name,email,username,display_username) VALUES ('alice','alice','alice@example.test','alice','alice'),('bob','bob','bob@example.test','bob','bob')",
		);
	});

	it("encrypts personal keys, isolates accounts, and replaces or removes one selected connection", async () => {
		expect(await web.resolve("alice")).toBeNull();
		await web.save("bob", "firecrawl", "fc-bob-secret");
		for (const provider of ["firecrawl", "tavily", "exa"] as const) {
			await web.save("alice", provider, `${provider}-personal`);
			expect(await web.resolve("alice")).toMatchObject({ provider, apiKey: `${provider}-personal` });
			expect(await web.resolve("bob")).toEqual({
				provider: "firecrawl",
				apiUrl: "https://api.firecrawl.dev",
				apiKey: "fc-bob-secret",
			});
			const saved = (await pool.query("SELECT user_id, encrypted_api_key FROM web_access_credentials")).rows;
			expect(saved).toHaveLength(2);
			expect(JSON.stringify(saved)).not.toContain(`${provider}-personal`);
			expect(JSON.stringify(saved)).not.toContain("fc-bob-secret");
		}
		await web.delete("alice");
		expect(await web.resolve("alice")).toBeNull();
		expect(await web.resolve("bob")).toMatchObject({ provider: "firecrawl", apiKey: "fc-bob-secret" });
		expect(await web.status("alice")).toMatchObject({
			configured: false,
			provider: null,
			search: false,
			read: true,
			builtInReader: true,
		});
		env.WEB_SEARCH_SEARXNG_URL = "http://searxng:8080";
		expect(await web.status("alice")).toMatchObject({ configured: false, provider: null, search: true });
		env.WEB_SEARCH_SEARXNG_URL = "";
		env.WEB_SEARCH_BUILTIN = true;
		expect(await web.status("alice")).toMatchObject({ provider: null, search: true, builtInSearch: true });
		expect(await web.usesBuiltInSearch("alice")).toBe(true);
		expect(await web.status("bob")).toMatchObject({ provider: "firecrawl", builtInSearch: false });
		expect(await web.usesBuiltInSearch("bob")).toBe(false);
		env.WEB_SEARCH_BUILTIN = false;
		env.ENCRYPTION_SECRET = "";
		expect(await web.status("alice")).toMatchObject({ managed: false, configured: false, canSave: false });
		await expect(web.save("alice", "firecrawl", "secret")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		await expect(web.delete("alice")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
	});

	it("uses server credentials without encryption and restores personal connections when disabled", async () => {
		await web.save("alice", "exa", "personal-exa");
		Object.assign(env, { WEB_ACCESS_PROVIDER: "tavily", WEB_ACCESS_API_KEY: "server-tavily" });
		expect(await web.resolve("alice")).toEqual({ provider: "tavily", apiKey: "server-tavily" });
		expect(await web.status("alice")).toMatchObject({ managed: true, provider: "tavily", canSave: false });
		await expect(web.save("alice", "exa", "override")).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(web.delete("alice")).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(JSON.stringify(await web.status("alice"))).not.toContain("server-tavily");
		Object.assign(env, {
			WEB_ACCESS_PROVIDER: "firecrawl",
			WEB_ACCESS_API_KEY: "",
			WEB_ACCESS_API_URL: "http://firecrawl:3002",
			ENCRYPTION_SECRET: "",
		});
		expect(await web.resolve("bob")).toEqual({ provider: "firecrawl", apiKey: "", apiUrl: "http://firecrawl:3002" });
		Object.assign(env, {
			WEB_ACCESS_PROVIDER: "",
			WEB_ACCESS_API_URL: "",
			ENCRYPTION_SECRET: "integration-test-encryption-secret-32-chars",
		});
		expect(await web.resolve("alice")).toEqual({ provider: "exa", apiKey: "personal-exa" });
	});

	it("routes AI through server credentials without personal connections, keeps thread references valid, and restores them when disabled", async () => {
		const personal = await ai.create({
			userId: "alice",
			label: "Personal",
			provider: "openai",
			model: "personal-model",
			apiKey: "personal-key",
		});
		await pool.query("UPDATE ai_providers SET enabled=true, test_status='success' WHERE id=$1", [personal.id]);
		Object.assign(env, {
			AI_PROVIDER: "openai",
			AI_MODEL: "server-model",
			AI_API_KEY: "server-secret",
			AI_BASE_URL: "https://ai.example.com/v1",
			AI_PERSONAL_PROVIDERS: false,
			ENCRYPTION_SECRET: "",
		});
		const global = await ai.getRunnableById({ userId: "alice", id: personal.id });
		expect(global).toMatchObject({
			managed: true,
			provider: "openai",
			model: "server-model",
			apiKey: "server-secret",
			baseURL: "https://ai.example.com/v1",
		});
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.id).toBe(global.id);
		const listed = await ai.list({ userId: "alice" });
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ managed: true, enabled: true });
		expect(JSON.stringify(listed)).not.toContain("server-secret");
		expect(JSON.stringify((await pool.query("SELECT * FROM ai_providers")).rows)).not.toContain("server-secret");
		await pool.query(
			"INSERT INTO agent_threads (id,user_id,ai_provider_id,title) VALUES ('thread','alice',$1,'Server AI')",
			[global.id],
		);
		for (const action of [
			() => ai.create({ userId: "alice", label: "Override", provider: "openai", model: "other", apiKey: "other" }),
			() => ai.update({ userId: "alice", id: personal.id, apiKey: "override" }),
			() => ai.test({ userId: "alice", id: personal.id }),
			() => ai.delete({ userId: "alice", id: personal.id }),
		])
			await expect(action()).rejects.toMatchObject({ code: "FORBIDDEN" });
		Object.assign(env, {
			AI_PROVIDER: "",
			AI_MODEL: "",
			AI_API_KEY: "",
			AI_BASE_URL: "",
			ENCRYPTION_SECRET: "integration-test-encryption-secret-32-chars",
		});
		expect(await ai.list({ userId: "alice" })).toMatchObject([{ id: personal.id, managed: false }]);
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.apiKey).toBe("personal-key");
		await expect(ai.getRunnableById({ userId: "alice", id: global.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("keeps the first working default stable across concurrent tests, edits and explicit Off", async () => {
		const first = await ai.create({
			userId: "alice",
			label: "First",
			provider: "openai",
			model: "model",
			apiKey: "first-key",
		});
		const second = await ai.create({
			userId: "alice",
			label: "Second",
			provider: "openai",
			model: "model",
			apiKey: "second-key",
		});
		await Promise.all([ai.test({ userId: "alice", id: first.id }), ai.test({ userId: "alice", id: second.id })]);
		const defaults = (await ai.list({ userId: "alice" })).filter((p) => p.isDefault);
		expect(defaults).toHaveLength(1);
		const chosen = defaults[0];
		if (!chosen) throw new Error("No default was saved");
		const other = chosen.id === first.id ? second : first;
		await ai.markUsed({ userId: "alice", id: other.id });
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.id).toBe(chosen.id);
		await ai.update({ userId: "alice", id: chosen.id, enabled: false });
		expect(await ai.test({ userId: "alice", id: chosen.id })).toMatchObject({
			enabled: false,
			testStatus: "success",
			isDefault: true,
		});
		await pool.query(
			"INSERT INTO career_schedule (id,user_id,kind,next_run_at,ai_provider_id,enabled) VALUES ('schedule','alice','discovery',now(),$1,true)",
			[chosen.id],
		);
		await ai.update({ userId: "alice", id: chosen.id, apiKey: "replacement-key" });
		expect(
			(await pool.query("SELECT enabled FROM career_schedule WHERE ai_provider_id=$1", [chosen.id])).rows[0]?.enabled,
		).toBe(false);
		expect(await ai.test({ userId: "alice", id: chosen.id })).toMatchObject({ enabled: false, testStatus: "success" });
		await ai.update({ userId: "alice", id: chosen.id, enabled: true });
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.id).toBe(chosen.id);
	});

	it("retains web test failures, clears them on replacement, and rejects stale test writes", async () => {
		await web.save("alice", "tavily", "old-key");
		const connection = await web.resolve("alice", true);
		const failed = { search: { success: false, error: "auth" }, read: { success: false, error: "auth" } };
		await web.recordTest("alice", connection, failed);
		expect(await web.status("alice")).toMatchObject({ configured: true, search: false, testResult: failed });
		expect(await web.resolve("alice")).toBeNull();
		expect(await web.resolve("alice", true)).toMatchObject({ apiKey: "old-key" });
		await web.save("alice", "exa", "new-key");
		await web.recordTest("alice", connection, failed);
		expect(await web.status("alice")).toMatchObject({ provider: "exa", search: true, testResult: null });
	});

	it("saves a SearXNG address with an optional token, and keeps the token only for that address", async () => {
		const token = async () => (await web.resolve("alice", true))?.apiKey;
		await web.save("alice", "searxng", "made-up-token", "https://search.example.com/search?q=x#top");
		expect(await web.resolve("alice")).toEqual({
			provider: "searxng",
			apiKey: "made-up-token",
			apiUrl: "https://search.example.com",
		});
		const status = await web.status("alice");
		expect(status).toMatchObject({ provider: "searxng", apiUrl: "https://search.example.com", search: true });
		expect(JSON.stringify(status)).not.toContain("made-up-token");
		const [row] = (await pool.query("SELECT * FROM web_access_credentials")).rows;
		expect(JSON.stringify(row)).not.toContain("made-up-token");

		await web.save("alice", "searxng", undefined, "https://search.example.com/");
		expect(await token()).toBe("made-up-token");
		await web.save("alice", "searxng", "", "https://search.example.com");
		expect(await token()).toBe("");
		await web.save("alice", "searxng", "made-up-token", "https://search.example.com");
		await web.save("alice", "searxng", undefined, "https://other.example.com");
		expect(await token()).toBe("");
		await web.save("alice", "tavily", "tavily-key");
		expect(await web.resolve("alice")).toEqual({ provider: "tavily", apiKey: "tavily-key" });
		expect(await web.status("alice")).toMatchObject({ provider: "tavily", apiUrl: null });
	});

	it.each(["https://192.168.1.10", "http://example.com", "https://localhost", "https://a:b@example.com", ""])(
		"refuses the SearXNG address %j, whatever the AI address flag says, and keeps what was saved",
		async (address) => {
			Object.assign(env, { FLAG_ALLOW_UNSAFE_AI_BASE_URL: true });
			await web.save("alice", "tavily", "tavily-key");
			await expect(web.save("alice", "searxng", undefined, address)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message:
					"Enter a public https address. A SearXNG on your own network can only be set by the server administrator.",
			});
			expect(await web.status("alice")).toMatchObject({ provider: "tavily" });
		},
	);

	it("records a SearXNG test only on the address it ran against, and stops a refused one", async () => {
		const refused = { search: { success: false, error: "auth" }, read: { success: false, error: "unavailable" } };
		await web.save("alice", "searxng", undefined, "https://old.example.com");
		const old = await web.resolve("alice");
		await web.save("alice", "searxng", undefined, "https://new.example.com");
		await web.recordTest("alice", old, refused);
		expect(await web.status("alice")).toMatchObject({ testResult: null });

		const current = await web.resolve("alice");
		const works = { search: { success: true }, read: { success: false, error: "unavailable" } };
		await web.recordTest("alice", current, works);
		expect(await web.status("alice")).toMatchObject({ search: true, testResult: works });
		expect(await web.resolve("alice")).toEqual(current);

		// The server's own SearXNG answers instead, so its result isn't this address's.
		env.WEB_SEARCH_SEARXNG_URL = "http://searxng:8080";
		await web.recordTest("alice", current, refused);
		env.WEB_SEARCH_SEARXNG_URL = "";
		expect(await web.status("alice")).toMatchObject({ testResult: works });

		env.WEB_SEARCH_BUILTIN = true;
		await web.recordTest("alice", current, refused);
		expect(await web.status("alice")).toMatchObject({ search: false, builtInSearch: false, testResult: refused });
		expect(await web.resolve("alice")).toBeNull();
		expect(await web.canSearch("alice", false)).toBe(false);
		expect(await web.resolve("alice", true)).toEqual(current);

		// An old failure isn't shown while the server's SearXNG does the searching.
		env.WEB_SEARCH_SEARXNG_URL = "http://searxng:8080";
		expect(await web.status("alice")).toMatchObject({ search: true, testResult: null, lastTestedAt: null });
	});

	it("repairs a SearXNG whose token can't be read any more when the same address is saved again", async () => {
		await web.save("alice", "searxng", undefined, "https://search.example.com");
		env.ENCRYPTION_SECRET = "another-integration-test-secret-32-chars";
		await expect(web.resolve("alice")).rejects.toMatchObject({ code: "AI_CREDENTIAL_DECRYPTION_FAILED" });
		await web.save("alice", "searxng", undefined, "https://search.example.com");
		expect(await web.resolve("alice")).toMatchObject({ apiKey: "", apiUrl: "https://search.example.com" });
	});

	it("asks for consent again after the SearXNG address changes", async () => {
		const { withWebDestination } = await import("../ai/destination");
		await web.save("alice", "searxng", undefined, "https://search.example.com");
		const approved = await web.status("alice");
		// The same row but for the address, so nothing else can change the revision.
		await pool.query("UPDATE web_access_credentials SET api_url = 'https://other.example.com'");
		await expect(withWebDestination(approved.revision, () => web.resolve("alice"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("binds web consent to the same credential snapshot used for reading", async () => {
		const { withWebDestination } = await import("../ai/destination");
		await web.save("alice", "tavily", "first-key");
		const approved = await web.status("alice");
		await web.save("alice", "tavily", "replacement-key");
		await expect(withWebDestination(approved.revision, () => web.resolve("alice"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("keeps paid writing reviews with their input version, isolates owners, and discards a late older result", async () => {
		const { beginWritingReview, saveWritingReview, readWritingReview } = await import("../ai/writing-review");
		await pool.query(
			`INSERT INTO resume (id,user_id,name,slug,data) VALUES ('resume-alice','alice','Resume','resume','{}'),('resume-bob','bob','Resume','resume','{}')`,
		);
		const input = {
			resumeId: "resume-alice",
			userId: "alice",
			inputText: "Original wording",
			passages: [{ id: "p1", where: "Summary", text: "Original wording" }],
			review: { summary: "Latest review", suggestions: [], strengths: [], jdAlignment: null },
			requestedAt: new Date("2026-10-31T10:00:02Z"),
			reviewedAt: new Date("2026-10-31T10:00:03Z"),
		};
		const older = await beginWritingReview("alice", "resume-alice");
		const newer = await beginWritingReview("alice", "resume-alice");
		await saveWritingReview({ ...input, requestGeneration: newer.generation });
		await saveWritingReview({
			requestGeneration: older.generation,
			...input,
			inputText: "Old wording",
			review: { ...input.review, summary: "Old review" },
			requestedAt: input.requestedAt,
		});
		expect(await readWritingReview("alice", "resume-alice")).toMatchObject({
			inputText: "Original wording",
			review: { summary: "Latest review" },
			aiUsage: null,
		});
		const pendingReview = await beginWritingReview("alice", "resume-alice");
		expect(await readWritingReview("alice", "resume-alice")).toMatchObject({ review: { summary: "Latest review" } });
		await saveWritingReview({ ...input, requestGeneration: pendingReview.generation });
		expect((await readWritingReview("alice", "resume-alice"))?.reviewedAt.getTime()).toBeGreaterThan(
			input.reviewedAt.getTime(),
		);
		await expect(readWritingReview("bob", "resume-alice")).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			saveWritingReview({ ...input, requestGeneration: newer.generation, resumeId: "resume-bob" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await pool.query(`UPDATE resume SET trashed_at=now() WHERE id='resume-alice'`);
		await expect(saveWritingReview({ ...input, requestGeneration: newer.generation })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await pool.query(`DELETE FROM "user" WHERE id='alice'`);
		expect((await pool.query("SELECT * FROM resume_writing_review")).rows).toHaveLength(0);
	});

	it("rejects a changed AI destination at the actual service boundary", async () => {
		const { aiDestination } = await import("@reactive-resume/ai/types");
		const { withAiDestination } = await import("../ai/destination");
		const first = await ai.create({
			userId: "alice",
			label: "First",
			provider: "openai",
			model: "model",
			apiKey: "key-one",
		});
		await ai.test({ userId: "alice", id: first.id });
		const approved = await ai.getRunnableById({ userId: "alice", id: first.id });
		await ai.update({ userId: "alice", id: first.id, apiKey: "key-two" });
		await ai.test({ userId: "alice", id: first.id });
		await expect(
			withAiDestination(aiDestination(approved), () => ai.getRunnableById({ userId: "alice", id: first.id })),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("uses the default provider while it's usable, and keeps one default per account", async () => {
		const add = (label: string) =>
			ai.create({ userId: "alice", label, provider: "openai", model: "model", apiKey: `${label}-key` });
		const first = await add("first");
		const second = await add("second");
		await pool.query("UPDATE ai_providers SET test_status = 'success', enabled = true");
		await pool.query("UPDATE ai_providers SET last_used_at = now() WHERE id = $1", [first.id]);
		// Legacy configurations without a default use stable creation order.
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.id).toBe(first.id);
		await ai.setDefault({ userId: "alice", id: second.id });
		await ai.markUsed({ userId: "alice", id: first.id });
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.id).toBe(second.id);
		await ai.setDefault({ userId: "alice", id: first.id });
		expect((await ai.list({ userId: "alice" })).map(({ label, isDefault }) => [label, isDefault])).toEqual([
			["first", true],
			["second", false],
		]);
		// A switched-off default stays chosen but isn't used, and can't be made the default again until it's back on.
		await pool.query("UPDATE ai_providers SET enabled = false WHERE id = $1", [first.id]);
		expect((await ai.getDefaultRunnable({ userId: "alice" }))?.id).toBe(second.id);
		await ai.setDefault({ userId: "alice", id: second.id });
		await expect(ai.setDefault({ userId: "alice", id: first.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(ai.setDefault({ userId: "bob", id: second.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
		const survivor = await add("third");
		await ai.test({ userId: "alice", id: survivor.id });
		await ai.delete({ userId: "alice", id: second.id });
		expect((await ai.list({ userId: "alice" })).find((provider) => provider.isDefault)?.id).toBe(survivor.id);
	});
});
