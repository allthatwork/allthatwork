import type { StepContext } from "../runs/procedure";
import type { NoteOutputs } from "./note";
import type { DbOrTx } from "@reactive-resume/db/client";
import { and, eq } from "drizzle-orm";
import { application, careerProfile, resume } from "@reactive-resume/db/schema";
import { activeApplications } from "../applications/access";
import { isLive } from "../documents/live";
import { matchesCopy, jobLink } from "./copy-link";
import { LANES_CHANGED } from "./errors";
import { deliveryError, earlierNotes } from "./finish";
import { COPY_GONE, COPY_PUBLIC } from "./procedure";
import { PDF_CHANGED } from "./reviewed-copy";
import { matchesReviewedData } from "./reviewed-data";

/** Also runs after takeover when finish committed but the previous worker never released the run. */
export async function completionError(tx: DbOrTx, run: StepContext["run"], saved: ReadonlyMap<string, unknown>) {
	const outputs = Object.fromEntries(saved) as NoteOutputs;
	const copyId = outputs.setup?.copyId;
	if (!run.applicationId || !copyId) return COPY_GONE;
	const [job] = await tx
		.select({
			...jobLink,
			targetingPrimaryLane: application.targetingPrimaryLane,
			targetingSecondaryLane: application.targetingSecondaryLane,
			targetingNotes: application.targetingNotes,
			targetingReviews: application.targetingReviews,
		})
		.from(application)
		.where(and(eq(application.id, run.applicationId), activeApplications(run.userId)))
		.for("no key update");
	if (!job || !(await matchesCopy(tx, run.userId, job, outputs.setup))) return COPY_GONE;
	const [copy] = await tx
		.select({ data: resume.data, isPublic: resume.isPublic })
		.from(resume)
		.where(and(eq(resume.id, copyId), eq(resume.userId, run.userId), eq(resume.applicationId, job.id), isLive(resume)))
		.for("update");
	if (!copy) return COPY_GONE;
	if (copy.isPublic) return COPY_PUBLIC;
	const [profile] = await tx
		.select({ data: careerProfile.data })
		.from(careerProfile)
		.where(eq(careerProfile.userId, run.userId));
	try {
		if (!matchesReviewedData(copy.data, outputs)) return PDF_CHANGED;
		const original = outputs.setup.originalLanes;
		const { primaryLane, secondaryLane } = outputs.draft.targeting;
		const lanes = profile?.data.lanes ?? [];
		if (
			(original &&
				((job.targetingPrimaryLane !== original.primary && job.targetingPrimaryLane !== primaryLane) ||
					(job.targetingSecondaryLane !== original.secondary && job.targetingSecondaryLane !== secondaryLane))) ||
			[primaryLane, secondaryLane].some((name) => name && !lanes.includes(name))
		)
			return LANES_CHANGED;
		return deliveryError(saved, { ...job, targetingNotes: await earlierNotes(tx, run.id, job.targetingNotes) });
	} catch {
		// Malformed or obsolete saved data cannot be fixed by reclaiming this already finished set of steps.
		return PDF_CHANGED;
	}
}
