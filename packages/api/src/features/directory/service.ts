import type { directoryDto } from "../../dto/directory";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { EmploymentFields } from "@reactive-resume/schema/directory";
import type z from "zod";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, getTableColumns, ilike, or, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as schema from "@reactive-resume/db/schema";
import { directoryKey, employmentProblem } from "@reactive-resume/schema/directory";
import { contactNames } from "@reactive-resume/schema/directory-names";
import { activeApplications } from "../applications/access";
import { canReachOut, reachOutOrder } from "../applications/referral";
import { boardsService } from "../boards/service";
import { ensureCompany, lockDirectoryOwner, ownedCompany, ownedContact, refreshContactLinks } from "./links";

type Input<K extends keyof typeof directoryDto> = z.infer<(typeof directoryDto)[K]["input"]> & { userId: string };
const stripOwner = <T extends { userId: string }>(row: T) => {
	const { userId: _owner, ...rest } = row;
	return rest;
};
const checkedNames = <T extends { name: string }>(names: T | null): T => {
	if (!names?.name) throw new ORPCError("BAD_REQUEST", { message: "Enter a first or last name." });
	if (names.name.length > 200) throw new ORPCError("BAD_REQUEST", { message: "Keep the full name to 200 characters." });
	return names;
};
const checkEmployment = (fields: EmploymentFields) => {
	const problem = employmentProblem(fields);
	if (problem === "empty") throw new ORPCError("BAD_REQUEST", { message: "Enter a company or a position." });
	if (problem === "dates")
		throw new ORPCError("BAD_REQUEST", { message: "The end date is before the start date. Check both dates." });
};
/** The Directory company a past position names. Never makes one: any other name stays text. */
async function companyNamed(tx: DbOrTx, userId: string, name: string) {
	const [row] = await tx
		.select({ id: schema.company.id, name: schema.company.name })
		.from(schema.company)
		.where(and(eq(schema.company.userId, userId), eq(schema.company.normalizedKey, directoryKey(name))));
	return row;
}
const literalLike = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;

export const directoryService = {
	companies: async ({ userId, query }: Input<"companies">) => {
		const [rows, jobs] = await Promise.all([
			db
				.select({
					company: schema.company,
					// Spelled out: Drizzle leaves a one-table select's columns unqualified, which a subquery would misread.
					contactCount: sql<number>`(select count(*)::int from "contact" as c where c."company_id" = "company"."id" and c."user_id" = ${userId})`,
					applicationCount: sql<number>`(select count(*)::int from "application" as a where a."company_id" = "company"."id" and a."user_id" = ${userId} and a."trashed_at" is null)`,
				})
				.from(schema.company)
				.where(
					and(eq(schema.company.userId, userId), query ? ilike(schema.company.name, literalLike(query)) : undefined),
				)
				.orderBy(asc(schema.company.name)),
			boardsService.jobsByCompany(userId),
		]);
		return rows.map(({ company, contactCount, applicationCount }) => ({
			...stripOwner(company),
			contactCount,
			applicationCount,
			jobs: jobs.get(company.id) ?? { watching: [], found: null },
		}));
	},
	contacts: async ({ userId, query, companyId, applicationId }: Input<"contacts">) => {
		const where = and(
			eq(schema.contact.userId, userId),
			companyId ? eq(schema.contact.companyId, companyId) : undefined,
			query
				? or(ilike(schema.contact.name, literalLike(query)), ilike(schema.contact.position, literalLike(query)))
				: undefined,
		);
		const contacts = db.select(getTableColumns(schema.contact)).from(schema.contact);
		const rows = applicationId
			? await contacts
					.innerJoin(
						schema.application,
						and(eq(schema.application.id, applicationId), activeApplications(userId), canReachOut),
					)
					.where(where)
					.orderBy(reachOutOrder)
			: await contacts.where(where).orderBy(asc(schema.contact.name));
		return rows.map(stripOwner);
	},
	company: async ({ userId, id }: Input<"company">) => {
		const company = await ownedCompany(db, userId, id);
		const [contacts, applications] = await Promise.all([
			directoryService.contacts({ userId, companyId: id }),
			db
				.select({
					id: schema.application.id,
					company: schema.application.company,
					role: schema.application.role,
					status: schema.application.status,
					at: schema.application.appliedAt,
				})
				.from(schema.application)
				.where(and(activeApplications(userId), eq(schema.application.companyId, id)))
				.orderBy(desc(schema.application.updatedAt)),
		]);
		return { company: stripOwner(company), contacts, applications };
	},
	createCompany: ({ userId, ...fields }: Input<"createCompany">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const existing = await ensureCompany(tx, userId, fields.name);
			if (existing.website || existing.notes || existing.sources.length) return stripOwner(existing);
			const [row] = await tx.update(schema.company).set(fields).where(eq(schema.company.id, existing.id)).returning();
			if (!row) throw new ORPCError("NOT_FOUND");
			return stripOwner(row);
		}),
	updateCompany: ({ userId, id, ...fields }: Input<"updateCompany">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const current = await ownedCompany(tx, userId, id);
			if (fields.name) {
				const matches = await tx
					.select()
					.from(schema.company)
					.where(and(eq(schema.company.userId, userId), eq(schema.company.normalizedKey, directoryKey(fields.name))));
				if (matches.some((row) => row.id !== id))
					throw new ORPCError("CONFLICT", { message: "A company with this name already exists." });
			}
			const [row] = await tx
				.update(schema.company)
				.set({ ...fields, normalizedKey: fields.name ? directoryKey(fields.name) : current.normalizedKey })
				.where(and(eq(schema.company.id, id), eq(schema.company.userId, userId)))
				.returning();
			if (!row) throw new ORPCError("NOT_FOUND");
			if (fields.name)
				await tx
					.update(schema.application)
					.set({ company: fields.name })
					.where(and(eq(schema.application.userId, userId), eq(schema.application.companyId, id)));
			return stripOwner(row);
		}),
	deleteCompany: ({ userId, id }: Input<"deleteCompany">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			await ownedCompany(tx, userId, id);
			await tx.delete(schema.company).where(and(eq(schema.company.id, id), eq(schema.company.userId, userId)));
		}),
	createContact: ({ userId, name, firstName, lastName, ...fields }: Input<"createContact">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			if (fields.companyId) await ownedCompany(tx, userId, fields.companyId);
			const names = checkedNames(contactNames({ name, firstName, lastName }));
			const [row] = await tx
				.insert(schema.contact)
				.values({ ...fields, ...names, userId, normalizedKey: directoryKey(names.name) })
				.returning();
			if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");
			return stripOwner(row);
		}),
	updateContact: ({ userId, id, name, firstName, lastName, ...fields }: Input<"updateContact">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const current = await ownedContact(tx, userId, id);
			const renamed = contactNames({ name, firstName, lastName }, current);
			const names = renamed ? checkedNames(renamed) : null;
			if (fields.companyId) await ownedCompany(tx, userId, fields.companyId);
			if (
				(fields.companyId !== undefined && fields.companyId !== current.companyId) ||
				(fields.position !== undefined && fields.position !== current.position)
			) {
				const company = current.companyId ? await ownedCompany(tx, userId, current.companyId) : null;
				if (company || current.position)
					await tx.insert(schema.contactEmployment).values({
						userId,
						contactId: id,
						companyId: current.companyId,
						companyName: company?.name ?? "",
						position: current.position,
					});
			}
			const [row] = await tx
				.update(schema.contact)
				.set({ ...fields, ...names, normalizedKey: names ? directoryKey(names.name) : current.normalizedKey })
				.where(and(eq(schema.contact.id, id), eq(schema.contact.userId, userId)))
				.returning();
			if (!row) throw new ORPCError("NOT_FOUND");
			await refreshContactLinks(tx, userId, id, row);
			return stripOwner(row);
		}),
	contact: async ({ userId, id }: Input<"contact">) => {
		const contact = await ownedContact(db, userId, id);
		const [company, employment, notes, rows] = await Promise.all([
			contact.companyId ? ownedCompany(db, userId, contact.companyId) : null,
			db
				.select()
				.from(schema.contactEmployment)
				.where(and(eq(schema.contactEmployment.userId, userId), eq(schema.contactEmployment.contactId, id)))
				// Undated rows first (a change of company adds one), then by end; one that only started counts as the newest.
				// A bare year ends after its own months. Ids grow with time, so the last one added comes first.
				.orderBy(
					sql`(${schema.contactEmployment.startedOn} is null and ${schema.contactEmployment.endedOn} is null) desc`,
					sql`rpad(${schema.contactEmployment.endedOn}, 7, '-99') desc nulls first`,
					sql`${schema.contactEmployment.startedOn} desc nulls last`,
					desc(schema.contactEmployment.id),
				),
			db
				.select()
				.from(schema.contactNote)
				.where(and(eq(schema.contactNote.userId, userId), eq(schema.contactNote.contactId, id)))
				.orderBy(desc(schema.contactNote.at)),
			db
				.select()
				.from(schema.application)
				.where(activeApplications(userId))
				.orderBy(desc(schema.application.updatedAt)),
		]);
		const summary = (row: typeof schema.application.$inferSelect) => ({
			id: row.id,
			company: row.company,
			role: row.role,
			status: row.status,
			at: row.appliedAt,
		});
		return {
			contact: stripOwner(contact),
			company: company ? stripOwner(company) : null,
			employment: employment.map(stripOwner),
			notes: notes.map(stripOwner),
			applications: rows.filter((row) => row.contacts.some((link) => link.contactId === id)).map(summary),
			interviews: rows.flatMap((row) =>
				row.activity.flatMap((entry) =>
					entry.type === "interview"
						? entry.participants
								.filter((link) => link.contactId === id)
								.map((link) => ({
									...summary(row),
									at: new Date(entry.at),
									entryId: entry.id,
									contextRole: link.role,
									kind: entry.kind,
								}))
						: [],
				),
			),
		};
	},
	deleteContact: ({ userId, id }: Input<"deleteContact">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			await ownedContact(tx, userId, id);
			await refreshContactLinks(tx, userId, id, null);
			await tx.delete(schema.contact).where(and(eq(schema.contact.id, id), eq(schema.contact.userId, userId)));
		}),
	deleteAllContacts: ({ userId }: Input<"deleteAllContacts">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const rows = await tx
				.select()
				.from(schema.application)
				.where(eq(schema.application.userId, userId))
				.orderBy(schema.application.id)
				.for("update");
			for (const row of rows)
				await tx
					.update(schema.application)
					.set({
						contacts: [],
						activity: row.activity.map((entry) =>
							entry.type === "interview" ? { ...entry, participants: [] } : entry,
						),
					})
					.where(and(eq(schema.application.id, row.id), eq(schema.application.userId, userId)));
			await tx.delete(schema.contact).where(eq(schema.contact.userId, userId));
		}),
	addNote: ({ userId, id, text, at }: Input<"addNote">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			await ownedContact(tx, userId, id);
			const [row] = await tx
				.insert(schema.contactNote)
				.values({ userId, contactId: id, text, ...(at ? { at } : {}) })
				.returning();
			if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");
			return stripOwner(row);
		}),
	deleteNote: ({ userId, id }: Input<"deleteNote">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const rows = await tx
				.delete(schema.contactNote)
				.where(and(eq(schema.contactNote.id, id), eq(schema.contactNote.userId, userId)))
				.returning();
			if (!rows.length) throw new ORPCError("NOT_FOUND");
		}),
	addEmployment: ({ userId, id, ...fields }: Input<"addEmployment">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			await ownedContact(tx, userId, id);
			checkEmployment(fields);
			const company = await companyNamed(tx, userId, fields.companyName);
			const [row] = await tx
				.insert(schema.contactEmployment)
				.values({
					...fields,
					userId,
					contactId: id,
					...(company ? { companyId: company.id, companyName: company.name } : {}),
				})
				.returning();
			if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");
			return stripOwner(row);
		}),
	updateEmployment: ({ userId, id, ...changes }: Input<"updateEmployment">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const owned = and(eq(schema.contactEmployment.id, id), eq(schema.contactEmployment.userId, userId));
			const [current] = await tx.select().from(schema.contactEmployment).where(owned);
			if (!current) throw new ORPCError("NOT_FOUND");
			const fields = {
				companyId: current.companyId,
				companyName: changes.companyName ?? current.companyName,
				position: changes.position ?? current.position,
				startedOn: changes.startedOn === undefined ? current.startedOn : changes.startedOn,
				endedOn: changes.endedOn === undefined ? current.endedOn : changes.endedOn,
			};
			checkEmployment(fields);
			// The same name keeps its link, also when the company was renamed in the Directory since.
			if (fields.companyName !== current.companyName) {
				const company = await companyNamed(tx, userId, fields.companyName);
				fields.companyId = company?.id ?? null;
				fields.companyName = company?.name ?? fields.companyName;
			}
			const [row] = await tx.update(schema.contactEmployment).set(fields).where(owned).returning();
			if (!row) throw new ORPCError("NOT_FOUND");
			return stripOwner(row);
		}),
	deleteEmployment: ({ userId, id }: Input<"deleteEmployment">) =>
		db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const rows = await tx
				.delete(schema.contactEmployment)
				.where(and(eq(schema.contactEmployment.id, id), eq(schema.contactEmployment.userId, userId)))
				.returning();
			if (!rows.length) throw new ORPCError("NOT_FOUND");
		}),
	exportData: async (userId: string) => {
		const [companies, contacts, employment, notes, boards] = await Promise.all([
			db.select().from(schema.company).where(eq(schema.company.userId, userId)),
			db.select().from(schema.contact).where(eq(schema.contact.userId, userId)),
			// Oldest added first, so an import that adds them in turn keeps their order.
			db
				.select()
				.from(schema.contactEmployment)
				.where(eq(schema.contactEmployment.userId, userId))
				.orderBy(asc(schema.contactEmployment.id)),
			db.select().from(schema.contactNote).where(eq(schema.contactNote.userId, userId)),
			boardsService.exportData(userId),
		]);
		return {
			companies: companies.map(stripOwner),
			contacts: contacts.map(stripOwner),
			employment: employment.map(stripOwner),
			notes: notes.map(stripOwner),
			boards,
		};
	},
};
