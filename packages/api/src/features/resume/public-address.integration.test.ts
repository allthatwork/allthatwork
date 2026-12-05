import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { isRandomSlug } from "@reactive-resume/utils/string";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

// Real PostgreSQL, opt-in only, in a schema of its own built from the shipped migrations.
describe.skipIf(!databaseUrl)("public addresses and old usernames", () => {
	let service: typeof import("./service").resumeService;
	let loadPublicWebPage: typeof import("./web-page").loadPublicWebPage;
	let admin: Pool;
	let pool: Pool;
	const schemaName = `address_test_${randomUUID().replaceAll("-", "")}`;
	const getDb = () => {
		if (!fixture.db) throw new Error("Test database is not initialized.");
		return fixture.db;
	};

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schemaName}` });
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
		service = (await import("./service")).resumeService;
		loadPublicWebPage = (await import("./web-page")).loadPublicWebPage;
	}, 30_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	beforeEach(async () => {
		await pool.query('TRUNCATE "user", "released_username" CASCADE');
		await getDb()
			.insert(tables.user)
			.values(
				["alice", "bob"].map((id) => ({
					id,
					name: id,
					email: `${id}@example.test`,
					username: id,
					displayUsername: id,
				})),
			);
	});

	const create = (name: string, slug?: string) =>
		service.create({ userId: "alice", name, tags: [], locale: "en-US", ...(slug ? { slug } : {}) });
	const row = async (id: string) => {
		const [found] = await getDb().select().from(tables.resume).where(eq(tables.resume.id, id));
		if (!found) throw new Error("Expected the resume.");
		return found;
	};
	const visit = (username: string, slug: string) =>
		service.getBySlug({ username, slug, requestHeaders: new Headers(), requirePublic: true });

	it("gives new resumes a random address, unless one is given", async () => {
		const plain = await row(await create("Alexandru Stefan Iordanescu"));
		expect(isRandomSlug(plain.slug)).toBe(true);
		expect(plain.slugChosen).toBe(false);
		const chosen = await row(await create("Portfolio", "my-portfolio"));
		expect(chosen).toMatchObject({ slug: "my-portfolio", slugChosen: true });
	});

	it("swaps a name-made address for a random one on going public, leaving nothing that finds it", async () => {
		const id = await create("Old resume");
		// A resume from before random addresses, renamed once, with its older address still redirecting.
		await getDb().update(tables.resume).set({ slug: "alexandru-stefan-iordanescu-80" }).where(eq(tables.resume.id, id));
		await getDb()
			.insert(tables.resumeSlugRedirect)
			.values({
				userId: "alice",
				resumeId: id,
				slug: "alexandru-stefan-iordanescu-79",
				expiresAt: new Date(Date.now() + 86_400_000),
			});

		const updated = await service.update({ id, userId: "alice", isPublic: true });
		expect(isRandomSlug(updated.slug)).toBe(true);
		await expect(visit("alice", updated.slug)).resolves.toMatchObject({ id, username: "alice" });
		for (const old of ["alexandru-stefan-iordanescu-80", "alexandru-stefan-iordanescu-79"])
			await expect(visit("alice", old)).rejects.toMatchObject({ code: "NOT_FOUND" });

		// Off and on again keeps it; a fresh one on request replaces it outright.
		await service.update({ id, userId: "alice", isPublic: false });
		expect((await service.update({ id, userId: "alice", isPublic: true })).slug).toBe(updated.slug);
		const fresh = await service.update({ id, userId: "alice", randomSlug: true });
		expect(fresh.slug).not.toBe(updated.slug);
		await expect(visit("alice", updated.slug)).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("keeps an address the owner chose when the resume goes public", async () => {
		const id = await create("Portfolio");
		await service.update({ id, userId: "alice", slug: "my-portfolio" });
		expect((await service.update({ id, userId: "alice", isPublic: true })).slug).toBe("my-portfolio");
	});

	it("pauses an archived resume's random address and gives the same one back on unarchive", async () => {
		const id = await create("Archived resume");
		const { slug } = await service.update({ id, userId: "alice", isPublic: true });
		expect(isRandomSlug(slug)).toBe(true);
		const page = () =>
			loadPublicWebPage({ match: { username: "alice", slug }, requestHeaders: new Headers(), trustedClient: "test" });
		expect(await page()).toMatchObject({ status: "ok", slug });

		const { documentsService } = await import("../documents/service");
		expect(await documentsService.archive({ userId: "alice", type: "resume", id })).toEqual({ archived: true });
		await expect(visit("alice", slug)).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await page()).toEqual({ status: "unavailable" });

		await documentsService.unarchive({ userId: "alice", type: "resume", id });
		await expect(visit("alice", slug)).resolves.toMatchObject({ id, username: "alice" });
		expect(await page()).toMatchObject({ status: "ok", slug });
		expect(await row(id)).toMatchObject({ slug, isPublic: true, archivedAt: null });
	});

	it("finds a resume by the owner's old username for 30 days, and nobody else can take that name meanwhile", async () => {
		const id = await create("Resume");
		const { slug } = await service.update({ id, userId: "alice", isPublic: true });
		// Upstream's trigger records the old name in released_username on every rename.
		await getDb().update(tables.user).set({ username: "alexandru" }).where(eq(tables.user.id, "alice"));

		await expect(visit("alice", slug)).resolves.toMatchObject({ id, username: "alexandru" });
		await expect(visit("alexandru", slug)).resolves.toMatchObject({ id, username: "alexandru" });
		const [released] = await getDb().select().from(tables.releasedUsername);
		expect(released).toMatchObject({ username: "alice", userId: "alice" });

		// Another account can't claim the name while it's reserved.
		await expect(
			getDb().update(tables.user).set({ username: "alice" }).where(eq(tables.user.id, "bob")),
		).rejects.toThrow();

		// Changing back is the owner's right, and their old name is theirs again.
		await getDb().update(tables.user).set({ username: "alice" }).where(eq(tables.user.id, "alice"));
		await expect(visit("alice", slug)).resolves.toMatchObject({ id, username: "alice" });

		// After 30 days the old name finds nothing.
		await getDb()
			.update(tables.releasedUsername)
			.set({ releasedAt: new Date(Date.now() - 31 * 86_400_000) })
			.where(eq(tables.releasedUsername.username, "alexandru"));
		await expect(visit("alexandru", slug)).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
