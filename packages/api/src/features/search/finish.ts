import type { StepContext } from "../runs/procedure";
import type { ReadOutput, ScoreOutput, TermsOutput } from "./roles";
import { careerService } from "../career/service";
import { knownTerms, leftOut, pickedRoles } from "./roles";

/** Counts what the search did. The dealbreakers are the ones set now; changing them later needs no new search. */
export async function finish({ run, inputs }: StepContext) {
	const { roles, closed } = inputs.read as ReadOutput;
	const terms = inputs.terms as TermsOutput;
	const score = inputs.score as ScoreOutput;
	const [preferences, rows] = await Promise.all([
		careerService.profile(run.userId),
		pickedRoles(
			run.userId,
			roles.map((role) => role.id),
		),
	]);
	const good = rows.filter((role) => {
		const known = knownTerms(role);
		return known?.runId === run.id && known.score !== undefined && known.score >= preferences.minRoleScore;
	});
	return {
		output: {
			read: roles.length + closed,
			closed,
			terms: terms.read + (terms.kept ?? 0),
			leftOut: rows.filter((role) => leftOut(role, preferences)).length,
			scored: score.scored,
			/** Scored at `minRoleScore` or above. */
			good: good.length,
			failed: terms.failed + score.failed,
			/** Not asked before the search ended at its provider's limit. */
			left: terms.left + score.left,
		},
	};
}
