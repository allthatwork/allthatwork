import type { StepContext } from "../runs/procedure";
import type { FindOutput, ReadOutput, ScoreOutput, SetupOutput, ShortlistOutput, TermsOutput } from "./roles";
import * as tables from "@reactive-resume/db/schema";
import { readOlderRoleNotices, shownRoles } from "../career/jobs";
import { CAREER_URL } from "../career/notices";
import { careerService } from "../career/service";
import { ROLE_SEARCH } from "./procedure";
import { knownTerms, leftOut, pickedRoles, roleSearchRunInput, whileHeld } from "./roles";

/** Tells the user what the search found, once however often this step starts again. Nothing shown, nothing to say. */
async function notify(context: StepContext, ids: string[], failed: string[]) {
	const { userId, id: runId } = context.run;
	const picked = new Set(ids);
	const found = await shownRoles(userId);
	const count = found.roles.filter((role) => {
		const known = picked.has(role.id) && role.trackedApplicationId === null && knownTerms(role);
		return known && known.status === "scored" && known.runId === runId;
	}).length;
	if (!count) return;
	const out = found.leftOut.filter(({ row }) => picked.has(row.id)).length;
	const more = { ...(failed.length ? { failed } : {}), ...(out ? { leftOut: out } : {}) };
	// A scheduled search's notice has its job's id, which is how the schedule's email finds it.
	const key = roleSearchRunInput.parse(context.run.input).jobId ?? `${ROLE_SEARCH}:${runId}`;
	await whileHeld(context, async (tx) => {
		const [written] = await tx
			.insert(tables.careerNotification)
			.values({
				userId,
				key,
				notice: { type: "opportunities", count, query: "", source: ROLE_SEARCH, ...more },
				url: CAREER_URL,
			})
			.onConflictDoNothing()
			.returning({ id: tables.careerNotification.id });
		if (written) await readOlderRoleNotices(tx, userId, key);
	});
}

/** Counts what the search did. The dealbreakers are the ones set now; changing them later needs no new search. */
export async function finish(context: StepContext) {
	const { run, inputs } = context;
	const { lookedFrom } = inputs.setup as SetupOutput;
	const { lookedAt, failed } = inputs.find as FindOutput;
	const { missed } = inputs.shortlist as ShortlistOutput;
	const { roles, closed, notOne, known, unread } = inputs.read as ReadOutput;
	const terms = inputs.terms as TermsOutput;
	const score = inputs.score as ScoreOutput;
	const ids = roles.map((role) => role.id);
	const [preferences, rows] = await Promise.all([careerService.profile(run.userId), pickedRoles(run.userId, ids)]);
	const good = rows.filter((role) => {
		const own = knownTerms(role);
		return own?.runId === run.id && own.score !== undefined && own.score >= preferences.minRoleScore;
	});
	await notify(context, ids, failed);
	return {
		output: {
			/** Where the next search starts. With titles nobody looked at, it starts where this one did. */
			lookedFrom: missed ? lookedFrom : lookedAt,
			read: roles.length + closed + notOne + known + unread,
			closed,
			terms: terms.read + (terms.kept ?? 0),
			leftOut: rows.filter((role) => leftOut(role, preferences)).length,
			scored: score.scored,
			/** Scored at `minRoleScore` or above. */
			good: good.length,
			failed: unread + terms.failed + score.failed,
			/** Not asked before the search ended at its provider's limit. */
			left: terms.left + score.left,
		},
	};
}
