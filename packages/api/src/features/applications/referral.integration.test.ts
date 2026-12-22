import type { ReferralContact } from "@reactive-resume/schema/applications/next-step";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("Who to ask for a referral", () => {
	let admin: Pool;
	let pool: Pool;
	let applications: (typeof import("./service"))["applicationService"];
	let directory: (typeof import("../directory/service"))["directoryService"];
	const schemaName = `referral_test_${randomUUID().replaceAll("-", "")}`;
	const userId = "referral-owner";
	const db = () => {
		if (!fixture.db) throw new Error("No database.");
		return fixture.db;
	};
	type Contact = typeof tables.contact.$inferInsert;
	const contact = (id: string, values: Partial<Contact> = {}) => ({
		id,
		userId,
		companyId: "harbor",
		name: id,
		normalizedKey: id.toLowerCase(),
		...values,
	});
	const linkTo = (contactId: string, name: string) => ({ contactId, name, role: "", type: "", email: "", phone: "" });
	const saved = (values: Partial<typeof tables.application.$inferInsert> = {}) =>
		db()
			.insert(tables.application)
			.values({ id: "job", userId, companyId: "harbor", company: "Harbor", role: "SRE", status: "saved", ...values });
	/** The same answer from the list, the row loaded with it and the application on its own. */
	const picked = async (id = "job"): Promise<ReferralContact | null | undefined> => {
		const list = await applications.listSummary({ userId, limit: 50, includeInitialDetails: 10 });
		const item = list.items.find((item) => item.id === id);
		const detail = await applications.getById({ id, userId });
		expect(item?.referralContact).toEqual(detail.referralContact);
		expect(item).toHaveProperty("initialDetail.referralContact", detail.referralContact);
		return detail.referralContact;
	};

	beforeAll(async () => {
		if (!databaseUrl || new URL(databaseUrl).pathname !== "/rr_test")
			throw new Error("Referral tests require the isolated rr_test database.");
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
			const sql = await readFile(new URL(`${directory}/migration.sql`, migrations), "utf8");
			await pool.query(sql.replaceAll('"public".', ""));
		}
		await db()
			.insert(tables.user)
			.values(
				[userId, "stranger"].map((id) => ({
					id,
					name: id,
					email: `${id}@example.test`,
					username: id,
					displayUsername: id,
				})),
			);
		applications = (await import("./service")).applicationService;
		directory = (await import("../directory/service")).directoryService;
	}, 60_000);

	beforeEach(async () => {
		await db().delete(tables.application);
		await db().delete(tables.contact);
		await db().delete(tables.company);
		await db()
			.insert(tables.company)
			.values([
				{ id: "harbor", userId, name: "Harbor", normalizedKey: "harbor" },
				{ id: "lumen", userId, name: "Lumen", normalizedKey: "lumen" },
				{ id: "strangers", userId: "stranger", name: "Harbor", normalizedKey: "harbor" },
			]);
	});

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	it("is the one linked, then contacted last, then the newest connection, then the first by name", async () => {
		await db()
			.insert(tables.contact)
			.values([
				contact("linked", { name: "Zoe Zeller", lastName: "Zeller" }),
				contact("contacted", {
					name: "Yan Young",
					lastName: "Young",
					lastContactedAt: new Date("2026-05-01T12:00:00Z"),
				}),
				contact("earlier", { name: "Xi Xu", lastName: "Xu", lastContactedAt: new Date("2026-04-01T12:00:00Z") }),
				contact("newest", { name: "Wes Wood", lastName: "Wood", connectedOn: "2025-02-01", position: "Engineer" }),
				contact("older", { name: "Vic Vale", lastName: "Vale", connectedOn: "2020-02-01" }),
				contact("first", { name: "Zed Abbott", lastName: "Abbott" }),
				contact("second", { name: "Abe Baker", lastName: "Baker" }),
				contact("elsewhere", { companyId: "lumen", lastContactedAt: new Date("2026-06-01T12:00:00Z") }),
				contact("theirs", {
					userId: "stranger",
					companyId: "strangers",
					lastContactedAt: new Date("2026-06-01T12:00:00Z"),
				}),
			]);
		await saved({ contacts: [linkTo("linked", "Zoe Zeller")] });

		const order = ["linked", "contacted", "earlier", "newest", "older", "first", "second"];
		// The picker lists the same people, with the same one first.
		expect((await directory.contacts({ userId, applicationId: "job" })).map(({ id }) => id)).toEqual(order);
		const named: (string | undefined)[] = [];
		for (const id of order) {
			named.push((await picked())?.id);
			await directory.deleteContact({ userId, id });
		}
		expect(named).toEqual(order);
		expect(await picked()).toBeNull();
	});

	it("carries what the step shows about them", async () => {
		await db()
			.insert(tables.contact)
			.values(contact("nadia", { name: "Nadia Amsel", position: "Manager", connectedOn: "2019-03-14" }));
		await saved();
		expect(await picked()).toEqual({
			id: "nadia",
			name: "Nadia Amsel",
			position: "Manager",
			connectedOn: "2019-03-14",
		});
	});

	it("is nobody after Saved, and nobody someone linked from another company can stand in for", async () => {
		await db()
			.insert(tables.contact)
			.values([contact("nadia"), contact("friend", { companyId: "lumen" })]);
		await saved({ contacts: [linkTo("friend", "friend")] });
		expect((await picked())?.id).toBe("nadia");
		// They can still be written to about the job, after the people who work there.
		expect((await directory.contacts({ userId, applicationId: "job" })).map(({ id }) => id)).toEqual([
			"nadia",
			"friend",
		]);
		await applications.update({ id: "job", userId, status: "applied" });
		expect(await picked()).toBeNull();
	});

	it("is nobody once a message about that job was sent, also after its Library record is deleted", async () => {
		const { careerService } = await import("../career/service");
		await db()
			.insert(tables.contact)
			.values([contact("nadia", { connectedOn: "2019-03-14" }), contact("tomas")]);
		await saved();
		await saved({ id: "other", role: "Platform lead" });
		await db()
			.insert(tables.careerArtifact)
			.values({
				id: "draft",
				userId,
				applicationId: "job",
				inputVersion: "1",
				evidence: { factIds: [], storyIds: [] },
				title: "Reach out",
				data: {
					kind: "outreach",
					contactId: "tomas",
					name: "tomas",
					intent: "team",
					linkedin: "Hi",
					email: null,
					sent: null,
				},
			});
		expect((await picked())?.id).toBe("nadia");
		await careerService.markOutreachSent(userId, "draft", { channel: "linkedin", text: "Hi" });
		expect(await picked()).toBeNull();
		expect((await picked("other"))?.id).toBe("tomas");
		await db().delete(tables.careerArtifact);
		expect(await picked()).toBeNull();
	});

	it("lists nobody for another account's application", async () => {
		await db().insert(tables.contact).values(contact("nadia"));
		await db()
			.insert(tables.application)
			.values({ id: "theirs", userId: "stranger", companyId: "strangers", company: "Harbor", role: "SRE" });
		expect(await directory.contacts({ userId, applicationId: "theirs" })).toEqual([]);
	});
});
