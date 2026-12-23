import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { contactSchema, interviewDetailsSchema } from "@reactive-resume/schema/applications/data";
import { companyFieldsSchema, contactFieldsSchema } from "@reactive-resume/schema/directory";
import { accountImportDto } from "../../dto/account-import";
import { directoryDto } from "../../dto/directory";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("Directory migration and account boundaries", () => {
	let admin: Pool;
	let pool: Pool;
	let service: (typeof import("./service"))["directoryService"];
	let applications: (typeof import("../applications/service"))["applicationService"];
	const schemaName = `directory_test_${randomUUID().replaceAll("-", "")}`;
	const userId = "directory-owner";
	const otherId = "directory-other";
	const historyId = "directory-history";
	const getDb = () => {
		if (!fixture.db) throw new Error("Test database unavailable");
		return fixture.db;
	};

	beforeAll(async () => {
		if (!databaseUrl || new URL(databaseUrl).pathname !== "/rr_test")
			throw new Error("Directory tests require the isolated rr_test database.");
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
			if (directory.endsWith("_directory")) {
				await pool.query(
					`insert into "user" (id, name, email, username, display_username) values
						($1, 'Owner', 'directory-owner@example.test', 'directory-owner', 'Owner'),
						($2, 'Other', 'directory-other@example.test', 'directory-other', 'Other')`,
					[userId, otherId],
				);
				const contacts = [
					{ name: "Alice Example", role: "Engineer", type: "Referral", email: "alice@example.test", phone: "123" },
				];
				const duplicate = [
					{ name: " alice   example ", role: "Engineer", type: "Recruiter", email: "alice@work.test", phone: "456" },
				];
				const activity = [
					{
						id: "interview",
						type: "interview",
						at: "2026-10-20T18:00:00Z",
						...interviewDetailsSchema.parse({
							kind: "technical",
							participants: [{ name: "Alice Example", role: "Interviewer", profileUrl: "https://example.test/alice" }],
						}),
					},
				];
				for (const [id, owner, company, people, events] of [
					["legacy-1", userId, "Northstar Labs", contacts, activity],
					["legacy-2", userId, " \tnorthstar   labs \n", duplicate, []],
					["foreign", otherId, "Northstar Labs", contacts, []],
				] as const)
					await pool.query(
						"INSERT INTO application (id, user_id, company, role, contacts, activity) VALUES ($1,$2,$3,$4,$5,$6)",
						[id, owner, company, "Engineer", JSON.stringify(people), JSON.stringify(events)],
					);
			}
			// Past positions from before their dates became text.
			if (directory.endsWith("_contact_position_dates"))
				await pool.query(`
					insert into "user" (id, name, email, username, display_username)
						values ('${historyId}', 'History', 'directory-history@example.test', 'directory-history', 'History');
					insert into contact (id, user_id, name, normalized_key) values ('dated', '${historyId}', 'Uma Hale', 'uma hale');
					insert into contact_employment (id, user_id, contact_id, company_name, started_on, ended_on) values
						('dates', '${historyId}', 'dated', 'Fernhill', '2021-03-09', '2024-12-31'),
						('none', '${historyId}', 'dated', 'Quarry', null, null)`);
			await pool.query(sql.replaceAll('"public".', ""));
		}
		service = (await import("./service")).directoryService;
		applications = (await import("../applications/service")).applicationService;
	}, 60_000);
	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	it("migrates companies and merges people within an account and company, keeping all details and context roles", async () => {
		const companies = await service.companies({ userId });
		const people = await service.contacts({ userId });
		expect(companies).toHaveLength(1);
		expect(people).toHaveLength(1);
		const person = people[0];
		expect(person).toMatchObject({
			name: "Alice Example",
			firstName: "Alice Example",
			lastName: "",
			position: "Engineer",
			emails: expect.arrayContaining(["alice@example.test", "alice@work.test"]),
			phones: expect.arrayContaining(["123", "456"]),
			profileLinks: ["https://example.test/alice"],
		});
		const first = await applications.getById({ userId, id: "legacy-1" });
		const second = await applications.getById({ userId, id: "legacy-2" });
		expect(first.companyId).toBe(companies[0]?.id);
		expect(second.companyId).toBe(first.companyId);
		expect(first.contacts[0]).toMatchObject({ contactId: person?.id, type: "Referral" });
		expect(second.contacts[0]).toMatchObject({ contactId: person?.id, type: "Recruiter" });
		const detail = await service.contact({ userId, id: person?.id ?? "" });
		expect(detail.applications).toHaveLength(2);
		expect(detail.interviews[0]).toMatchObject({ contextRole: "Interviewer", entryId: "interview" });
		expect((await service.contacts({ userId: otherId }))[0]?.id).not.toBe(person?.id);
		await expect(service.contact({ userId: otherId, id: person?.id ?? "" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("uses central contacts across employers, preserves context, and records job changes without guessed dates", async () => {
		const agency = await service.createCompany({
			userId,
			name: "Atlas Recruiting",
			website: null,
			notes: "",
			sources: [],
		});
		const person = await service.createContact({
			userId,
			...contactFieldsSchema.parse({ name: "Jamie Example", companyId: agency.id, position: "Recruiter" }),
		});
		const id = await applications.create({
			userId,
			company: "Northstar Labs",
			role: "Lead",
			contacts: [contactSchema.parse({ contactId: person.id, name: "Stale name", type: "Recruiter" })],
		});
		const app = await applications.getById({ userId, id });
		expect(app.contacts[0]).toMatchObject({ contactId: person.id, name: person.name, type: "Recruiter" });
		await service.updateContact({
			userId,
			id: person.id,
			companyId: null,
			lookingForWork: true,
			name: "Jamie Newname",
		});
		const detail = await service.contact({ userId, id: person.id });
		expect(detail.employment[0]).toMatchObject({
			companyId: agency.id,
			companyName: agency.name,
			position: "Recruiter",
			startedOn: null,
			endedOn: null,
		});
		expect((await applications.getById({ userId, id })).contacts[0]?.name).toBe("Jamie Newname");
		expect(detail.applications).toHaveLength(1);
		await expect(
			service.createContact({
				userId: otherId,
				...contactFieldsSchema.parse({ name: "Bad link", companyId: agency.id }),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			applications.create({
				userId: otherId,
				company: "Other",
				role: "Lead",
				contacts: [contactSchema.parse({ name: "Foreign", contactId: person.id })],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(applications.getById({ userId: otherId, id })).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("creates central records from new application and interview entries, and erases links and private history on deletion", async () => {
		const id = await applications.create({
			userId,
			company: "Lumen",
			role: "Lead",
			contacts: [contactSchema.parse({ name: "Casey Example", type: "Referral", email: "casey@example.test" })],
		});
		await applications.addInterview({
			userId,
			id,
			at: "2026-10-25T18:00:00Z",
			...interviewDetailsSchema.parse({
				kind: "technical",
				participants: [{ name: "casey example", role: "Panelist" }],
			}),
		});
		const person = (await service.contacts({ userId, query: "Casey" }))[0];
		if (!person) throw new Error("Missing migrated contact");
		await service.addNote({ userId, id: person.id, text: "Met at a conference" });
		await service.updateContact({
			userId,
			id: person.id,
			position: "Director",
			lastContactedAt: new Date("2026-10-23T18:00:00Z"),
		});
		const detail = await service.contact({ userId, id: person.id });
		expect(detail.notes).toHaveLength(1);
		expect(detail.interviews).toHaveLength(1);
		expect(detail.interviews[0]?.contextRole).toBe("Panelist");
		await service.deleteContact({ userId, id: person.id });
		const app = await applications.getById({ userId, id });
		expect(app.contacts).toEqual([]);
		expect(app.activity.find((entry) => entry.type === "interview")).toMatchObject({ participants: [] });
		expect(await getDb().select().from(tables.contactNote).where(eq(tables.contactNote.contactId, person.id))).toEqual(
			[],
		);
		await applications.update({ userId, id, notes: "Still no contacts" });
		expect(await service.contacts({ userId, query: "Casey" })).toEqual([]);
	});

	it("exports and imports company, contact, history, note, and application links with new owned IDs", async () => {
		const { accountImportService } = await import("../account-import/service");
		const first = (await service.contacts({ userId }))[0];
		if (!first) throw new Error("Missing contact");
		await service.addNote({ userId, id: first.id, text: "Discussed the platform team" });
		await service.updateContact({ userId, id: first.id, position: "Engineering lead" });
		const source = await service.exportData(userId);
		const result = await accountImportService.run(
			otherId,
			accountImportDto.run.input.parse({ area: "directory", mode: "append", ...source }),
		);
		const oldContact = source.contacts.find((contact) => contact.id === first.id);
		if (!oldContact) throw new Error("Missing exported contact");
		const mapped = result.ids.contact?.[oldContact.id];
		expect(mapped).toBeTruthy();
		expect(mapped).not.toBe(oldContact.id);
		const restored = await service.contact({ userId: otherId, id: mapped ?? "" });
		expect(restored.contact.name).toBe(oldContact.name);
		expect(restored.notes[0]?.text).toBe("Discussed the platform team");
		expect(restored.employment).toHaveLength(1);
		const apps = await getDb().select().from(tables.application).where(eq(tables.application.userId, userId));
		const imported = await accountImportService.run(
			otherId,
			accountImportDto.run.input.parse({ area: "applications", ids: result.ids, applications: apps }),
		);
		const legacy = await applications.getById({ userId: otherId, id: imported.ids.application?.["legacy-1"] ?? "" });
		expect(legacy.contacts[0]?.contactId).toBe(
			result.ids.contact?.[apps.find((row) => row.id === "legacy-1")?.contacts[0]?.contactId ?? ""],
		);
		expect(
			(await service.company({ userId: otherId, id: legacy.companyId ?? "" })).applications.some(
				(row) => row.id === legacy.id,
			),
		).toBe(true);
		const forged = await accountImportService.run(
			otherId,
			accountImportDto.run.input.parse({
				area: "applications",
				stages: [],
				ids: { contact: { forged: oldContact.id } },
				applications: [
					{
						id: "forged-app",
						company: "Test",
						role: "Lead",
						contacts: [contactSchema.parse({ name: "Someone else", contactId: "forged" })],
					},
				],
			}),
		);
		const safe = await applications.getById({ userId: otherId, id: forged.ids.application?.["forged-app"] ?? "" });
		expect(safe.contacts[0]?.contactId).not.toBe(oldContact.id);
	});
	it("imports reviewed connections, preserves manual fields, and refreshes application snapshots on reimport", async () => {
		const { importLinkedInContacts } = await import("./linkedin");
		const { linkedInConnectionSchema } = await import("@reactive-resume/schema/directory-import");
		const connection = linkedInConnectionSchema.parse({
			name: "Morgan Imported",
			profileUrl: "https://linkedin.com/in/morgan-imported",
			email: "morgan@example.test",
			company: "Orion Inc.",
			position: "Engineer",
			connectedOn: "2026-08-13",
		});
		const input = {
			importEmails: false,
			companies: [{ sourceName: "Orion Inc.", companyId: null, name: "Orion" }],
			rows: [{ connection, action: "create" as const }],
		};
		expect(await importLinkedInContacts(userId, input)).toMatchObject({ created: 1, companiesCreated: 1 });
		expect(await importLinkedInContacts(userId, input)).toMatchObject({ created: 0, skipped: 1 });
		const first = (await service.contacts({ userId, query: "Morgan Imported" }))[0];
		if (!first) throw new Error("Missing imported contact");
		expect(first.emails).toEqual([]);
		expect((await service.company({ userId, id: first.companyId ?? "" })).company.sources).toContainEqual({
			kind: "linkedin",
			id: "Orion Inc.",
		});
		await service.updateContact({
			userId,
			id: first.id,
			notes: "Keep my note",
			tags: ["conference"],
			phones: ["555-0101"],
			lookingForWork: true,
			lastContactedAt: new Date("2026-10-23T18:00:00Z"),
		});
		const appId = await applications.create({
			userId,
			company: "Different Company",
			role: "Lead",
			contacts: [contactSchema.parse({ contactId: first.id, name: first.name, type: "Referral" })],
		});
		const latest = (await service.contact({ userId, id: first.id })).contact;
		const updated = { ...connection, name: "Morgan Newname", company: "Vega LLC", position: "Director" };
		const change = {
			importEmails: true,
			companies: [{ sourceName: "Vega LLC", companyId: null, name: "Vega" }],
			rows: [
				{ connection: updated, action: "update" as const, contactId: first.id, expectedUpdatedAt: latest.updatedAt },
			],
		};
		expect(await importLinkedInContacts(userId, change)).toMatchObject({ updated: 1 });
		const detail = await service.contact({ userId, id: first.id });
		expect(detail.contact).toMatchObject({
			name: "Morgan Newname",
			emails: ["morgan@example.test"],
			notes: "Keep my note",
			phones: ["555-0101"],
			tags: ["conference"],
			lookingForWork: true,
			connectedOn: "2026-08-13",
			lastContactedAt: latest.lastContactedAt,
		});
		expect(detail.employment[0]).toMatchObject({
			companyName: "Orion",
			position: "Engineer",
			startedOn: null,
			endedOn: null,
		});
		expect((await applications.getById({ userId, id: appId })).contacts[0]).toMatchObject({
			name: "Morgan Newname",
			role: "Director",
			type: "Referral",
			email: "morgan@example.test",
		});
		await expect(importLinkedInContacts(userId, change)).rejects.toMatchObject({ code: "CONFLICT" });
		const blank = { ...updated, company: "", position: "", connectedOn: null, email: "" };
		expect(
			await importLinkedInContacts(userId, {
				importEmails: false,
				companies: [],
				rows: [
					{ connection: blank, action: "update", contactId: first.id, expectedUpdatedAt: detail.contact.updatedAt },
				],
			}),
		).toMatchObject({ unchanged: 1 });
		expect((await service.contact({ userId, id: first.id })).employment).toHaveLength(1);
	});
	it("requires explicit duplicate decisions, checks ownership, and rolls back a conflicting batch", async () => {
		const { importLinkedInContacts } = await import("./linkedin");
		const { linkedInConnectionSchema } = await import("@reactive-resume/schema/directory-import");
		const manual = await service.createContact({
			userId,
			...contactFieldsSchema.parse({ name: "Sam Duplicate", emails: ["manual@example.test"] }),
		});
		const connection = linkedInConnectionSchema.parse({
			name: manual.name,
			profileUrl: "https://linkedin.com/in/sam-duplicate",
			email: "new@example.test",
		});
		const create = { connection, action: "create" as const };
		await expect(
			importLinkedInContacts(userId, { importEmails: false, companies: [], rows: [create] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			importLinkedInContacts(userId, {
				importEmails: false,
				companies: [],
				rows: [
					{
						...create,
						connection: { ...connection, name: "Should Roll Back", profileUrl: "https://www.linkedin.com/in/rollback" },
					},
					create,
				],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await service.contacts({ userId, query: "Should Roll Back" })).toEqual([]);
		await expect(
			importLinkedInContacts(otherId, {
				importEmails: false,
				companies: [],
				rows: [
					{
						connection,
						action: "update",
						contactId: manual.id,
						expectedUpdatedAt: manual.updatedAt,
						duplicateDecision: "merge",
					},
				],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const foreignCompany = (await service.companies({ userId: otherId }))[0];
		if (!foreignCompany) throw new Error("Missing other company");
		await expect(
			importLinkedInContacts(userId, {
				importEmails: false,
				companies: [{ sourceName: "Foreign", companyId: foreignCompany.id, name: foreignCompany.name }],
				rows: [{ ...create, connection: { ...connection, company: "Foreign" } }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			await importLinkedInContacts(userId, {
				importEmails: false,
				companies: [],
				rows: [
					{
						connection,
						action: "update",
						contactId: manual.id,
						expectedUpdatedAt: manual.updatedAt,
						duplicateDecision: "merge",
					},
				],
			}),
		).toMatchObject({ updated: 1 });
		expect((await service.contact({ userId, id: manual.id })).contact.emails).toEqual(["manual@example.test"]);
		const separate = { ...connection, profileUrl: "https://www.linkedin.com/in/sam-another" };
		expect(
			await importLinkedInContacts(userId, {
				importEmails: false,
				companies: [],
				rows: [{ connection: separate, action: "create", duplicateDecision: "separate" }],
			}),
		).toMatchObject({ created: 1 });
	});
	it("creates same-name people with their own LinkedIn profiles, within a batch and across batches", async () => {
		const { importLinkedInContacts } = await import("./linkedin");
		const { linkedInConnectionSchema } = await import("@reactive-resume/schema/directory-import");
		const twin = (slug: string) => ({
			connection: linkedInConnectionSchema.parse({
				name: "Jordan Twin",
				profileUrl: `https://www.linkedin.com/in/${slug}`,
			}),
			action: "create" as const,
		});
		expect(
			await importLinkedInContacts(userId, {
				importEmails: false,
				companies: [],
				rows: [twin("jordan-a"), twin("jordan-b")],
			}),
		).toMatchObject({ created: 2 });
		expect(
			await importLinkedInContacts(userId, { importEmails: false, companies: [], rows: [twin("jordan-c")] }),
		).toMatchObject({ created: 1 });
		expect(await service.contacts({ userId, query: "Jordan Twin" })).toHaveLength(3);
	});

	it("saves first and last name, rebuilds the full name, and takes a lone name as the first name", async () => {
		const created = await service.createContact({
			userId,
			...contactFieldsSchema.parse({ firstName: " Jan ", lastName: "de Vries" }),
		});
		expect(created).toMatchObject({
			firstName: "Jan",
			lastName: "de Vries",
			name: "Jan de Vries",
			normalizedKey: "jan de vries",
		});
		const renamed = await service.updateContact({ userId, id: created.id, lastName: "Kowalski" });
		expect(renamed).toMatchObject({ firstName: "Jan", lastName: "Kowalski", name: "Jan Kowalski" });
		expect(await service.updateContact({ userId, id: created.id, position: "Architect" })).toMatchObject({
			name: "Jan Kowalski",
			lastName: "Kowalski",
		});
		expect(await service.updateContact({ userId, id: created.id, name: "Jan Nowak" })).toMatchObject({
			firstName: "Jan Nowak",
			lastName: "",
			name: "Jan Nowak",
		});
		expect(await service.createContact({ userId, ...contactFieldsSchema.parse({ name: "Teodora" }) })).toMatchObject({
			firstName: "Teodora",
			lastName: "",
			name: "Teodora",
		});
		await expect(
			service.createContact({ userId, ...contactFieldsSchema.parse({ firstName: " ", lastName: "" }) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(service.updateContact({ userId, id: created.id, firstName: "", lastName: "" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			service.updateContact({ userId, id: created.id, firstName: "A".repeat(150), lastName: "B".repeat(150) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("keeps what an update leaves out and clears what it sends empty", async () => {
		const company = await service.createCompany({
			userId,
			...companyFieldsSchema.parse({
				name: "Tidewater Systems",
				website: "https://tidewater.example.test",
				notes: "Met the founders",
			}),
		});
		const contact = await service.createContact({
			userId,
			...contactFieldsSchema.parse({
				firstName: "Priya",
				lastName: "Anand",
				companyId: company.id,
				position: "Engineer",
				emails: ["priya@example.test"],
				notes: "Prefers email",
				tags: ["platform"],
				lookingForWork: true,
				lastContactedAt: "2026-10-23T18:00:00Z",
			}),
		});
		// Through the API's own input, which is where the defaults came in.
		const updateContact = (fields: object) =>
			service.updateContact({ userId, ...directoryDto.updateContact.input.parse({ id: contact.id, ...fields }) });
		const updateCompany = (fields: object) =>
			service.updateCompany({ userId, ...directoryDto.updateCompany.input.parse({ id: company.id, ...fields }) });
		const updated = { updatedAt: expect.any(Date) };

		expect(await updateContact({ position: "Staff engineer" })).toEqual({
			...contact,
			...updated,
			position: "Staff engineer",
		});
		expect(await updateContact({})).toEqual({ ...contact, ...updated, position: "Staff engineer" });
		expect(await updateContact({ emails: [], notes: "", companyId: null, lookingForWork: false })).toEqual({
			...contact,
			...updated,
			position: "Staff engineer",
			emails: [],
			notes: "",
			companyId: null,
			lookingForWork: false,
		});
		expect((await service.contact({ userId, id: contact.id })).employment).toHaveLength(2);

		expect(await updateCompany({ name: "Tidewater" })).toEqual({
			...company,
			...updated,
			name: "Tidewater",
			normalizedKey: "tidewater",
		});
		expect(await updateCompany({})).toMatchObject({ name: "Tidewater", notes: "Met the founders" });
		expect(await updateCompany({ website: null })).toMatchObject({ website: null, notes: "Met the founders" });
	});

	it("makes a new person from an application's name parts", async () => {
		const id = await applications.create({
			userId,
			company: "Halcyon Health",
			role: "SRE",
			contacts: [contactSchema.parse({ name: "Brianna Chu", firstName: "Brianna", lastName: "Chu" })],
		});
		const link = (await applications.getById({ userId, id })).contacts[0];
		expect(link).not.toHaveProperty("firstName");
		const person = await service.contact({ userId, id: link?.contactId ?? "" });
		expect(person.contact).toMatchObject({ firstName: "Brianna", lastName: "Chu", name: "Brianna Chu" });
	});

	it("fills first and last name on a LinkedIn re-import matched by profile", async () => {
		const { importLinkedInContacts } = await import("./linkedin");
		const { linkedInConnectionSchema } = await import("@reactive-resume/schema/directory-import");
		const profileUrl = "https://linkedin.com/in/priya-menon-test";
		const legacy = linkedInConnectionSchema.parse({ name: "Priya Menon, PMP", profileUrl });
		await importLinkedInContacts(userId, {
			importEmails: false,
			companies: [],
			rows: [{ connection: legacy, action: "create" }],
		});
		const before = (await service.contacts({ userId, query: "Priya Menon" }))[0];
		expect(before).toMatchObject({ firstName: "Priya Menon, PMP", lastName: "" });
		const connection = linkedInConnectionSchema.parse({
			name: "Priya Menon, PMP",
			firstName: "Priya",
			lastName: "Menon, PMP",
			profileUrl,
		});
		expect(
			await importLinkedInContacts(userId, {
				importEmails: false,
				companies: [],
				rows: [{ connection, action: "update", contactId: before?.id ?? "", expectedUpdatedAt: before?.updatedAt }],
			}),
		).toMatchObject({ updated: 1, created: 0 });
		const after = await service.contacts({ userId, query: "Priya Menon" });
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({
			id: before?.id,
			firstName: "Priya",
			lastName: "Menon, PMP",
			name: "Priya Menon, PMP",
		});
	});

	it("lists companies with contact and application counts and their Jobs state", async () => {
		const db = getDb();
		const watched = await service.createCompany({
			userId,
			...companyFieldsSchema.parse({ name: "Bluepeak Robotics" }),
		});
		const found = await service.createCompany({ userId, ...companyFieldsSchema.parse({ name: "Kestrel Data" }) });
		await service.createContact({
			userId,
			...contactFieldsSchema.parse({ firstName: "Andrés", lastName: "Molina", companyId: found.id }),
		});
		await service.createContact({
			userId,
			...contactFieldsSchema.parse({ firstName: "Farah", lastName: "Nasser", companyId: found.id }),
		});
		await db.insert(tables.application).values({
			userId,
			company: "Kestrel Data",
			companyId: found.id,
			role: "Engineer",
			sourceUrl: "https://job-boards.greenhouse.io/kestrel/jobs/123",
		});
		const [lever, ashby] = await db
			.insert(tables.jobBoard)
			.values([
				{ ats: "lever", host: "api.lever.co", slug: "bluepeak", jobCount: 22 },
				{ ats: "ashby", host: "api.ashbyhq.com", slug: "bluepeak-eng", jobCount: null },
			])
			.returning();
		await db.insert(tables.companyBoard).values([
			{ userId, companyId: watched.id, boardId: lever?.id ?? "", source: "link", confirmedAt: new Date("2026-10-01") },
			{ userId, companyId: watched.id, boardId: ashby?.id ?? "", source: "guess", confirmedAt: new Date("2026-10-02") },
		]);
		const rows = await service.companies({ userId });
		expect(rows.find((row) => row.id === watched.id)).toMatchObject({
			contactCount: 0,
			applicationCount: 0,
			jobs: {
				watching: [
					{ ats: "lever", slug: "bluepeak", jobCount: 22 },
					{ ats: "ashby", slug: "bluepeak-eng", jobCount: null },
				],
				found: null,
			},
		});
		expect(rows.find((row) => row.id === found.id)).toMatchObject({
			contactCount: 2,
			applicationCount: 1,
			jobs: { watching: [], found: { ats: "greenhouse", slug: "kestrel" } },
		});
		expect((await service.companies({ userId: otherId })).every((row) => row.jobs.watching.length === 0)).toBe(true);
	});

	it("leaves trashed applications out of counts, company and person pages, and found boards", async () => {
		const add = async (role: string, sourceUrl?: string) => {
			const id = await applications.create({
				userId,
				company: "Tessera Labs",
				role,
				...(sourceUrl ? { sourceUrl } : {}),
				contacts: [contactSchema.parse({ name: "Ines Varga", type: "Recruiter" })],
			});
			await applications.addInterview({
				userId,
				id,
				at: "2026-11-01T10:00:00Z",
				...interviewDetailsSchema.parse({ kind: "screening", participants: [{ name: "Ines Varga" }] }),
			});
			return id;
		};
		await add("Live role");
		const trashed = await add("Trashed role", "https://job-boards.greenhouse.io/tessera/jobs/9");
		await applications.delete({ userId, id: trashed });

		const company = (await service.companies({ userId })).find((row) => row.name === "Tessera Labs");
		if (!company) throw new Error("Missing company");
		expect(company).toMatchObject({ applicationCount: 1, jobs: { found: null } });
		expect((await service.company({ userId, id: company.id })).applications.map((row) => row.role)).toEqual([
			"Live role",
		]);
		const person = (await service.contacts({ userId, query: "Ines" }))[0];
		if (!person) throw new Error("Missing contact");
		const page = await service.contact({ userId, id: person.id });
		expect(page.applications.map((row) => row.role)).toEqual(["Live role"]);
		expect(page.interviews.map((row) => row.role)).toEqual(["Live role"]);
	});

	it("round-trips first and last name through an export, and reads an older export's name as the first name", async () => {
		const { accountImportService } = await import("../account-import/service");
		const source = await service.exportData(userId);
		const exported = source.contacts.find((row) => row.lastName === "Molina");
		expect(exported).toMatchObject({ firstName: "Andrés", lastName: "Molina" });
		const { firstName: _first, lastName: _last, ...older } = exported ?? { firstName: "", lastName: "" };
		const result = await accountImportService.run(
			otherId,
			accountImportDto.run.input.parse({
				area: "directory",
				boards: [],
				mode: "append",
				companies: [],
				contacts: [exported, { ...older, id: "older-export", name: "Old Style Name" }],
				employment: [],
				notes: [],
			}),
		);
		const restored = await service.contact({ userId: otherId, id: result.ids.contact?.[exported?.id ?? ""] ?? "" });
		expect(restored.contact).toMatchObject({ firstName: "Andrés", lastName: "Molina", name: "Andrés Molina" });
		const old = await service.contact({ userId: otherId, id: result.ids.contact?.["older-export"] ?? "" });
		expect(old.contact).toMatchObject({ firstName: "Old Style Name", lastName: "", name: "Old Style Name" });
	});

	const addContact = (owner: string, name: string) =>
		service.createContact({ userId: owner, ...contactFieldsSchema.parse({ name }) });
	const add = (owner: string, id: string, fields: object) =>
		service.addEmployment({ userId: owner, ...directoryDto.addEmployment.input.parse({ id, ...fields }) });
	const history = async (owner: string, id: string) => (await service.contact({ userId: owner, id })).employment;

	it("turns the dates past positions had into a year and month, and leaves empty ones empty", async () => {
		expect(await history(historyId, "dated")).toMatchObject([
			{ id: "none", startedOn: null, endedOn: null },
			{ id: "dates", startedOn: "2021-03", endedOn: "2024-12" },
		]);
	});

	it("adds past positions with any of their dates, undated first, then the newest end", async () => {
		const { id } = await addContact(userId, "Petra Sand");
		for (const fields of [
			{ position: "Ended 2018", endedOn: "2018" },
			{ position: "First undated" },
			{ position: "Ended Jun 2024", startedOn: "2021-03", endedOn: "2024-06" },
			{ position: "Started 2015", startedOn: "2015" },
			{ position: "Ended Feb 2021", startedOn: "2018", endedOn: "2021-02" },
			{ position: "Ended some time in 2021", startedOn: "2021-06", endedOn: "2021" },
			{ position: "Second undated" },
			{ position: "Ended 2018 too, started later", startedOn: "2017", endedOn: "2018" },
		])
			await add(userId, id, fields);
		const rows = await history(userId, id);
		expect(rows.map((row) => [row.position, row.startedOn, row.endedOn])).toEqual([
			["Second undated", null, null],
			["First undated", null, null],
			["Started 2015", "2015", null],
			["Ended Jun 2024", "2021-03", "2024-06"],
			["Ended some time in 2021", "2021-06", "2021"],
			["Ended Feb 2021", "2018", "2021-02"],
			["Ended 2018 too, started later", "2017", "2018"],
			["Ended 2018", null, "2018"],
		]);
	});

	it("links a past position to the Directory company of that name, and adds no company for another name", async () => {
		const company = await service.createCompany({ userId, ...companyFieldsSchema.parse({ name: "Fernhill Labs" }) });
		await service.createCompany({ userId: otherId, ...companyFieldsSchema.parse({ name: "Only Theirs" }) });
		const { id } = await addContact(userId, "Quinn Abara");
		const before = (await service.companies({ userId })).length;
		const linked = await add(userId, id, { companyName: " fernhill  LABS " });
		expect(linked).toMatchObject({ companyId: company.id, companyName: "Fernhill Labs" });
		for (const companyName of ["Bright Harbor", "Only Theirs"])
			expect(await add(userId, id, { companyName })).toMatchObject({
				companyId: null,
				companyName,
			});
		expect(await service.companies({ userId })).toHaveLength(before);

		// The company gets another name: an edit that leaves the position's name alone keeps the link.
		await service.updateCompany({ userId, id: company.id, name: "Fernhill Group" });
		const dated = await service.updateEmployment({
			userId,
			id: linked.id,
			companyName: "Fernhill Labs",
			endedOn: "2020",
		});
		expect(dated).toMatchObject({ companyId: company.id, companyName: "Fernhill Labs", endedOn: "2020" });
		const moved = await service.updateEmployment({ userId, id: linked.id, companyName: "Fernhill Labs Ltd" });
		expect(moved).toMatchObject({ companyId: null, companyName: "Fernhill Labs Ltd", endedOn: "2020" });
		const back = await service.updateEmployment({ userId, id: linked.id, companyName: "fernhill group" });
		expect(back).toMatchObject({ companyId: company.id, companyName: "Fernhill Group" });
		expect(await service.companies({ userId })).toHaveLength(before);
	});

	it("refuses an end before the start and a position with neither company nor position, on add and on edit", async () => {
		const { id } = await addContact(userId, "Rafi Stone");
		const refused = { code: "BAD_REQUEST", message: "The end date is before the start date. Check both dates." };
		const empty = { code: "BAD_REQUEST", message: "Enter a company or a position." };
		await expect(add(userId, id, { position: "Lead", startedOn: "2021-03", endedOn: "2020" })).rejects.toMatchObject(
			refused,
		);
		await expect(add(userId, id, { companyName: " ", startedOn: "2021" })).rejects.toMatchObject(empty);
		// A year covers its months, so the same year on both sides is fine.
		const row = await add(userId, id, { position: "Lead", startedOn: "2021-03", endedOn: "2021" });
		await expect(service.updateEmployment({ userId, id: row.id, endedOn: "2021-02" })).rejects.toMatchObject(refused);
		await expect(service.updateEmployment({ userId, id: row.id, position: "" })).rejects.toMatchObject(empty);
		expect(await history(userId, id)).toEqual([row]);
		const cleared = await service.updateEmployment({ userId, id: row.id, startedOn: null, endedOn: "2021-02" });
		expect(cleared).toMatchObject({ position: "Lead", startedOn: null, endedOn: "2021-02" });
		for (const startedOn of ["2021-03-01", "2021-13", "March 2021"])
			expect(directoryDto.addEmployment.input.safeParse({ id, position: "Lead", startedOn }).success).toBe(false);
	});

	it("keeps another account from reading, adding, changing or deleting a past position", async () => {
		const { id } = await addContact(userId, "Sol Ibarra");
		const row = await add(userId, id, { position: "Lead", startedOn: "2021" });
		const gone = { code: "NOT_FOUND" };
		await expect(service.contact({ userId: otherId, id })).rejects.toMatchObject(gone);
		await expect(add(otherId, id, { position: "Mine" })).rejects.toMatchObject(gone);
		await expect(service.updateEmployment({ userId: otherId, id: row.id, position: "Mine" })).rejects.toMatchObject(
			gone,
		);
		await expect(service.deleteEmployment({ userId: otherId, id: row.id })).rejects.toMatchObject(gone);
		expect(await history(userId, id)).toEqual([row]);

		await service.deleteEmployment({ userId, id: row.id });
		expect(await history(userId, id)).toEqual([]);
		await expect(service.deleteEmployment({ userId, id: row.id })).rejects.toMatchObject(gone);
	});

	it("brings past positions back from an export, in their order, and from an older one with full dates", async () => {
		const { accountImportService } = await import("../account-import/service");
		const { id } = await addContact(userId, "Tove Lind");
		for (const fields of [
			{ position: "First undated" },
			{ position: "Year only", startedOn: "2016", endedOn: "2018" },
			{ position: "Second undated" },
			{ position: "Months", startedOn: "2019-01", endedOn: "2020-11" },
		])
			await add(userId, id, fields);
		const source = await service.exportData(userId);
		const restore = async (employment: unknown[]) => {
			const result = await accountImportService.run(
				otherId,
				accountImportDto.run.input.parse({
					area: "directory",
					contacts: source.contacts.filter((row) => row.id === id),
					employment,
				}),
			);
			return {
				skipped: result.skipped,
				rows: (await history(otherId, result.ids.contact?.[id] ?? "")).map(
					({ companyName, position, startedOn, endedOn }) => ({
						companyName,
						position,
						startedOn,
						endedOn,
					}),
				),
			};
		};
		const own = source.employment.filter((row) => row.contactId === id);
		expect(await restore(own)).toEqual({
			skipped: [],
			rows: [
				{ companyName: "", position: "Second undated", startedOn: null, endedOn: null },
				{ companyName: "", position: "First undated", startedOn: null, endedOn: null },
				{ companyName: "", position: "Months", startedOn: "2019-01", endedOn: "2020-11" },
				{ companyName: "", position: "Year only", startedOn: "2016", endedOn: "2018" },
			],
		});
		const older = { id: "old", contactId: id, companyId: null, companyName: "Fernhill", position: "Engineer" };
		expect(
			await restore([
				{ ...older, startedOn: "2021-03-01", endedOn: "2024-06-30" },
				{ ...older, startedOn: null, endedOn: null },
			]),
		).toEqual({
			skipped: [],
			rows: [
				{ companyName: "Fernhill", position: "Engineer", startedOn: null, endedOn: null },
				{ companyName: "Fernhill", position: "Engineer", startedOn: "2021-03", endedOn: "2024-06" },
			],
		});
	});

	it("deletes all contacts only for the current account and keeps its applications and companies", async () => {
		const othersBefore = await service.contacts({ userId: otherId });
		const companiesBefore = await service.companies({ userId });
		await service.deleteAllContacts({ userId, confirm: true });
		expect(await service.contacts({ userId })).toEqual([]);
		expect(await service.contacts({ userId: otherId })).toEqual(othersBefore);
		const ids = (rows: { id: string; name: string; applicationCount: number }[]) =>
			rows.map(({ id, name, applicationCount }) => ({ id, name, applicationCount }));
		const companiesAfter = await service.companies({ userId });
		expect(ids(companiesAfter)).toEqual(ids(companiesBefore));
		expect(companiesAfter.every((row) => row.contactCount === 0)).toBe(true);
		const rows = await getDb().select().from(tables.application).where(eq(tables.application.userId, userId));
		expect(rows.length).toBeGreaterThan(0);
		expect(
			rows.every(
				(row) =>
					row.contacts.length === 0 &&
					row.activity.every((entry) => entry.type !== "interview" || entry.participants.length === 0),
			),
		).toBe(true);
	});
});
