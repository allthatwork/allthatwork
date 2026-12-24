import type { LockRun } from "../runs/procedure";
import type { DbOrTx } from "@reactive-resume/db/client";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { application, careerRun, careerRunStep, feedbackLink, resume, resumeVersion } from "@reactive-resume/db/schema";
import { stableId } from "@reactive-resume/utils/string";
import { activeApplications } from "../applications/access";
import { isLive } from "../documents/live";
import { isDatedAs } from "../resume/version-history";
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

/** The editing session a build's writes to its copy are kept under in the copy's history. */
export const buildSession = (runId: string) => `build-${runId}`;

/** The job's builds, newest first, each with the copy its finished setup saved. */
const buildsOf = (client: DbOrTx, userId: string, applicationId: string) =>
	client
		.select({
			id: careerRun.id,
			completed: sql<boolean>`${careerRun.status} = 'completed'`,
			copyId: sql<string | null>`${careerRunStep.output}->>'copyId'`,
		})
		.from(careerRun)
		.leftJoin(careerRunStep, and(eq(careerRunStep.runId, careerRun.id), eq(careerRunStep.key, "setup")))
		.where(
			and(
				eq(careerRun.userId, userId),
				eq(careerRun.applicationId, applicationId),
				eq(careerRun.procedure, RESUME_PACKAGE),
			),
		)
		.orderBy(desc(careerRun.createdAt), desc(careerRun.id));
type Builds = Awaited<ReturnType<typeof buildsOf>>;

/** A copy made by a build that didn't complete, and that no later build took over and finished. */
const isLeft = (builds: Builds, copyId: string) =>
	builds.some((build) => !build.completed && copyIdOf(build.id) === copyId) &&
	!builds.some((build) => build.completed && build.copyId === copyId);

/** Whether builds of the job that didn't complete left this copy: none of them delivered it. */
export const leftByBuild = async (client: DbOrTx, userId: string, applicationId: string, copyId: string) =>
	isLeft(await buildsOf(client, userId, applicationId), copyId);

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

/**
 * Whether a copy is still as unfinished builds of the job left it, so a new build may write over it. Any doubt is a no.
 *
 * The evidence is the copy's revision, which every change to a resume moves (content, name, tags, length, lock, sharing,
 * Trash and back). A build's write saves its version in the same transaction, dated exactly as the revision it leaves,
 * and a new copy's revision is the moment it was made. A write over anything else is dated so that it never matches
 * again (`writeBuildVersion`), so a change before a retry counts too. So the newest version must be dated as the copy and
 * hold its content, and every version must be a build's. A copy from before builds dated their writes never matches.
 */
export async function isBuildsOwn(client: DbOrTx, userId: string, applicationId: string, copyId: string) {
	const builds = await buildsOf(client, userId, applicationId);
	if (!isLeft(builds, copyId)) return false;
	const versions = await client
		.select({
			kind: resumeVersion.kind,
			sessionId: resumeVersion.sessionId,
			createdAt: resumeVersion.createdAt,
			sameContent: sql<boolean>`${resumeVersion.data} = ${resume.data}`,
			revision: { createdAt: resume.createdAt, updatedAt: resume.updatedAt },
		})
		.from(resumeVersion)
		.innerJoin(resume, eq(resume.id, resumeVersion.resumeId))
		.where(
			and(
				eq(resume.id, copyId),
				eq(resume.userId, userId),
				eq(resume.applicationId, applicationId),
				eq(resume.isPublic, false),
				eq(resume.isLocked, false),
				isLive(resume),
			),
		)
		.orderBy(desc(resumeVersion.createdAt));
	const [newest] = versions;
	if (!newest?.sameContent) return false;
	const sessions = new Set(builds.map((build) => buildSession(build.id)));
	if (
		!versions.every(
			({ kind, sessionId }) => kind === "created" || (kind === "auto" && !!sessionId && sessions.has(sessionId)),
		)
	)
		return false;
	if (!isDatedAs(newest, newest.revision)) return false;
	// Used elsewhere: linked to another job, or sent to someone to read.
	const [linked] = await client
		.select({ id: application.id })
		.from(application)
		.where(and(eq(application.resumeId, copyId), ne(application.id, applicationId)))
		.limit(1);
	const [shared] = await client
		.select({ id: feedbackLink.id })
		.from(feedbackLink)
		.where(eq(feedbackLink.resumeId, copyId))
		.limit(1);
	return !linked && !shared;
}

/** The newest copy an unfinished build of the job left that is still its own, or null. Checked again under lock. */
export async function ownLeftover(client: DbOrTx, userId: string, job: Link, submittedId: string | null) {
	for (const { id } of await buildsOf(client, userId, job.id)) {
		const copyId = copyIdOf(id);
		if (
			(await matchesCopy(client, userId, job, { copyId, submittedId })) &&
			(await isBuildsOwn(client, userId, job.id, copyId))
		)
			return copyId;
	}
	return null;
}
