import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./roles";
import type { RoleAssessment } from "@reactive-resume/schema/role-search";
import { shownRoles } from "../career/jobs";
import { ROLE_TRIES } from "./limits";
import { roleSearchInput, textHash } from "./roles";

/** A role is read once, again when its text changes, and again after a failed reading, up to `ROLE_TRIES` searches. */
const needsReading = (assessment: RoleAssessment | null, description: string) =>
	!assessment ||
	assessment.textHash !== textHash(description) ||
	(assessment.status === "failed" && assessment.tries < ROLE_TRIES);

/** Picks the roles to read, the newest finds first, from the ones New roles shows. */
export async function setup({ run }: StepContext): Promise<{ output: SetupOutput }> {
	const { postings } = roleSearchInput.parse(run.input);
	const { roles } = await shownRoles(run.userId);
	const waiting = roles
		.filter((role) => role.trackedApplicationId === null && needsReading(role.assessment, role.description))
		.sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
	return { output: { roles: waiting.slice(0, postings).map((role) => role.id) } };
}
