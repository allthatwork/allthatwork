import type { StepContext } from "../runs/procedure";
import type { ReadOutput, TermsOutput } from "./roles";
import { careerService } from "../career/service";
import { checkDealbreakers } from "./dealbreakers";
import { pickedRoles } from "./roles";

/** Counts what the search did. The dealbreakers are the ones set now; changing them later needs no new search. */
export async function finish({ run, inputs }: StepContext) {
	const { roles, closed } = inputs.read as ReadOutput;
	const terms = inputs.terms as TermsOutput;
	const [preferences, rows] = await Promise.all([
		careerService.profile(run.userId),
		pickedRoles(
			run.userId,
			roles.map((role) => role.id),
		),
	]);
	const leftOut = rows.filter(
		({ assessment, url }) =>
			assessment?.runId === run.id &&
			assessment.terms &&
			checkDealbreakers({ terms: assessment.terms, url, preferences }).failed.length > 0,
	);
	return {
		output: {
			read: roles.length + closed,
			closed,
			terms: terms.read,
			leftOut: leftOut.length,
			failed: terms.failed,
			/** Not asked before the search ended at its provider's limit. */
			left: terms.left,
		},
	};
}
