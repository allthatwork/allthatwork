import type { StepContext } from "../runs/procedure";
import type { ReadOutput, Role, ShortlistOutput } from "./roles";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { findTrackedPosting } from "../applications/duplicates";
import { OPPORTUNITY_FIELD_CHARS } from "../boards/limits";
import { readPostings } from "../boards/service";
import { plainSnippet } from "../career/scheduling";
import { webAccessService } from "../web-access/credentials";
import { findEmployerPage, onGeneralJobSite } from "./employer-page";
import { PAGE_REUSE_MS } from "./limits";
import { openPage } from "./pages";
import { isPending, pickedRoles, saveAssessment, saveRoles, textHash, whileHeld } from "./roles";

type Changes = PgUpdateSetSource<typeof tables.careerOpportunity>;
type EmployerPage = NonNullable<Awaited<ReturnType<typeof findEmployerPage>>>;

/** Which of the board roles' postings their boards no longer list. */
async function closedOnBoard(postingIds: string[]) {
	const p = tables.jobBoardPosting;
	const rows = await db
		.select({ id: p.id })
		.from(p)
		.where(and(inArray(p.id, postingIds), isNotNull(p.closedAt)));
	return new Set(rows.map((row) => row.id));
}

/** Finds this step dismissed before it started again, by why: a copy keeps the search that found it. */
async function dismissedBefore(userId: string, ids: string[]) {
	const o = tables.careerOpportunity;
	const rows = await db
		.select({ discoverySource: o.discoverySource, assessment: o.assessment })
		.from(o)
		.where(and(eq(o.userId, userId), inArray(o.id, ids), isNotNull(o.dismissedAt)));
	const finds = rows.filter((row) => isPending(row.assessment));
	const known = finds.filter((row) => row.discoverySource).length;
	return { notOne: finds.length - known, known };
}

/**
 * Gives the role the employer's own link and text, unless the account already has that posting: then this copy of it is
 * dismissed. The old link is remembered either way, so no search brings it back.
 */
async function moveToEmployer(context: StepContext, role: Role, { url, posting }: EmployerPage) {
	const { userId } = context.run;
	const o = tables.careerOpportunity;
	const own = and(eq(o.id, role.id), eq(o.userId, userId));
	let moved = false;
	await whileHeld(context, async (tx) => {
		const [other] = await tx
			.select({ id: o.id })
			.from(o)
			.where(and(eq(o.userId, userId), eq(o.url, url)));
		if (other || (await findTrackedPosting(tx, userId, url))) {
			await tx.update(o).set({ dismissedAt: new Date() }).where(own);
			return;
		}
		await tx
			.update(o)
			.set({
				url,
				location: role.location || (posting.page?.location ?? "").slice(0, OPPORTUNITY_FIELD_CHARS),
				snippet: role.snippet || plainSnippet(posting.text),
				description: posting.text,
				closesAt: posting.closesAt,
				discoverySource: role.discoverySource && { ...role.discoverySource, checkedAt: new Date().toISOString() },
			})
			.where(own);
		await tx
			.insert(o)
			.values({ userId, url: role.url, role: role.role, company: role.company, snippet: "", dismissedAt: new Date() })
			.onConflictDoNothing();
		moved = true;
	});
	return moved;
}

/**
 * Checks that each picked role is still open: a board's role by its board, any other by its page, read as discovery
 * reads it. A closed one is marked and goes no further. A page that can't be read keeps the role with its saved text; a
 * new find without one is tried again by a later search. A role on a general job site is looked for on the employer's
 * own page.
 */
export async function read(context: StepContext): Promise<{ output: ReadOutput }> {
	const { run, signal } = context;
	const { userId } = run;
	const { roles: ids } = context.inputs.shortlist as ShortlistOutput;
	const picked = await pickedRoles(userId, ids);
	const hasText = (role: Role) => role.description.trim() !== "";
	const isNewFind = (role: Role) => !!role.assessment?.foundBySearch && !hasText(role);
	const [offBoard, postings, connection, dismissed] = await Promise.all([
		closedOnBoard(picked.flatMap((role) => role.postingId ?? [])),
		readPostings(
			userId,
			picked.flatMap((role) => (hasText(role) ? [] : (role.postingId ?? []))),
		),
		webAccessService.resolve(userId),
		dismissedBefore(userId, ids),
	]);
	const reader = { userId, connection, signal };
	const roles: ReadOutput["roles"] = [];
	const output: ReadOutput = { roles, closed: 0, ...dismissed, unread: 0 };
	const close = async (role: Role) => {
		await saveRoles(context, [role.id], { closedAt: new Date() });
		output.closed++;
	};
	/** Counts against the role once for each search, however often this step starts again. */
	const leaveUnread = async ({ id, description, assessment }: Role, lookedForEmployer = false) => {
		if (!assessment) return;
		const again = assessment.runId === run.id && assessment.status === "failed";
		await saveAssessment(context, [id], {
			...assessment,
			status: "failed",
			runId: run.id,
			textHash: textHash(description),
			tries: assessment.tries + (again ? 0 : 1),
			at: new Date().toISOString(),
			...(lookedForEmployer ? { employerPage: false } : {}),
		});
		output.unread++;
	};

	for (const { id } of picked) {
		signal.throwIfAborted();
		// Read again: pages take long enough for a schedule to bring the role, or the user to handle it, meanwhile.
		const [current] = await pickedRoles(userId, [id]);
		if (!current) continue;
		let role = current;
		const change = async (values: Changes & Partial<Role>) => {
			await saveRoles(context, [role.id], values);
			role = { ...role, ...values };
		};
		// Already closed: by this step before it started over, or by a board check since the roles were picked.
		if (role.closedAt) {
			output.closed++;
			continue;
		}
		if (role.postingId) {
			if (offBoard.has(role.postingId)) {
				await close(role);
				continue;
			}
			const posting = hasText(role) ? undefined : postings.get(role.postingId);
			if (posting?.description.trim()) {
				const { description, pay } = posting;
				await change({ description, pay, snippet: plainSnippet(description) });
			} else if (isNewFind(role)) {
				await leaveUnread(role);
				continue;
			}
			roles.push({ id: role.id, openChecked: true });
			continue;
		}
		const source = role.discoverySource;
		let readable = true;
		let openChecked = !!source && Date.now() - Date.parse(source.checkedAt) < PAGE_REUSE_MS;
		if (!openChecked) {
			const { posting, closed, failed } = await openPage(role.url, reader);
			// Closed when a page says so. A page that isn't recognized as a posting counts as closed too, unless a reader
			// failed: some connections don't give the HTML, and without it a company's own open posting isn't recognized.
			if (!posting && (closed || !failed)) {
				if (closed || !isNewFind(role)) await close(role);
				else {
					// Never was a posting: remembered by its link, as discovery does.
					await change({ dismissedAt: new Date(), discoverySource: null });
					output.notOne++;
				}
				continue;
			}
			if (isNewFind(role) && !posting?.text.trim()) readable = false;
			else if (posting) {
				const { page, text } = posting;
				// A search result's title is all a new find has; its page names the role.
				const named = isNewFind(role) && {
					role: (page?.role || role.role).slice(0, OPPORTUNITY_FIELD_CHARS),
					company: (page?.company || posting.company || role.company).slice(0, OPPORTUNITY_FIELD_CHARS),
					location: (page?.location ?? "").slice(0, OPPORTUNITY_FIELD_CHARS),
					snippet: role.snippet || plainSnippet(text),
				};
				await change({
					...named,
					description: text || role.description,
					closesAt: posting.closesAt,
					discoverySource: source && { ...source, checkedAt: new Date().toISOString() },
				});
			}
			openChecked = posting !== null;
		}
		// Looked for once: a role that stayed without the employer's page isn't searched for again.
		const general = onGeneralJobSite(role.url);
		const employer = general && role.assessment?.employerPage !== false ? await findEmployerPage(role, reader) : null;
		if (employer) {
			if (await moveToEmployer(context, role, employer)) roles.push({ id: role.id, openChecked: true });
			else output.known++;
		} else if (!readable) await leaveUnread(role, general);
		else roles.push({ id: role.id, openChecked, ...(general ? { employerPage: false } : {}) });
	}
	return { output };
}
