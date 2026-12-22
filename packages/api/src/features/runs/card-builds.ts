import type { ExpectedBuild } from "../../dto/application";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { TargetingBuildStatus } from "@reactive-resume/schema/applications/data";
import { ORPCError } from "@orpc/client";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import * as tables from "@reactive-resume/db/schema";
import { env } from "@reactive-resume/env/server";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { ACTIVE_RUN_STATUSES } from "@reactive-resume/schema/runs";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { serverProviderId } from "../ai-providers/identity";
import { CARD_FOR_RUN, resumeBuild, runnableProcedures } from "./resume-build";
import { cancelRunIn, retryRunIn, startRunIn } from "./service";

/** The refusal an outside agent gets when it claims a job this account builds itself. */
export const BUILT_IN_BUILDS_ON = "built-in-builds-on";
/** The refusal when a job already has a build run here. */
export const BUILD_RUN_ACTIVE = "build-run-active";
/** The refusal when built-in builds would start on a job an outside agent is building. */
export const BUILDING_OUTSIDE = "building-outside";

const claimRefused = () =>
	new ORPCError("CONFLICT", {
		message: `Built-in builds are on for this account, so ${APP_NAME} builds the jobs queued here and an outside agent can't claim one. To build with your own agent, turn off "${ASSISTANT_NAME} builds the jobs you queue" in Settings → AI → Resume builds, or save the career profile with builtInBuilds set to false.`,
		data: { reason: BUILT_IN_BUILDS_ON },
	});

const runActive = () =>
	new ORPCError("CONFLICT", {
		message: `A build is still running on this job here (${ASSISTANT_NAME} is building it). Cancel it from the job first: clear its build status.`,
		data: { reason: BUILD_RUN_ACTIVE },
	});

const buildingOutside = () =>
	new ORPCError("CONFLICT", {
		message:
			"An outside agent is building this job. Clear its build status to take it back from that agent, then queue it again.",
		data: { reason: BUILDING_OUTSIDE },
	});

/** A connection the account's AI features can use now: the server's own, or a tested one that is switched on. */
export async function hasUsableConnection(tx: DbOrTx, userId: string) {
	if (env.AI_PROVIDER && env.AI_MODEL) return true;
	const [usable] = await tx
		.select({ id: tables.aiProvider.id })
		.from(tables.aiProvider)
		.where(
			and(
				eq(tables.aiProvider.userId, userId),
				eq(tables.aiProvider.enabled, true),
				eq(tables.aiProvider.testStatus, "success"),
				ne(tables.aiProvider.id, serverProviderId(userId)),
			),
		)
		.limit(1);
	return Boolean(usable);
}

/** Whether the account has built-in builds switched on, read in the caller's transaction. */
async function builtInBuildsOn(tx: DbOrTx, userId: string) {
	const [row] = await tx
		.select({ data: tables.careerProfile.data })
		.from(tables.careerProfile)
		.where(eq(tables.careerProfile.userId, userId));
	return careerProfileDataSchema.parse(row?.data ?? {}).builtInBuilds;
}

/** The job's runs of the resume build: its active one (at most one), and its newest, any status. */
async function buildRuns(tx: DbOrTx, userId: string, applicationId: string, procedure: string) {
	const runs = await tx
		.select()
		.from(tables.careerRun)
		.where(
			and(
				eq(tables.careerRun.userId, userId),
				eq(tables.careerRun.applicationId, applicationId),
				eq(tables.careerRun.procedure, procedure),
			),
		)
		.orderBy(desc(tables.careerRun.createdAt), desc(tables.careerRun.id));
	return { active: runs.find((run) => isActive(run.status)) ?? null, newest: runs[0] ?? null };
}

const isActive = (status: string) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/**
 * Decides the build status a write to a job ends with, and starts, retries or cancels its build run to match, in the
 * caller's transaction (which has locked the account, so a run can't end while this decides):
 *
 * - With a build run active here, the job stays `building`; clearing it cancels the run; any other status is refused.
 * - `building` from outside is refused while built-in builds are on, and taken as given while they're off. A job that
 *   already reads `building` without a run here was claimed before, so saving it again is no claim.
 * - `build` with built-in builds on, a usable connection and a resume build marked: retries the last run when it failed,
 *   or starts a new one, and the job reads `building`; on a job an outside agent is building (it reads `building` with
 *   no run here) it is refused, so the job never has two builders. Otherwise it stays `build` and nothing starts.
 * - `build` with `expectedBuild` always starts a new run (Rebuild on a completed run, Start over on a failed one), and is
 *   refused unless that run is still the job's newest and the job still reads built or failed.
 * - Anything else is taken as given.
 *
 * "On" means switched on in the profile, with a usable connection and a procedure marked as the resume build, as the
 * switch shows it in Settings; otherwise the switch means nothing.
 */
export async function settleBuildStatus(
	tx: DbOrTx,
	input: {
		userId: string;
		applicationId: string;
		/** The job's build status before this write; null for a new job. */
		current: TargetingBuildStatus | null;
		requested: TargetingBuildStatus | null;
		expectedBuild?: ExpectedBuild | undefined;
	},
): Promise<{ status: TargetingBuildStatus | null; afterCommit?: (() => Promise<void>) | undefined }> {
	const { userId, applicationId, current, requested, expectedBuild } = input;
	const staleBuild = () =>
		new ORPCError("CONFLICT", { message: "The build changed. Check the latest build before starting a new one." });
	const procedure = resumeBuild();
	if (!procedure) {
		if (expectedBuild) throw staleBuild();
		return { status: requested };
	}
	// Cancel and claims look at the job's active run; Retry build at its newest, which alone can be retried.
	const { active, newest } = await buildRuns(tx, userId, applicationId, procedure.name);
	// A delayed Rebuild or Start over must never queue or retry a package the user did not review.
	if (
		expectedBuild &&
		(current !== CARD_FOR_RUN[expectedBuild.status] ||
			active ||
			newest?.id !== expectedBuild.runId ||
			newest.status !== expectedBuild.status)
	)
		throw staleBuild();
	if (active) {
		if (requested === null) {
			await cancelRunIn(tx, userId, active.id);
			return { status: null };
		}
		if (requested === "build" || requested === "building") {
			// Queuing a job being built again changes nothing; claiming it from outside is refused.
			if (requested === "building") throw runActive();
			return { status: "building" };
		}
		throw runActive();
	}
	if (requested !== "build" && requested !== "building") return { status: requested };
	// On as the screen shows it: switched on, with a connection to build with.
	const on = (await builtInBuildsOn(tx, userId)) && (await hasUsableConnection(tx, userId));
	if (requested === "building") {
		if (on && current !== "building") throw claimRefused();
		return { status: requested };
	}
	if (!on) {
		if (expectedBuild) throw staleBuild();
		return { status: requested };
	}
	if (current === "building") throw buildingOutside();
	// Retry build goes on where the run failed; Start over, and a job that moved on since (built, cleared), get a new run.
	if (!expectedBuild && newest?.status === "failed" && current === "failed") {
		const afterCommit = await retryRunIn(tx, userId, newest.id, runnableProcedures());
		return { status: "building", afterCommit };
	}
	await startRunIn(tx, { userId, procedure: procedure.name, applicationId }, runnableProcedures());
	return { status: "building" };
}

/**
 * Cancels the build runs of jobs going to Trash and clears their build status, so a restored job comes back not
 * queued and nothing starts. Jobs an outside agent builds keep their status.
 */
export async function cancelBuildsOf(tx: DbOrTx, userId: string, applicationIds: readonly string[]) {
	const procedure = resumeBuild();
	if (!procedure || !applicationIds.length) return;
	const active = await tx
		.select({ id: tables.careerRun.id })
		.from(tables.careerRun)
		.where(
			and(
				eq(tables.careerRun.userId, userId),
				eq(tables.careerRun.procedure, procedure.name),
				inArray(tables.careerRun.applicationId, [...applicationIds]),
				inArray(tables.careerRun.status, [...ACTIVE_RUN_STATUSES]),
			),
		);
	for (const run of active) await cancelRunIn(tx, userId, run.id);
}
