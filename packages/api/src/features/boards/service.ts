import type { ScreenPreferences } from "./screen";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { BoardRef, BoardSource } from "@reactive-resume/schema/boards";
import type { RoleAssessment } from "@reactive-resume/schema/role-search";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import {
	boardApiHost,
	boardFromUrl,
	boardPageUrl,
	boardRegionOf,
	boardsInHtml,
	boardSlugGuesses,
} from "@reactive-resume/schema/boards";
import { aiLimitsSchema, careerProfileDataSchema } from "@reactive-resume/schema/career";
import { secondsToMs } from "@reactive-resume/utils/time";
import { canonicalOpportunityUrl, plainSnippet } from "../career/scheduling";
import { lockDirectoryOwner, ownedCompany } from "../directory/links";
import { broughtBySchedule, isPending, pendingRole } from "../search/roles";
import { readBuiltinPage } from "../web-access/builtin";
import { BoardError, fetchBoard, fetchGreenhouseDetail, websiteFromPostings } from "./ats";
import {
	BOARD_FETCHES_AT_ONCE,
	BOARD_READ_MAX_MS,
	BOARD_REUSE_MS,
	DETAIL_FETCHES_AT_ONCE,
	DETAILS_ON_CONFIRM,
	DETAILS_PER_RUN,
	LINKED_BOARDS_TRIED,
	OPPORTUNITY_FIELD_CHARS,
	POSTINGS_PER_INSERT,
	PROBES_AT_ONCE,
	SAMPLE_TITLES,
	SUGGESTED_COMPANIES,
} from "./limits";
import { passesPayAndOffice, passesTitleAndPlace } from "./screen";

type Board = typeof tables.jobBoard.$inferSelect;
type StoredPosting = typeof tables.jobBoardPosting.$inferSelect;

const refOf = (board: Pick<Board, "ats" | "host" | "slug">): BoardRef => ({
	ats: board.ats as BoardRef["ats"],
	region: boardRegionOf(board.host),
	slug: board.slug,
});

async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await work(items[index] as T);
			}
		}),
	);
	return results;
}

async function preferencesOf(userId: string): Promise<ScreenPreferences> {
	const [row] = await db.select().from(tables.careerProfile).where(eq(tables.careerProfile.userId, userId));
	return careerProfileDataSchema.parse(row?.data ?? {});
}

export async function boardTimeoutMs(userId: string) {
	const [row] = await db
		.select({ aiLimits: tables.careerProfile.aiLimits })
		.from(tables.careerProfile)
		.where(eq(tables.careerProfile.userId, userId));
	return secondsToMs(aiLimitsSchema.parse(row?.aiLimits ?? {}).boardFetchTimeoutSeconds);
}

export async function boardRow(ref: BoardRef, client: DbOrTx = db) {
	const host = boardApiHost(ref);
	await client.insert(tables.jobBoard).values({ ats: ref.ats, host, slug: ref.slug }).onConflictDoNothing();
	const [row] = await client
		.select()
		.from(tables.jobBoard)
		.where(and(eq(tables.jobBoard.ats, ref.ats), eq(tables.jobBoard.host, host), eq(tables.jobBoard.slug, ref.slug)));
	if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");
	return row;
}

export async function refreshBoard(board: Board, timeoutMs: number): Promise<Board> {
	const now = new Date();
	const [claimed] = await db
		.update(tables.jobBoard)
		.set({ checkedAt: now })
		.where(
			and(
				eq(tables.jobBoard.id, board.id),
				or(isNull(tables.jobBoard.checkedAt), lt(tables.jobBoard.checkedAt, new Date(now.getTime() - BOARD_REUSE_MS))),
			),
		)
		.returning();
	if (!claimed) {
		const [current] = await db.select().from(tables.jobBoard).where(eq(tables.jobBoard.id, board.id));
		return current ?? board;
	}
	let listing: Awaited<ReturnType<typeof fetchBoard>>;
	try {
		listing = await fetchBoard(refOf(board), AbortSignal.timeout(timeoutMs), !board.name);
	} catch (error) {
		const reason = error instanceof BoardError ? error.reason : "unreachable";
		const [failed] = await db
			.update(tables.jobBoard)
			.set({ error: reason })
			.where(eq(tables.jobBoard.id, board.id))
			.returning();
		return failed ?? board;
	}
	const unique = [...new Map(listing.postings.map((posting) => [posting.externalId, posting])).values()];
	const website = websiteFromPostings(unique);
	const greenhouse = board.ats === "greenhouse";
	return db.transaction(async (tx) => {
		for (let i = 0; i < unique.length; i += POSTINGS_PER_INSERT) {
			const chunk = unique.slice(i, i + POSTINGS_PER_INSERT);
			await tx
				.insert(tables.jobBoardPosting)
				.values(chunk.map((posting) => ({ ...posting, boardId: board.id, firstSeenAt: now, lastSeenAt: now })))
				.onConflictDoUpdate({
					target: [tables.jobBoardPosting.boardId, tables.jobBoardPosting.externalId],
					set: {
						title: sql`excluded.title`,
						location: sql`excluded.location`,
						remote: sql`excluded.remote`,
						workplace: sql`excluded.workplace`,
						url: sql`excluded.url`,
						postedAt: sql`excluded.posted_at`,
						lastSeenAt: now,
						closedAt: null,
						// A Greenhouse list carries no pay or text; those come from the job's own page, read once.
						...(greenhouse ? {} : { pay: sql`excluded.pay`, description: sql`excluded.description` }),
					},
				});
		}
		const closed = await tx
			.update(tables.jobBoardPosting)
			.set({ closedAt: now })
			.where(
				and(
					eq(tables.jobBoardPosting.boardId, board.id),
					isNull(tables.jobBoardPosting.closedAt),
					lt(tables.jobBoardPosting.lastSeenAt, now),
				),
			)
			.returning({ id: tables.jobBoardPosting.id });
		if (closed.length)
			await tx
				.update(tables.careerOpportunity)
				.set({ closedAt: now })
				.where(
					and(
						inArray(
							tables.careerOpportunity.postingId,
							closed.map((row) => row.id),
						),
						isNull(tables.careerOpportunity.closedAt),
					),
				);
		await tx
			.update(tables.careerOpportunity)
			.set({ closedAt: null })
			.where(
				and(
					isNotNull(tables.careerOpportunity.closedAt),
					sql`${tables.careerOpportunity.postingId} in (select id from job_board_posting where board_id = ${board.id} and closed_at is null)`,
				),
			);
		const [updated] = await tx
			.update(tables.jobBoard)
			.set({
				fetchedAt: now,
				error: null,
				jobCount: unique.length,
				...(listing.name ? { name: listing.name } : {}),
				...(website ? { website } : {}),
			})
			.where(eq(tables.jobBoard.id, board.id))
			.returning();
		return updated ?? board;
	});
}

async function fillGreenhouseDetails(board: Board, postings: StoredPosting[], limit: number, timeoutMs: number) {
	const missing = postings.filter((posting) => !posting.detailFetchedAt).slice(0, limit);
	const ref = refOf(board);
	const filled = await pool(missing, DETAIL_FETCHES_AT_ONCE, async (posting) => {
		try {
			const detail = await fetchGreenhouseDetail(ref, posting.externalId, AbortSignal.timeout(timeoutMs));
			const [row] = await db
				.update(tables.jobBoardPosting)
				.set({ ...detail, detailFetchedAt: new Date() })
				.where(eq(tables.jobBoardPosting.id, posting.id))
				.returning();
			return row ?? posting;
		} catch {
			return posting;
		}
	});
	const byId = new Map(filled.map((row) => [row.id, row]));
	return postings.map((posting) => byId.get(posting.id) ?? posting);
}

type Watched = {
	watch: typeof tables.companyBoard.$inferSelect;
	board: Board;
	company: typeof tables.company.$inferSelect;
};

/** `assessment` is what an AI search saves with a role it picked; a schedule's finds have none. */
export type FoundRole = { company: Watched["company"]; posting: StoredPosting; assessment?: RoleAssessment };

async function collectRoles(watched: Watched[], preferences: ScreenPreferences, all: boolean, timeoutMs: number) {
	const found: FoundRole[] = [];
	for (const { watch, board, company } of watched) {
		const open = await db
			.select()
			.from(tables.jobBoardPosting)
			.where(
				and(
					eq(tables.jobBoardPosting.boardId, board.id),
					isNull(tables.jobBoardPosting.closedAt),
					all ? undefined : gt(tables.jobBoardPosting.firstSeenAt, watch.confirmedAt),
				),
			);
		let candidates = open.filter((posting) => passesTitleAndPlace(posting, preferences));
		if (board.ats === "greenhouse")
			candidates = (
				await fillGreenhouseDetails(board, candidates, all ? DETAILS_ON_CONFIRM : DETAILS_PER_RUN, timeoutMs)
			).filter((posting) => posting.detailFetchedAt);
		for (const posting of candidates) if (passesPayAndOffice(posting, preferences)) found.push({ company, posting });
	}
	return found;
}

async function fillWebsites(watched: Watched[]) {
	for (const { board, company } of watched)
		if (!company.website && board.website)
			await db
				.update(tables.company)
				.set({ website: board.website })
				.where(and(eq(tables.company.id, company.id), isNull(tables.company.website)));
}

export async function saveFoundRoles(tx: DbOrTx, userId: string, found: FoundRole[]) {
	const rows = found.flatMap(({ posting, ...role }) => {
		const url = canonicalOpportunityUrl(posting.url);
		return url ? [{ url, posting, ...role }] : [];
	});
	if (!rows.length) return 0;
	const known = new Set(
		(
			await tx
				.select({
					url: tables.careerOpportunity.url,
					dismissedAt: tables.careerOpportunity.dismissedAt,
					trackedApplicationId: tables.careerOpportunity.trackedApplicationId,
					assessment: tables.careerOpportunity.assessment,
				})
				.from(tables.careerOpportunity)
				.where(
					and(
						eq(tables.careerOpportunity.userId, userId),
						inArray(
							tables.careerOpportunity.url,
							rows.map((row) => row.url),
						),
					),
				)
		)
			// One that waits for an AI search's score isn't in New roles yet, so a schedule that brings it counts it.
			.filter((row) => row.dismissedAt || row.trackedApplicationId || !isPending(row.assessment))
			.map((row) => row.url),
	);
	let added = 0;
	const o = tables.careerOpportunity;
	// A find of an AI search that nobody could read yet has no text, and only a search result's word for the rest.
	const unlessRead = (
		column: typeof o.role | typeof o.company | typeof o.location | typeof o.snippet | typeof o.description,
	) =>
		sql`case when ${pendingRole} and ${o.description} = '' then excluded.${sql.identifier(column.name)} else ${column} end`;
	const fromBoard = {
		role: unlessRead(o.role),
		company: unlessRead(o.company),
		location: unlessRead(o.location),
		snippet: unlessRead(o.snippet),
		description: unlessRead(o.description),
		assessment: broughtBySchedule(),
	};
	for (const { url, company, posting, assessment } of rows) {
		const values = {
			companyId: company.id,
			postingId: posting.id,
			pay: posting.pay,
			remote: posting.remote,
			postedAt: posting.postedAt,
			closedAt: null,
		};
		await tx
			.insert(tables.careerOpportunity)
			.values({
				userId,
				url,
				source: "board",
				role: posting.title.slice(0, OPPORTUNITY_FIELD_CHARS),
				company: company.name.slice(0, OPPORTUNITY_FIELD_CHARS),
				location: posting.location.slice(0, OPPORTUNITY_FIELD_CHARS),
				snippet: plainSnippet(posting.description),
				description: posting.description,
				assessment,
				...values,
			})
			.onConflictDoUpdate({
				target: [tables.careerOpportunity.userId, tables.careerOpportunity.url],
				set: {
					...values,
					source: "board",
					lastSeenAt: new Date(),
					...(assessment ? {} : fromBoard),
				},
				setWhere: sql`${tables.careerOpportunity.dismissedAt} is null and ${tables.careerOpportunity.trackedApplicationId} is null`,
			});
		if (!known.has(url)) added++;
		known.add(url);
	}
	return added;
}

function watchedBy(userId: string, companyId?: string): Promise<Watched[]> {
	return db
		.select({ watch: tables.companyBoard, board: tables.jobBoard, company: tables.company })
		.from(tables.companyBoard)
		.innerJoin(tables.jobBoard, eq(tables.companyBoard.boardId, tables.jobBoard.id))
		.innerJoin(tables.company, eq(tables.companyBoard.companyId, tables.company.id))
		.where(
			and(
				eq(tables.companyBoard.userId, userId),
				eq(tables.company.userId, userId),
				companyId ? eq(tables.companyBoard.companyId, companyId) : undefined,
			),
		);
}

/**
 * Reads the watched boards again. `failed` names the companies whose board couldn't be read, or wasn't before `stop`;
 * their last postings are kept.
 */
async function refreshWatched(userId: string, stop?: AbortSignal) {
	const [watched, timeoutMs] = await Promise.all([watchedBy(userId), boardTimeoutMs(userId)]);
	const boards = [...new Map(watched.map((row) => [row.board.id, row.board])).values()];
	const unread = new Set<string>();
	/** When this check read a board itself, so it isn't taken for someone else's read still going on. */
	const readHere = new Map<string, number>();
	const recent = ({ checkedAt }: Board) => !!checkedAt && Date.now() - checkedAt.getTime() < BOARD_REUSE_MS;
	const fresh = new Map(
		(
			await pool(boards, BOARD_FETCHES_AT_ONCE, async (board) => {
				if (stop?.aborted && !recent(board)) {
					unread.add(board.id);
					return board;
				}
				const asked = Date.now();
				const refreshed = await refreshBoard(board, timeoutMs);
				const checked = refreshed.checkedAt?.getTime() ?? 0;
				if (checked >= asked) readHere.set(board.id, checked);
				return refreshed;
			})
		).map((board) => [board.id, board]),
	);
	const current = watched.map((row) => ({ ...row, board: fresh.get(row.board.id) ?? row.board }));
	await fillWebsites(current);
	const failed = current.filter(({ board }) => board.error || unread.has(board.id)).map((row) => row.company.name);
	return { current, failed: [...new Set(failed)], timeoutMs, readHere };
}

export async function checkBoards(userId: string) {
	const { current, failed, timeoutMs } = await refreshWatched(userId);
	const found = await collectRoles(current, await preferencesOf(userId), false, timeoutMs);
	return { found, failed };
}

/**
 * Every open posting on the watched boards first seen after `since`, and all of a company watched after it, handed to
 * `take` board by board. The next look starts at `lookedAt`.
 */
export async function newBoardPostings(
	userId: string,
	since: Date,
	stop: AbortSignal,
	take: (company: Watched["company"], postings: StoredPosting[]) => void,
) {
	const { current, failed, readHere } = await refreshWatched(userId, stop);
	const now = Date.now();
	const looked = new Set(current.map(({ watch }) => watch.id));
	const missed = (await watchedBy(userId)).flatMap(({ watch, board: { id, checkedAt, fetchedAt } }) => {
		// Watched since this look began: the next one brings all of its postings.
		if (!looked.has(watch.id)) return [watch.confirmedAt.getTime() - 1];
		// A board another check is reading right now dates its new postings from when that began.
		const since = checkedAt?.getTime() ?? 0;
		const reading =
			since > (fetchedAt?.getTime() ?? 0) && now - since < BOARD_READ_MAX_MS && readHere.get(id) !== since;
		return reading ? [since - 1] : [];
	});
	const lookedAt = new Date(Math.min(now, ...missed));
	const p = tables.jobBoardPosting;
	for (const { watch, board, company } of current) {
		const seenAfter = watch.confirmedAt > since ? undefined : gt(p.firstSeenAt, since);
		const open = and(eq(p.boardId, board.id), isNull(p.closedAt), seenAfter);
		take(company, await db.select().from(p).where(open).orderBy(desc(p.firstSeenAt)));
	}
	return { lookedAt, failed };
}

/** The postings with these ids, a Greenhouse one with the text and pay from its own page, which its list leaves out. */
export async function readPostings(userId: string, ids: string[]) {
	const [rows, timeoutMs] = await Promise.all([
		db
			.select({ posting: tables.jobBoardPosting, board: tables.jobBoard })
			.from(tables.jobBoardPosting)
			.innerJoin(tables.jobBoard, eq(tables.jobBoardPosting.boardId, tables.jobBoard.id))
			.where(inArray(tables.jobBoardPosting.id, ids)),
		boardTimeoutMs(userId),
	]);
	const postings = new Map(rows.map(({ posting }) => [posting.id, posting]));
	const greenhouse = rows.filter(({ board }) => board.ats === "greenhouse");
	for (const board of new Map(greenhouse.map((row) => [row.board.id, row.board])).values()) {
		const own = greenhouse.filter((row) => row.board.id === board.id).map((row) => row.posting);
		for (const posting of await fillGreenhouseDetails(board, own, DETAILS_PER_RUN, timeoutMs))
			postings.set(posting.id, posting);
	}
	return postings;
}

export type BoardCandidate = BoardRef & {
	name: string | null;
	jobCount: number;
	sample: string[];
	url: string;
};

async function candidate(ref: BoardRef, signal: AbortSignal): Promise<BoardCandidate | null> {
	try {
		const listing = await fetchBoard(ref, signal, true);
		return {
			...ref,
			name: listing.name,
			jobCount: listing.postings.length,
			sample: [...new Set(listing.postings.map((posting) => posting.title))].slice(0, SAMPLE_TITLES),
			url: boardPageUrl(ref),
		};
	} catch {
		return null;
	}
}

const refKey = (ref: BoardRef) => `${ref.ats}:${boardApiHost(ref)}:${ref.slug.toLowerCase()}`;

async function detectedRefs(userId: string, companyIds: string[] | "all") {
	if (!companyIds.length) return new Map<string, BoardRef[]>();
	const rows = await db
		.select({ companyId: tables.application.companyId, url: tables.application.sourceUrl })
		.from(tables.application)
		.where(
			and(
				eq(tables.application.userId, userId),
				isNull(tables.application.trashedAt),
				companyIds === "all"
					? isNotNull(tables.application.companyId)
					: inArray(tables.application.companyId, companyIds),
				isNotNull(tables.application.sourceUrl),
			),
		);
	const byCompany = new Map<string, Map<string, BoardRef>>();
	for (const row of rows) {
		const ref = row.url ? boardFromUrl(row.url) : null;
		if (!ref || !row.companyId) continue;
		const refs = byCompany.get(row.companyId) ?? new Map<string, BoardRef>();
		refs.set(refKey(ref), ref);
		byCompany.set(row.companyId, refs);
	}
	return new Map([...byCompany].map(([id, refs]) => [id, [...refs.values()]]));
}

async function storedJobCounts(refs: BoardRef[]) {
	const counts = new Map<string, number | null>();
	if (!refs.length) return counts;
	const rows = await db
		.select({
			ats: tables.jobBoard.ats,
			host: tables.jobBoard.host,
			slug: tables.jobBoard.slug,
			jobCount: tables.jobBoard.jobCount,
		})
		.from(tables.jobBoard)
		.where(
			inArray(
				tables.jobBoard.slug,
				refs.map((ref) => ref.slug),
			),
		);
	for (const row of rows) counts.set(refKey(refOf(row)), row.jobCount);
	return counts;
}

export type CompanyJobs = {
	watching: (BoardRef & { id: string; source: BoardSource; url: string; jobCount: number | null })[];
	found: (BoardRef & { url: string; jobCount: number | null }) | null;
};

export const boardsService = {
	jobsByCompany: async (userId: string) => {
		const [watched, detected] = await Promise.all([watchedBy(userId), detectedRefs(userId, "all")]);
		const jobs = new Map<string, CompanyJobs>();
		const entry = (companyId: string) => {
			let found = jobs.get(companyId);
			if (!found) {
				found = { watching: [], found: null };
				jobs.set(companyId, found);
			}
			return found;
		};
		const watchedKeys = new Set<string>();
		for (const { watch, board } of watched.toSorted(
			(a, b) => a.watch.confirmedAt.getTime() - b.watch.confirmedAt.getTime(),
		)) {
			const ref = refOf(board);
			entry(watch.companyId).watching.push({
				id: watch.id,
				...ref,
				source: watch.source as BoardSource,
				url: boardPageUrl(ref),
				jobCount: board.jobCount,
			});
			watchedKeys.add(`${watch.companyId}|${refKey(ref)}`);
		}
		const found = new Map<string, BoardRef>();
		for (const [companyId, refs] of detected) {
			const ref = refs.find((item) => !watchedKeys.has(`${companyId}|${refKey(item)}`));
			if (ref) found.set(companyId, ref);
		}
		const counts = await storedJobCounts([...found.values()]);
		for (const [companyId, ref] of found)
			entry(companyId).found = { ...ref, url: boardPageUrl(ref), jobCount: counts.get(refKey(ref)) ?? null };
		return jobs;
	},

	company: async (userId: string, companyId: string) => {
		const company = await ownedCompany(db, userId, companyId);
		const [watched, detected] = await Promise.all([watchedBy(userId, companyId), detectedRefs(userId, [companyId])]);
		const watchedKeys = new Set(watched.map(({ board }) => refKey(refOf(board))));
		const unwatched = (detected.get(companyId) ?? []).filter((ref) => !watchedKeys.has(refKey(ref)));
		const counts = await storedJobCounts(unwatched);
		return {
			watched: watched.map(({ watch, board }) => ({
				id: watch.id,
				...refOf(board),
				source: watch.source as BoardSource,
				confirmedAt: watch.confirmedAt,
				name: board.name,
				jobCount: board.jobCount,
				fetchedAt: board.fetchedAt,
				error: board.error,
				url: boardPageUrl(refOf(board)),
			})),
			detected: unwatched.map((ref) => ({ ...ref, url: boardPageUrl(ref), jobCount: counts.get(refKey(ref)) ?? null })),
			careersUrl: company.careersUrl,
		};
	},

	fromLink: async (userId: string, companyId: string, link: string) => {
		await ownedCompany(db, userId, companyId);
		const signal = AbortSignal.timeout(await boardTimeoutMs(userId));
		let refs: BoardRef[] = [];
		const direct = boardFromUrl(link);
		if (direct) refs = [direct];
		else {
			try {
				const page = await readBuiltinPage(link, signal);
				const resolved = boardFromUrl(page.resolvedUrl);
				refs = resolved ? [resolved] : boardsInHtml(page.html);
			} catch {}
		}
		if (!refs.length) {
			const savedLink = link.trim();
			await db
				.update(tables.company)
				.set({ careersUrl: savedLink })
				.where(and(eq(tables.company.id, companyId), eq(tables.company.userId, userId)));
			return { boards: [], savedLink };
		}
		const boards = (await Promise.all(refs.slice(0, LINKED_BOARDS_TRIED).map((ref) => candidate(ref, signal)))).filter(
			(item): item is BoardCandidate => item !== null,
		);
		if (!boards.length)
			throw new ORPCError("BAD_REQUEST", {
				message: "Couldn't read this company's jobs page. Check the link and try again.",
			});
		return { boards, savedLink: null };
	},

	guess: async (userId: string, companyId: string) => {
		const company = await ownedCompany(db, userId, companyId);
		const signal = AbortSignal.timeout(await boardTimeoutMs(userId));
		const refs = boardSlugGuesses(company.name).flatMap((slug): BoardRef[] => [
			{ ats: "greenhouse", region: "us", slug },
			{ ats: "greenhouse", region: "eu", slug },
			{ ats: "ashby", region: "us", slug },
			{ ats: "lever", region: "us", slug },
			{ ats: "lever", region: "eu", slug },
		]);
		const found = await pool(refs, PROBES_AT_ONCE, (ref) => candidate(ref, signal));
		return found.filter((item): item is BoardCandidate => item !== null && item.jobCount > 0);
	},

	watch: async (userId: string, input: BoardRef & { companyId: string; source: BoardSource }) => {
		await ownedCompany(db, userId, input.companyId);
		const timeoutMs = await boardTimeoutMs(userId);
		const board = await refreshBoard(await boardRow(input), timeoutMs);
		if (!board.fetchedAt)
			throw new ORPCError("BAD_REQUEST", {
				message: "Couldn't read this company's jobs page. Check the link and try again.",
			});
		const watched = await db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			await tx
				.insert(tables.companyBoard)
				.values({ userId, companyId: input.companyId, boardId: board.id, source: input.source })
				.onConflictDoNothing();
			await tx
				.update(tables.company)
				.set({ careersUrl: null })
				.where(and(eq(tables.company.id, input.companyId), eq(tables.company.userId, userId)));
			const [row] = await tx
				.select()
				.from(tables.companyBoard)
				.where(
					and(
						eq(tables.companyBoard.userId, userId),
						eq(tables.companyBoard.companyId, input.companyId),
						eq(tables.companyBoard.boardId, board.id),
					),
				);
			return row;
		});
		if (!watched) throw new ORPCError("INTERNAL_SERVER_ERROR");
		const rows = await watchedBy(userId, input.companyId);
		const current = rows.filter((row) => row.watch.id === watched.id);
		await fillWebsites(current);
		const found = await collectRoles(current, await preferencesOf(userId), true, timeoutMs);
		const added = await db.transaction((tx) => saveFoundRoles(tx, userId, found));
		return { id: watched.id, added };
	},

	unwatch: async (userId: string, id: string) => {
		const rows = await db
			.delete(tables.companyBoard)
			.where(and(eq(tables.companyBoard.id, id), eq(tables.companyBoard.userId, userId)))
			.returning();
		if (!rows.length) throw new ORPCError("NOT_FOUND");
	},

	suggestions: async (userId: string) => {
		const ranked = await db
			.select({
				id: tables.company.id,
				name: tables.company.name,
				website: tables.company.website,
				contacts: sql<number>`count(${tables.contact.id})::int`,
			})
			.from(tables.company)
			.innerJoin(
				tables.contact,
				and(eq(tables.contact.companyId, tables.company.id), eq(tables.contact.userId, userId)),
			)
			.where(
				and(
					eq(tables.company.userId, userId),
					sql`not exists (select 1 from company_board where company_board.company_id = ${tables.company.id} and company_board.user_id = ${userId})`,
				),
			)
			.groupBy(tables.company.id)
			.orderBy(desc(sql`count(${tables.contact.id})`), tables.company.name)
			.limit(SUGGESTED_COMPANIES);
		const detected = await detectedRefs(
			userId,
			ranked.map((row) => row.id),
		);
		const [preferences, timeoutMs] = await Promise.all([preferencesOf(userId), boardTimeoutMs(userId)]);
		return pool(ranked, BOARD_FETCHES_AT_ONCE, async (row) => {
			const ref = detected.get(row.id)?.[0] ?? null;
			if (!ref) return { ...row, board: null, openRoles: null };
			const board = await refreshBoard(await boardRow(ref), timeoutMs);
			if (!board.fetchedAt) return { ...row, board: { ...ref, url: boardPageUrl(ref) }, openRoles: null };
			const open = await db
				.select()
				.from(tables.jobBoardPosting)
				.where(and(eq(tables.jobBoardPosting.boardId, board.id), isNull(tables.jobBoardPosting.closedAt)));
			return {
				...row,
				board: { ...ref, url: boardPageUrl(ref) },
				openRoles: open.filter((posting) => passesTitleAndPlace(posting, preferences)).length,
			};
		});
	},

	exportData: async (userId: string) =>
		(await watchedBy(userId)).map(({ watch, board }) => ({
			companyId: watch.companyId,
			...refOf(board),
			source: watch.source,
			confirmedAt: watch.confirmedAt,
		})),
};
