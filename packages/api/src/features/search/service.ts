import type { RoleSearchInput } from "./roles";
import { ORPCError } from "@orpc/client";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { aiProvidersService } from "../ai-providers/service";
import { runsService } from "../runs/service";
import { SEARCH_UNAVAILABLE } from "./errors";
import { isRoleSearchAvailable, ROLE_SEARCH } from "./procedure";

/** Queues a search over the roles waiting in New roles, on the connection as the user approved it. One at a time. */
export async function startRoleSearch(userId: string, input: RoleSearchInput) {
	if (!isRoleSearchAvailable()) throw new ORPCError("PRECONDITION_FAILED", { message: SEARCH_UNAVAILABLE });
	const provider = await aiProvidersService.getRunnableById({ userId, id: input.providerId });
	if (provider.id !== input.providerId || provider.recipientVersion !== input.recipientVersion)
		throw new ORPCError("CONFLICT", {
			message: "The AI connection changed. Refresh connections and select the recipient again.",
		});
	const { id } = await runsService.startRun({ userId, procedure: ROLE_SEARCH, input });
	return runsService.getRun(userId, id);
}

/** The account's newest search, whatever its state, or null before the first one. */
export async function latestRoleSearch(userId: string) {
	const r = tables.careerRun;
	const [run] = await db
		.select({ id: r.id })
		.from(r)
		.where(and(eq(r.userId, userId), eq(r.procedure, ROLE_SEARCH)))
		.orderBy(desc(r.createdAt), desc(r.id))
		.limit(1);
	return run ? runsService.getRun(userId, run.id) : null;
}
