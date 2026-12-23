import type { DirectorySource } from "@reactive-resume/schema/directory";
import type { YearMonth } from "@reactive-resume/schema/resume/dates";
import * as pg from "drizzle-orm/pg-core";
import { generateId } from "@reactive-resume/utils/string";
import { user } from "./auth";

export const company = pg.pgTable(
	"company",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: pg.text("name").notNull(),
		normalizedKey: pg.text("normalized_key").notNull(),
		website: pg.text("website"),
		/** A jobs link on a site that can't be watched (Workday, iCIMS and others), saved by Look up. Cleared on watch. */
		careersUrl: pg.text("careers_url"),
		notes: pg.text("notes").notNull().default(""),
		sources: pg.jsonb("sources").$type<DirectorySource[]>().notNull().default([]),
		createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: pg
			.timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(t) => [pg.uniqueIndex().on(t.userId, t.normalizedKey)],
);

export const contact = pg.pgTable(
	"contact",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		companyId: pg.text("company_id").references(() => company.id, { onDelete: "set null" }),
		/** The full name, rebuilt from first and last name on every save. */
		name: pg.text("name").notNull(),
		/** Contacts sort and group by last name; one-name people and contacts from before the split have none. */
		firstName: pg.text("first_name").notNull().default(""),
		lastName: pg.text("last_name").notNull().default(""),
		normalizedKey: pg.text("normalized_key").notNull(),
		position: pg.text("position").notNull().default(""),
		profileLinks: pg.text("profile_links").array().notNull().default([]),
		emails: pg.text("emails").array().notNull().default([]),
		phones: pg.text("phones").array().notNull().default([]),
		notes: pg.text("notes").notNull().default(""),
		tags: pg.text("tags").array().notNull().default([]),
		relationship: pg.text("relationship").notNull().default(""),
		lookingForWork: pg.boolean("looking_for_work").notNull().default(false),
		connectedOn: pg.date("connected_on"),
		sources: pg.jsonb("sources").$type<DirectorySource[]>().notNull().default([]),
		lastImportedAt: pg.timestamp("last_imported_at", { withTimezone: true }),
		lastContactedAt: pg.timestamp("last_contacted_at", { withTimezone: true }),
		createdAt: pg.timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: pg
			.timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(t) => [pg.index().on(t.userId, t.companyId), pg.index().on(t.userId, t.normalizedKey), pg.index().on(t.companyId)],
);

export const contactEmployment = pg.pgTable(
	"contact_employment",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		contactId: pg
			.text("contact_id")
			.notNull()
			.references(() => contact.id, { onDelete: "cascade" }),
		companyId: pg.text("company_id").references(() => company.id, { onDelete: "set null" }),
		companyName: pg.text("company_name").notNull(),
		position: pg.text("position").notNull().default(""),
		/** "2021" or "2021-03": a `date` column can't hold a year alone. */
		startedOn: pg.text("started_on").$type<YearMonth>(),
		endedOn: pg.text("ended_on").$type<YearMonth>(),
	},
	(t) => [pg.index().on(t.userId, t.contactId), pg.index().on(t.contactId), pg.index().on(t.companyId)],
);

export const contactNote = pg.pgTable(
	"contact_note",
	{
		id: pg
			.text("id")
			.primaryKey()
			.$defaultFn(() => generateId()),
		userId: pg
			.text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		contactId: pg
			.text("contact_id")
			.notNull()
			.references(() => contact.id, { onDelete: "cascade" }),
		text: pg.text("text").notNull(),
		at: pg.timestamp("at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [pg.index().on(t.userId, t.contactId), pg.index().on(t.contactId)],
);
