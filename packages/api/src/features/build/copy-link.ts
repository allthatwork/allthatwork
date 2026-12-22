import type { LockRun } from "../runs/procedure";
import type { DbOrTx } from "@reactive-resume/db/client";
import { and, eq, ne } from "drizzle-orm";
import { application, careerRun, resume } from "@reactive-resume/db/schema";
import { stableId } from "@reactive-resume/utils/string";
import { activeApplications } from "../applications/access";
import { isLive } from "../documents/live";
import { StepFailed } from "../runs/procedure";
import { COPY_GONE, COPY_PUBLIC, RESUME_PACKAGE } from "./procedure";

export const jobLink = {
	id: application.id,
	resumeId: application.resumeId,
	status: application.status,
	sentResumeVersionId: application.sentResumeVersionId,
};

type Link = Pick<typeof application.$inferSelect, keyof typeof jobLink>;

/** The copy's id is fixed by the run alone, so a setup that starts again finds the copy it made whatever its base. */
export const copyIdOf = (runId: string) => stableId(`${RESUME_PACKAGE}:${runId}`);

/** Whether a build of the job that didn't complete made this copy. */
export async function leftByBuild(client: DbOrTx, userId: string, applicationId: string, copyId: string) {
	const runs = await client
		.select({ id: careerRun.id })
		.from(careerRun)
		.where(
			and(
				eq(careerRun.userId, userId),
				eq(careerRun.applicationId, applicationId),
				eq(careerRun.procedure, RESUME_PACKAGE),
				ne(careerRun.status, "completed"),
			),
		);
	return runs.some((run) => copyIdOf(run.id) === copyId);
}

/**
 * The linked resume a build leaves in place, linking its own copy only from the copy's side: one already sent, or,
 * past Saved, any but the copy an unfinished build of the job left behind. Null when the build links its copy instead.
 */
export async function protectedResumeId(client: DbOrTx, userId: string, job: Link) {
	if (!job.resumeId || job.sentResumeVersionId) return job.resumeId;
	if (job.status === "saved" || (await leftByBuild(client, userId, job.id, job.resumeId))) return null;
	return job.resumeId;
}

type Copy = { copyId: string; submittedId: string | null };

export async function matchesCopy(client: DbOrTx, userId: string, job: Link, { copyId, submittedId }: Copy) {
	return (
		job.resumeId === (submittedId ?? copyId) &&
		submittedId !== copyId &&
		(submittedId ? (await protectedResumeId(client, userId, job)) === submittedId : !job.sentResumeVersionId)
	);
}

/** Keep the owner, run, job, copy lock order for setup and every later edit. Creation locks the selection before inserting a new copy. */
export function lockCopy(lockRun: LockRun, applicationId: string | null, identity: Copy, creatingFor?: Link): LockRun {
	return async (tx, userId) => {
		const check = await lockRun(tx, userId);
		if (!applicationId) throw new StepFailed(COPY_GONE);
		const [job] = await tx
			.select(jobLink)
			.from(application)
			.where(and(eq(application.id, applicationId), activeApplications(userId)))
			.for("no key update");
		if (
			!job ||
			(creatingFor
				? job.resumeId !== creatingFor.resumeId || (await protectedResumeId(tx, userId, job)) !== identity.submittedId
				: !(await matchesCopy(tx, userId, job, identity)))
		)
			throw new StepFailed(COPY_GONE);
		if (creatingFor) return check;
		const [copy] = await tx
			.select({ applicationId: resume.applicationId, live: isLive(resume), isPublic: resume.isPublic })
			.from(resume)
			.where(and(eq(resume.id, identity.copyId), eq(resume.userId, userId)))
			.for("update");
		if (!copy?.live || copy.applicationId !== applicationId) throw new StepFailed(COPY_GONE);
		if (copy.isPublic) throw new StepFailed(COPY_PUBLIC);
		return check;
	};
}
