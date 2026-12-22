import type { RouterOutput } from "@/libs/orpc/client";
import { THREAD_LIST_MAX } from "@reactive-resume/schema/career";

export type Conversation = RouterOutput["agent"]["threads"]["list"][number];

/** In the address and the panel: a new chat. */
export const NEW_CHAT = "new";

type Dated = { id: string; lastMessageAt: Date; archivedAt: Date | null; scope: Conversation["scope"] };

/** Newest message first; the list's own order, kept when two share a time. */
export const newestFirst = <T extends Dated>(threads: readonly T[]) =>
	threads.toSorted((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());

/** Two runs of rows as one, without doubles; a row in both is taken from `first`. */
export function joinPages<T extends { id: string }>(first: readonly T[], next: readonly T[]) {
	const ids = new Set(first.map((row) => row.id));
	return [...first, ...next.filter((row) => !ids.has(row.id))];
}

/**
 * The rows newer ones pushed off a full first page since it was `before`. A row that left from above the page's last
 * one was deleted instead.
 */
export function pushedOut<T extends Pick<Dated, "id" | "lastMessageAt">>(
	before: readonly T[],
	first: readonly T[],
	max = THREAD_LIST_MAX,
) {
	const last = first.at(-1);
	if (!last || first.length < max) return [];
	const ids = new Set(first.map((row) => row.id));
	return before.filter((row) => !ids.has(row.id) && row.lastMessageAt <= last.lastMessageAt);
}

/** Live conversations are the list; archived ones, and every one from before Dorel, sit behind Earlier conversations. */
export const isLive = (thread: Pick<Dated, "archivedAt">) => thread.archivedAt === null;

/** An application's one live conversation, the one This application shows. */
export const liveConversationOf = <T extends Dated & { applicationId: string | null }>(
	threads: readonly T[],
	applicationId: string,
) =>
	threads.find((thread) => thread.scope === "application" && thread.applicationId === applicationId && isLive(thread));

/** Resume and letter conversations open in their editor; the rest open on Dorel's page. */
export const opensHere = (thread: Pick<Dated, "scope">) => thread.scope !== "document";

/** Rows under one heading per day, newest day first. `dayOf` names the day in the account's time zone. */
export function groupByDay<T extends Dated>(threads: readonly T[], dayOf: (date: Date) => string) {
	const days: { day: string; threads: T[] }[] = [];
	for (const thread of newestFirst(threads)) {
		const day = dayOf(thread.lastMessageAt);
		const last = days.at(-1);
		if (last?.day === day) last.threads.push(thread);
		else days.push({ day, threads: [thread] });
	}
	return days;
}

/**
 * The key of the day before `now`'s, from a day key in the account's zone. A day of 23 or 25 hours (a clock change) is
 * why it isn't simply 24 hours back: after a 23-hour day, 24 hours back is two days ago.
 */
export function yesterdayKey(now: Date, dayKey: (date: Date) => string) {
	const today = dayKey(now);
	const back = (hours: number) => dayKey(new Date(now.getTime() - hours * 3_600_000));
	return back(23) !== today ? back(23) : back(24);
}

// ---- The conversation you were last in, per account, in this browser ----

const lastKey = (userId: string) => `dorel-last:${userId}`;

export function readLastConversation(userId: string): string | null {
	try {
		return localStorage.getItem(lastKey(userId));
	} catch {
		return null;
	}
}

export function writeLastConversation(userId: string, id: string) {
	try {
		localStorage.setItem(lastKey(userId), id);
	} catch {
		// A convenience: without storage the page opens on the newest conversation.
	}
}

/**
 * The conversation the page opens on: the one you were last in, while it is live; else the newest live one that opens
 * here; else null, a new chat. One archived or deleted since (gone from the list) is passed over.
 */
export function openingConversation(threads: readonly Dated[], lastId: string | null): string | null {
	const live = threads.filter((thread) => isLive(thread) && opensHere(thread));
	if (lastId && live.some((thread) => thread.id === lastId)) return lastId;
	return newestFirst(live)[0]?.id ?? null;
}

/**
 * The page after the loaded rows. It starts at the last of them: when a row went away elsewhere, the page starts with
 * one the list doesn't have, so it steps back until the two meet and no conversation is skipped.
 */
export async function readOlder<Row extends { id: string }>(
	rows: readonly Row[],
	size: number,
	read: (offset: number) => Promise<Row[]>,
) {
	const loaded = new Set(rows.map((row) => row.id));
	for (let offset = Math.max(0, rows.length - 1); ; offset = Math.max(0, offset - size + 1)) {
		const page = await read(offset);
		if (offset === 0 || (page[0] && loaded.has(page[0].id))) return page;
	}
}
