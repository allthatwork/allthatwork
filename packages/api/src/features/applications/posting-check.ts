import type { DbOrTx } from "@reactive-resume/db/client";
import type { ApplicationTimelineEntry } from "@reactive-resume/schema/applications/data";
import type { BoardRef } from "@reactive-resume/schema/boards";
import type { CareerNotice, ClosedPosting } from "@reactive-resume/schema/career";
import type { SQL } from "drizzle-orm";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { canonicalOpportunityUrl } from "@reactive-resume/schema/applications/posting-url";
import { dayKey } from "@reactive-resume/schema/applications/recorded-day";
import { boardFromUrl } from "@reactive-resume/schema/boards";
import { generateId } from "@reactive-resume/utils/string";
import { boardRow, boardTimeoutMs, refreshBoard } from "../boards/service";
import { lockUser } from "../documents/ownership";
import { WebAccessError } from "../web-access/contracts";
import { activeApplications } from "./access";
import { POSTING_CHECK_EVERY_MS, POSTING_CHECKS_PER_TICK, POSTING_GONE_AGAIN_MS } from "./limits";
import { readPostingPage } from "./posting";
import { applicationService } from "./service";

export type PostingState = "open" | "closed" | "gone" | "unknown";

const GONE = new Set([404, 410]);

// Applications of one tick on the same board share its read: a second refresh would find the first still under way.
const reading = new Map<string, ReturnType<typeof refreshBoard>>();

function readBoard(ref: BoardRef, userId: string) {
	const key = `${ref.ats}:${ref.region}:${ref.slug}`;
	const board =
		reading.get(key) ??
		Promise.all([boardRow(ref), boardTimeoutMs(userId)])
			.then(([row, timeoutMs]) => refreshBoard(row, timeoutMs))
			.finally(() => reading.delete(key));
	reading.set(key, board);
	return board;
}

/** What the board says about one of its postings; null when it has never listed it. */
async function boardState(ref: BoardRef, url: string, userId: string): Promise<PostingState | null> {
	const board = await readBoard(ref, userId);
	// Only its last try counts: an error, or a read another server is still on, says nothing about the posting.
	if (board.error || !board.fetchedAt || board.fetchedAt.getTime() !== board.checkedAt?.getTime()) return "unknown";
	const postings = await db
		.select({ url: tables.jobBoardPosting.url, closedAt: tables.jobBoardPosting.closedAt })
		.from(tables.jobBoardPosting)
		.where(eq(tables.jobBoardPosting.boardId, board.id));
	const link = canonicalOpportunityUrl(url);
	const listed = postings.filter((posting) => link && canonicalOpportunityUrl(posting.url) === link);
	if (!listed.length) return null;
	return listed.some((posting) => !posting.closedAt) ? "open" : "closed";
}

/**
 * Whether a saved posting is still up, from its hiring system's board when it has one, else from its page. Only the
 * built-in reader opens it, never a connected web service.
 */
export async function checkPosting(url: string, context: { userId: string }): Promise<PostingState> {
	const ref = boardFromUrl(url);
	const listed = ref && (await boardState(ref, url, context.userId));
	if (listed) return listed;
	try {
		const page = await readPostingPage(url, { ...context, connection: null });
		if (page === "not-one") return "unknown";
		return page === "closed" ? "closed" : "open";
	} catch (error) {
		return error instanceof WebAccessError && GONE.has(error.status ?? 0) ? "gone" : "unknown";
	}
}

const pickedColumns = {
	id: tables.application.id,
	userId: tables.application.userId,
	sourceUrl: tables.application.sourceUrl,
	status: tables.application.status,
};
type Picked = Pick<typeof tables.application.$inferSelect, keyof typeof pickedColumns>;

/** Picks the applications due a check and marks them checked at once, so no other server reads them too. */
function pickDue(now: Date) {
	const { application, user } = tables;
	return db.transaction(async (tx) => {
		const due = await tx
			.select(pickedColumns)
			.from(application)
			.innerJoin(user, eq(application.userId, user.id))
			.where(
				and(
					eq(user.postingChecks, true),
					sql`(${user.banned} is not true or ${user.banExpires} <= ${now})`,
					inArray(application.status, ["saved", "applied"]),
					isNull(application.trashedAt),
					isNull(application.postingClosedAt),
					sql`${application.sourceUrl} ~* '^https?://'`,
					or(
						isNull(application.postingCheckedAt),
						lt(application.postingCheckedAt, new Date(now.getTime() - POSTING_CHECK_EVERY_MS)),
						and(
							isNotNull(application.postingMissingAt),
							lte(application.postingCheckedAt, new Date(now.getTime() - POSTING_GONE_AGAIN_MS)),
						),
					),
				),
			)
			.orderBy(sql`${application.postingCheckedAt} asc nulls first`, asc(application.id))
			.limit(POSTING_CHECKS_PER_TICK)
			.for("update", { of: application, skipLocked: true });
		if (due.length)
			await tx
				.update(application)
				.set({ postingCheckedAt: now, updatedAt: sql`${application.updatedAt}` })
				.where(
					inArray(
						application.id,
						due.map((row) => row.id),
					),
				);
		return due;
	});
}

/** Records what a check found, in one transaction with the close, the timeline note and the day's notice it leads to. */
async function settle(picked: Picked, state: PostingState, checkedAt: Date) {
	if (state === "unknown") return;
	const { application } = tables;
	await db.transaction(async (tx) => {
		await lockUser(tx, picked.userId);
		const [current] = await tx
			.select()
			.from(application)
			.where(and(eq(application.id, picked.id), activeApplications(picked.userId)))
			.for("update");
		// Trashed, linked to another posting or already found closed since it was picked: this result isn't about it.
		if (!current || current.sourceUrl !== picked.sourceUrl || current.postingClosedAt) return;
		// The list is sorted by its last update, which a check isn't.
		const write = (values: { postingMissingAt?: Date | null; postingClosedAt?: Date; activity?: SQL }) =>
			tx
				.update(application)
				.set({ ...values, updatedAt: sql`${application.updatedAt}` })
				.where(eq(application.id, current.id));

		if (state === "open") {
			if (current.postingMissingAt) await write({ postingMissingAt: null });
			return;
		}
		if (state === "gone") {
			if (!current.postingMissingAt) return void (await write({ postingMissingAt: checkedAt }));
			if (checkedAt.getTime() - current.postingMissingAt.getTime() < POSTING_GONE_AGAIN_MS) return;
		}
		// The user moved it while its page was read: their stage stands, and nothing is said about it.
		if (current.status !== picked.status) return void (await write({ postingClosedAt: checkedAt }));

		const saved = current.status === "saved";
		const building = saved && (current.targetingBuildStatus === "build" || current.targetingBuildStatus === "building");
		const closed = saved && !building;
		if (closed) {
			const [lane] = await tx
				.select({ id: tables.applicationLane.id })
				.from(tables.applicationLane)
				.where(
					and(
						eq(tables.applicationLane.userId, current.userId),
						eq(tables.applicationLane.category, "closed"),
						eq(tables.applicationLane.closedReason, "no-response"),
						isNull(tables.applicationLane.retiredAt),
					),
				)
				.orderBy(asc(tables.applicationLane.position), asc(tables.applicationLane.id))
				.limit(1);
			await applicationService.update(
				{
					id: current.id,
					userId: current.userId,
					status: "closed",
					closedReason: "no-response",
					expectedStatus: "saved",
					// The owner's own stage for it (Ghosted) when there is one, as when they close it by hand.
					...(lane ? { laneId: lane.id } : {}),
				},
				tx,
			);
		}
		const note: ApplicationTimelineEntry = {
			id: generateId(),
			type: "note",
			text: closed ? "The posting closed, so this was closed as No response." : "The posting closed.",
			at: new Date(),
		};
		await write({
			postingClosedAt: checkedAt,
			activity: sql`${application.activity} || ${JSON.stringify([note])}::jsonb`,
		});
		await addToNotice(tx, current.userId, checkedAt, {
			id: current.id,
			company: current.company,
			role: current.role,
			closed,
			...(building ? { building } : {}),
		});
	});
}

/** Adds an application to its account's notice of the day, making it unread again. The caller holds the user's lock. */
async function addToNotice(tx: DbOrTx, userId: string, at: Date, posting: ClosedPosting) {
	const { careerNotification, user } = tables;
	const [owner] = await tx.select({ timezone: user.timezone }).from(user).where(eq(user.id, userId));
	const key = `postings-closed:${dayKey(at, owner?.timezone ?? "UTC")}`;
	const [today] = await tx
		.select({ notice: careerNotification.notice })
		.from(careerNotification)
		.where(and(eq(careerNotification.userId, userId), eq(careerNotification.key, key)));
	const earlier = today?.notice.type === "postings-closed" ? today.notice.applications : [];
	const applications = [...earlier.filter((entry) => entry.id !== posting.id), posting];
	const notice: CareerNotice = { type: "postings-closed", applications };
	const only = applications.length === 1;
	const url = only ? `/dashboard/applications/${encodeURIComponent(posting.id)}` : "/dashboard/applications";
	// A notice about one application goes to Trash with it.
	const applicationId = only ? posting.id : null;
	await tx
		.insert(careerNotification)
		.values({ userId, applicationId, key, notice, url })
		.onConflictDoUpdate({
			target: [careerNotification.userId, careerNotification.key],
			set: { applicationId, notice, url, readAt: null },
		});
}

/** One tick's checks: the postings of a few Saved and Applied applications that are due, side by side. */
export async function recheckPostings() {
	const now = new Date();
	const results = await Promise.allSettled(
		(await pickDue(now)).map(async (picked) => {
			if (picked.sourceUrl) await settle(picked, await checkPosting(picked.sourceUrl, { userId: picked.userId }), now);
		}),
	);
	for (const result of results)
		if (result.status === "rejected") console.error("[applications] Posting check failed", result.reason);
}
