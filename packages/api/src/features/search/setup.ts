import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./roles";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { careerService, hasFitEvidence } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { searchScope } from "../web-access/regions";
import { NO_KNOWLEDGE, NO_TARGET_ROLES } from "./errors";
import { SEARCH_FIRST_LOOK_MS } from "./limits";
import { ROLE_SEARCH } from "./procedure";

/** Where the completed searches got to: each looked at every board posting up to the `lookedFrom` it ended with. */
async function lastLook(userId: string) {
	const [run, step] = [tables.careerRun, tables.careerRunStep];
	const [last] = await db
		.select({ lookedFrom: sql<string | null>`max(${step.output}->>'lookedFrom')` })
		.from(run)
		.innerJoin(step, eq(step.runId, run.id))
		.where(
			and(eq(run.userId, userId), eq(run.procedure, ROLE_SEARCH), eq(run.status, "completed"), eq(step.key, "finish")),
		);
	return last?.lookedFrom ?? new Date(Date.now() - SEARCH_FIRST_LOOK_MS).toISOString();
}

/** Takes what the search looks for as it is now, so a change made while it runs doesn't split it. */
export async function setup({ run: { userId } }: StepContext): Promise<{ output: SetupOutput }> {
	const [knowledge, { regions }, lookedFrom] = await Promise.all([
		careerService.context({ userId }),
		searchScope(userId),
		lastLook(userId),
	]);
	if (!hasFitEvidence(knowledge)) throw new StepFailed(NO_KNOWLEDGE);
	const { targetRoles, locations, excludeTitles } = knowledge.profile;
	if (!targetRoles.length) throw new StepFailed(NO_TARGET_ROLES);
	return { output: { targetRoles, locations, excludeTitles, regions, lookedFrom } };
}
