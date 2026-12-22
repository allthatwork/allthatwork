import type { StepContext } from "../runs/procedure";
import type { Role, SetupOutput } from "./roles";
import type { CareerProfileData } from "@reactive-resume/schema/career";
import { shownRoles } from "../career/jobs";
import { careerService, hasFitEvidence } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { NO_KNOWLEDGE } from "./errors";
import { ROLE_TRIES } from "./limits";
import { leftOut, roleSearchInput, textHash } from "./roles";

/**
 * A role is read and scored once, again when its text changes, and again after a failure, up to `ROLE_TRIES` searches.
 * One that a dealbreaker left out waits until it passes them. One without a text has nothing to score.
 */
function isWaiting(role: Role, preferences: CareerProfileData) {
	const { assessment, description } = role;
	if (!assessment || assessment.textHash !== textHash(description)) return true;
	if (assessment.status === "scored" || assessment.tries >= ROLE_TRIES) return false;
	return !assessment.terms || (description.trim() !== "" && !leftOut(role, preferences));
}

/** Picks the roles to read and score, the newest finds first, from the ones New roles shows. */
export async function setup({ run }: StepContext): Promise<{ output: SetupOutput }> {
	const { postings } = roleSearchInput.parse(run.input);
	if (!hasFitEvidence(await careerService.context({ userId: run.userId }))) throw new StepFailed(NO_KNOWLEDGE);
	const { roles, profile } = await shownRoles(run.userId);
	const waiting = roles
		.filter((role) => role.trackedApplicationId === null && isWaiting(role, profile))
		.sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
	return { output: { roles: waiting.slice(0, postings).map((role) => role.id) } };
}
