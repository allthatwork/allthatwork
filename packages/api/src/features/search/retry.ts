import type { DbOrTx } from "@reactive-resume/db/client";
import { and, desc, eq } from "drizzle-orm";
import { careerRun } from "@reactive-resume/db/schema";
import { CONNECTION_CHANGED, SEARCH_CHANGED } from "./errors";
import { ROLE_SEARCH } from "./procedure";

type Search = Pick<typeof careerRun.$inferSelect, "id" | "userId" | "error">;

/** The account's newest AI search when it is newer than this one, else null. A retry of the older one would go on from titles and settings long past. */
export async function newerSearch(tx: DbOrTx, { id, userId }: Pick<Search, "id" | "userId">) {
	const [newest] = await tx
		.select({ id: careerRun.id, status: careerRun.status })
		.from(careerRun)
		.where(and(eq(careerRun.userId, userId), eq(careerRun.procedure, ROLE_SEARCH)))
		.orderBy(desc(careerRun.createdAt), desc(careerRun.id))
		.limit(1);
	return newest && newest.id !== id ? newest : null;
}

/** Whether Retry can help a failed AI search. A changed connection or search needs a new one, as its message says. */
export const canRetrySearch = async (tx: DbOrTx, run: Search) =>
	run.error !== CONNECTION_CHANGED && run.error !== SEARCH_CHANGED && !(await newerSearch(tx, run));
