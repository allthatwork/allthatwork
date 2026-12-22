import type { SQL } from "drizzle-orm";
import { and, eq, isNull, sql } from "drizzle-orm";
import { agentThread as thread } from "@reactive-resume/db/schema";
import { ROLE_SEARCH } from "../search/procedure";

export function liveSubject(userId: string, scope: string, subject: SQL) {
	return and(
		eq(thread.userId, userId),
		eq(thread.scope, scope),
		subject,
		isNull(thread.archivedAt),
		isNull(thread.deletedAt),
		sql`${thread.review} is not true`,
	);
}

/** The conversation every AI search of the account reports in, while it is live. */
export const liveSearchThread = (userId: string) => liveSubject(userId, "career", eq(thread.procedure, ROLE_SEARCH));

// The partial unique indexes pick one winner when two starts, a report or an import race.
export async function findOrCreateThread<T>(find: () => Promise<T | undefined>, insert: () => Promise<T | undefined>) {
	const result = (await find()) ?? (await insert()) ?? (await find());
	if (!result) throw new Error("AGENT_THREAD_CREATE_FAILED");
	return result;
}
