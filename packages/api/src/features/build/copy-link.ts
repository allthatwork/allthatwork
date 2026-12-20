import type { LockRun } from "../runs/procedure";
import { and, eq } from "drizzle-orm";
import { application, resume } from "@reactive-resume/db/schema";
import { activeApplications } from "../applications/access";
import { isLive } from "../documents/live";
import { StepFailed } from "../runs/procedure";
import { COPY_GONE, COPY_PUBLIC } from "./procedure";

export const jobLink = {
	resumeId: application.resumeId,
	status: application.status,
	sentResumeVersionId: application.sentResumeVersionId,
};

type Link = Pick<typeof application.$inferSelect, keyof typeof jobLink>;

// copyForJob leaves an existing submitted document in place and links the new working copy from its own side.
export const protectedResumeId = (job: Link) =>
	job.sentResumeVersionId || job.status !== "saved" ? job.resumeId : null;

type Copy = { copyId: string; submittedId: string | null };

export function matchesCopy(job: Link, { copyId, submittedId }: Copy) {
	return (
		job.resumeId === (submittedId ?? copyId) &&
		submittedId !== copyId &&
		(submittedId ? protectedResumeId(job) === submittedId : !job.sentResumeVersionId)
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
				? job.resumeId !== creatingFor.resumeId || protectedResumeId(job) !== identity.submittedId
				: !matchesCopy(job, identity))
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
