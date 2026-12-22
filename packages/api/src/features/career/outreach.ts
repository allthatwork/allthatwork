import type { GenerateTask, OutreachChannel } from "@reactive-resume/schema/career";
import { ORPCError } from "@orpc/client";
import { and, eq } from "drizzle-orm";
import z from "zod";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { initialCoverLetterLocale } from "@reactive-resume/resume/cover-letter";
import { tolerant } from "../ai/tolerant";
import {
	OUTREACH_EMAIL_CHARS,
	OUTREACH_FACTS,
	OUTREACH_MESSAGE_CHARS,
	OUTREACH_NOTE_CHARS,
	OUTREACH_SUBJECT_CHARS,
} from "./limits";

type OutreachTask = Extract<GenerateTask, { task: "outreach" }>;
type Contact = typeof tables.contact.$inferSelect;
type Application = Pick<typeof tables.application.$inferSelect, "status" | "companyId" | "contacts" | "postingSource">;

const refuse = (message: string) => new ORPCError("BAD_REQUEST", { message });

/** Everything a reach-out needs, once the application's stage and the contact's place on it allow it. */
export async function outreachSetup(userId: string, application: Application, task: OutreachTask, locale: string) {
	if (application.status === "closed") throw refuse("This application is closed.");
	if (task.intent === "referral" && application.status !== "saved")
		throw refuse("A referral helps only before you apply. Ask about the team or reconnect instead.");
	const [contact] = await db
		.select()
		.from(tables.contact)
		.where(and(eq(tables.contact.id, task.contactId), eq(tables.contact.userId, userId)));
	if (
		!contact ||
		!(
			(contact.companyId !== null && contact.companyId === application.companyId) ||
			application.contacts.some((link) => link.contactId === contact.id)
		)
	)
		throw refuse("This contact isn't at this company or on this application.");
	return { task, contact, input: outreachInput(contact, application, task, locale), ...outreachOutput(contact) };
}

/** All the AI reads about the contact: never their addresses, phone numbers, notes, tags or links. */
const outreachInput = (contact: Contact, application: Application, task: OutreachTask, locale: string) => ({
	intent: task.intent,
	messageLocale: task.messageLocale ?? initialCoverLetterLocale(application.postingSource?.language, locale),
	contact: {
		name: contact.name,
		position: contact.position,
		connectedOn: contact.connectedOn,
		lastContactedAt: contact.lastContactedAt,
		howTheUserKnowsThem: contact.relationship,
	},
});

export type OutreachText = {
	linkedin: string;
	email?: { subject: string; body: string } | undefined;
	factIds: string[];
};

/**
 * What the model is asked for, and how its reply is read. The limits are in the schema it sees but not in the one that
 * reads it: `tolerant` cuts a long text to its limit, and a message cut short can't be sent.
 */
function outreachOutput(contact: Contact) {
	const limits = {
		linkedin: contact.connectedOn ? OUTREACH_MESSAGE_CHARS : OUTREACH_NOTE_CHARS,
		subject: OUTREACH_SUBJECT_CHARS,
		body: OUTREACH_EMAIL_CHARS,
	};
	const line = z.string().trim().min(1);
	const factIds = z.array(z.string());
	const hasEmail = contact.emails.length > 0;
	const schema = z.object({
		linkedin: line.max(limits.linkedin),
		...(hasEmail ? { email: z.object({ subject: line.max(limits.subject), body: line.max(limits.body) }) } : {}),
		factIds: factIds.max(OUTREACH_FACTS),
	});
	const parser = tolerant(
		z.object({
			linkedin: line,
			...(hasEmail ? { email: z.object({ subject: line, body: line }) } : {}),
			factIds: factIds.catch([]),
		}),
	) as z.ZodType<OutreachText>;
	return { schema, parser, limits };
}

/** The texts over their limit, in words the model can act on; none when the draft fits. */
export const overLimit = (draft: OutreachText, limits: ReturnType<typeof outreachOutput>["limits"]) =>
	(
		[
			["linkedin", draft.linkedin, limits.linkedin],
			["email.subject", draft.email?.subject ?? "", limits.subject],
			["email.body", draft.email?.body ?? "", limits.body],
		] as const
	).flatMap(([name, text, max]) =>
		text.length > max ? [`${name} has ${text.length} characters, and its limit is ${max}.`] : [],
	);

/** What is saved: both texts through the wording pass. */
export async function outreachData(
	{ contact, task }: { contact: Contact; task: OutreachTask },
	{ linkedin, email, factIds }: OutreachText,
	fixed: (text: string) => Promise<string>,
) {
	const [message, body] = await Promise.all([fixed(linkedin), email ? fixed(email.body) : ""]);
	return {
		contactId: contact.id,
		name: contact.name,
		intent: task.intent,
		linkedin: message,
		email: email ? { subject: email.subject, body } : null,
		sent: null,
		factIds,
	};
}

/** The timeline's line for a message the user sent. */
export const contactedLine = (name: string, channel: OutreachChannel) =>
	({ linkedin: `Messaged ${name} on LinkedIn`, email: `Emailed ${name}`, other: `Contacted ${name}` })[channel];
