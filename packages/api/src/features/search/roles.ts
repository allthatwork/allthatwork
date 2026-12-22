import type { StepContext } from "../runs/procedure";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { BoardPay } from "@reactive-resume/schema/boards";
import type { CareerProfileData } from "@reactive-resume/schema/career";
import type { RoleAssessment, RoleTerms } from "@reactive-resume/schema/role-search";
import type { SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { formatBoardPay } from "@reactive-resume/schema/boards";
import { checkDealbreakers } from "./dealbreakers";
import { SEARCH_POSTINGS } from "./limits";

/** What a search is started with, saved on its run. */
export const roleSearchInput = z.object({
	providerId: z.string().min(1).describe("The AI connection to use, from aiProviders.list."),
	recipientVersion: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.describe("The connection's configuration as the user approved it, from aiProviders.list."),
	postings: z
		.number()
		.int()
		.min(1)
		.max(SEARCH_POSTINGS.max)
		.default(SEARCH_POSTINGS.default)
		.describe("The most roles to read: the ones left waiting by earlier searches first, then the new finds."),
});
export type RoleSearchInput = z.infer<typeof roleSearchInput>;

/** What a search's run holds: a search a schedule started also names the schedule's job. */
export const roleSearchRunInput = roleSearchInput.extend({ jobId: z.string().optional() });

/** The outputs handed from step to step. */
export type SetupOutput = {
	targetRoles: string[];
	locations: string[];
	excludeTitles: string[];
	/** Countries web searches target. */
	regions: string[];
	/** Board postings first seen after this are new. */
	lookedFrom: string;
};
/** A new title, from a watched company's board (with its posting and company) or a web search (with its query). */
export type FoundTitle = {
	id: string;
	url: string;
	title: string;
	company: string;
	place: string;
	from: { postingId: string; companyId: string } | { query: string; snippet: string };
};
export type FindOutput = {
	/** When it looked at the boards: where the next search starts once this one completes. */
	lookedAt: string;
	/** The new titles in the parts the AI is sent, cut here so a step that starts again sends the same ones. */
	batches: FoundTitle[][];
	/** New titles past the limit of one search. */
	over: number;
	/** Board roles dropped on their posted pay or office days. */
	dropped: { company: string; count: number }[];
	/** Companies whose board couldn't be read. */
	failed: string[];
	/** Null when web search isn't set up. */
	web: { failed: number; cutShort: boolean } | null;
};
/** `missed` counts the titles the AI wasn't asked about or gave no answer for; the next search looks at them again. */
export type ShortlistOutput = { picked: number; missed: number; waiting: number; roles: string[] };
export type ReadOutput = {
	roles: { id: string; openChecked: boolean; employerPage?: boolean | undefined }[];
	closed: number;
	/** Web results that weren't one posting. */
	notOne: number;
	/** Roles whose employer's own page was a role already known. */
	known: number;
	/** New finds without a text yet, because their page couldn't be read. */
	unread: number;
};
/** `kept` counts the roles whose terms an earlier search had read. A run from before roles were scored lacks it. */
export type TermsOutput = { read: number; kept?: number; failed: number; left: number };
export type ScoreOutput = { scored: number; leftOut: number; failed: number; left: number };

export type Role = typeof tables.careerOpportunity.$inferSelect;

export const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Pay the job board posts wins over what the model read. */
export function withBoardPay(terms: RoleTerms, pay: BoardPay[]): RoleTerms {
	const posted = pay.filter((range) => (range.max ?? range.min) !== null);
	return posted.length ? { ...terms, pay: { value: posted, quote: formatBoardPay(posted) } } : terms;
}

/**
 * What is saved for a role whose terms were read from the text it has now, else null. A board check can change or remove
 * the pay without touching the text, so the pay the board posts now is put in here and never saved with the terms.
 */
export function knownTerms({ assessment, description, pay }: Pick<Role, "assessment" | "description" | "pay">) {
	return assessment?.terms && assessment.textHash === textHash(description)
		? { ...assessment, terms: withBoardPay(assessment.terms, pay) }
		: null;
}

/** What the last AI search made of a role, for the user: failed searches count only on the text the role has now. */
export function currentAssessment(role: Pick<Role, "assessment" | "description" | "pay">) {
	const { assessment, description } = role;
	if (!assessment || assessment.textHash === textHash(description)) return knownTerms(role) ?? assessment;
	return { ...assessment, tries: 0 };
}

/** Whether an AI search found the role and hasn't scored it: New roles waits for the score. */
export const isPending = (assessment: RoleAssessment | null) =>
	!!assessment?.foundBySearch && assessment.status !== "scored";

const savedAssessment = tables.careerOpportunity.assessment;

/** `isPending`, in a query. */
export const pendingRole = sql`(${savedAssessment}->>'foundBySearch' = 'true' and ${savedAssessment}->>'status' <> 'scored')`;

/**
 * What a schedule makes of the assessment of a role it brings: one still pending is the schedule's find from now on, and
 * when its terms aren't known, nobody has read it.
 */
export const broughtBySchedule = () =>
	sql`case when ${pendingRole} then case when jsonb_typeof(${savedAssessment}->'terms') = 'object' then ${savedAssessment} - 'foundBySearch' end else ${savedAssessment} end`;

/** Whether the role's terms break one of the dealbreakers, as they are set in `preferences`. */
export function leftOut(
	role: Pick<Role, "assessment" | "description" | "pay" | "url">,
	preferences: CareerProfileData,
) {
	const known = knownTerms(role);
	return !!known && checkDealbreakers({ terms: known.terms, url: role.url, preferences }).failed.length > 0;
}

/** The picked roles still up for the search, in the order picked: those the user dismissed or tracked since are out. */
export async function pickedRoles(userId: string, ids: string[]) {
	const o = tables.careerOpportunity;
	const rows = await db
		.select()
		.from(o)
		.where(and(eq(o.userId, userId), inArray(o.id, ids), isNull(o.dismissedAt), isNull(o.trackedApplicationId)));
	const byId = new Map(rows.map((row) => [row.id, row]));
	return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Writes while the worker still holds the run, so a canceled search writes nothing more. */
export async function whileHeld({ run, lockRun }: StepContext, write: (tx: DbOrTx) => Promise<unknown>) {
	if (!lockRun) throw new Error("Saving a search's results requires a claimed run.");
	await db.transaction(async (tx) => {
		const check = await lockRun(tx, run.userId);
		await write(tx);
		await check();
	});
}

export const saveRoles = (
	context: StepContext,
	ids: string[],
	values: PgUpdateSetSource<typeof tables.careerOpportunity>,
) =>
	whileHeld(context, (tx) =>
		tx
			.update(tables.careerOpportunity)
			.set(values)
			.where(and(inArray(tables.careerOpportunity.id, ids), eq(tables.careerOpportunity.userId, context.run.userId))),
	);

/**
 * Saves what the search made of roles. Discovery rereads a role's page by the age of `updatedAt`, so that stays.
 * `foundBySearch` stays as the row has it: a schedule can bring the role while the search is still working on it.
 */
export const saveAssessment = (context: StepContext, ids: string[], assessment: RoleAssessment | SQL) => {
	const keepFinder = ({ foundBySearch: _, ...values }: RoleAssessment) =>
		sql`${JSON.stringify(values)}::jsonb || case when ${savedAssessment}->>'foundBySearch' = 'true' then '{"foundBySearch": true}'::jsonb else '{}'::jsonb end`;
	return saveRoles(context, ids, {
		assessment: "status" in assessment ? keepFinder(assessment) : assessment,
		updatedAt: sql`${tables.careerOpportunity.updatedAt}`,
	});
};
