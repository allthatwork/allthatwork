import type { Build } from "./queries";
import type { TargetingReview } from "@reactive-resume/schema/applications/data";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { targetingReviewSchema } from "@reactive-resume/schema/applications/data";
import { useBuildScope } from "./queries";
import { client } from "@/libs/orpc/client";

const finished = z.object({ targetingReviews: z.array(targetingReviewSchema) });

export const lastRound = (reviews: readonly TargetingReview[]) => {
	const round = Math.max(...reviews.map((review) => review.round));
	return reviews.filter((review) => review.round === round);
};
/** A round's answers without its number, which delivery can move on past reviews saved during the build. */
const answers = (round: readonly TargetingReview[]) =>
	JSON.stringify(
		round.map(({ reviewer, model, status, fit, verdict, reason }) => [reviewer, model, status, fit, verdict, reason]),
	);

/** Which of the build's own rounds the job's last saved one is, or null when this build didn't save it. */
export function roundOfBuild(run: Pick<Build, "steps">, reviews: readonly TargetingReview[]) {
	const output = run.steps.find((step) => step.key === "finish" && step.status === "done")?.output;
	const own = finished.safeParse(output).data?.targetingReviews ?? [];
	if (!own.length || !reviews.length || answers(lastRound(own)) !== answers(lastRound(reviews))) return null;
	return new Set(own.map((review) => review.round)).size;
}

/**
 * The number to show for a job's last review round. The saved rounds count every build of the job; a build's own steps
 * count from 1, so its rounds are shown as they are there. The saved number stays when no build here is known to have
 * saved that round, such as another agent's reviews. Null while that is being read.
 */
export function useReviewRound(applicationId: string, reviews: readonly TargetingReview[]) {
	const { accountId, generation } = useBuildScope();
	const saved = Math.max(...reviews.map((review) => review.round));
	const query = useQuery({
		// Starts as the latest build's key does, so the same refreshes reach it.
		queryKey: ["builds", generation, "latest", applicationId, "finished", saved],
		enabled: !!accountId,
		queryFn: async ({ signal }) => {
			const options = { signal, context: { accountId } };
			const runs = await client.runs.forApplication({ applicationId }, options);
			// A newer build that is still going or that failed saved no reviews.
			const last = runs.find((run) => run.procedure === "resume-package" && run.status === "completed");
			return last ? client.runs.get({ id: last.id }, options) : null;
		},
		retry: false,
	});
	if (query.isLoading) return null;
	return (query.data && roundOfBuild(query.data, reviews)) ?? saved;
}
