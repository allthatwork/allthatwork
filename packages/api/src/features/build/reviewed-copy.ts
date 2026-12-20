import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { ORPCError } from "@orpc/client";
import { env } from "@reactive-resume/env/server";
import { measureRenderedResume } from "../resume/measure";
import { resumeService } from "../resume/service";
import { sameOutput, StepFailed } from "../runs/procedure";
import { lockCopy } from "./copy-link";
import { COPY_LOCKED } from "./fit";
import { COPY_GONE, COPY_PUBLIC } from "./procedure";
import { fittedData } from "./reviewed-data";

type Context = Pick<StepContext, "run" | "signal">;
export const PDF_CHANGED =
	"The resume copy is no longer the one the build fitted: it was changed after the fit step, so the reviewers would read another PDF. Start a new build to review the copy as it is now.";

function copyError(error: unknown): never {
	if (error instanceof ORPCError) {
		if (error.code === "NOT_FOUND") throw new StepFailed(COPY_GONE);
		if (error.code === "RESUME_LOCKED") throw new StepFailed(COPY_LOCKED);
		if (error.code === "RESUME_VERSION_CONFLICT") throw new StepFailed(PDF_CHANGED);
	}
	throw error;
}

export async function readLinkedCopy({ run }: Context, setup: SetupOutput) {
	const copy = await resumeService.getById({ id: setup.copyId, userId: run.userId, liveOnly: true }).catch(copyError);
	if (copy.applicationId !== run.applicationId) throw new StepFailed(COPY_GONE);
	if (copy.isPublic) throw new StepFailed(COPY_PUBLIC);
	return copy;
}

export function renderCopy({ signal }: Context, setup: SetupOutput, data: ResumeData) {
	return measureRenderedResume({
		data,
		targetPages: setup.pageTarget,
		minLastPageFill: setup.resumeRules.lastPageFill,
		uploadOrigin: env.APP_URL,
		signal,
	});
}

/** Check the stored document through the same renderer, including on both paths that skip round two. */
export async function verifyReviewedCopy(context: Context, setup: SetupOutput, expected: ResumeData, sha256: string) {
	const copy = await readLinkedCopy(context, setup);
	if (!sameOutput(copy.data, expected) || (await renderCopy(context, setup, copy.data)).sha256 !== sha256)
		throw new StepFailed(PDF_CHANGED);
	// Rendering can take long enough for another save to land.
	const current = await readLinkedCopy(context, setup);
	if (!sameOutput(current.data, expected)) throw new StepFailed(PDF_CHANGED);
	return current.updatedAt.toISOString();
}

/** The staged fit is saved on the step. Only a successful review may put it on the linked copy. */
export async function publishReviewedCopy(
	context: Context & Pick<StepContext, "lockRun">,
	setup: SetupOutput,
	first: FitOutput,
	fit: FitOutput,
	originalRevision: string | undefined,
) {
	const { candidate } = fit;
	if (!candidate) throw new StepFailed(PDF_CHANGED);
	const copy = await readLinkedCopy(context, setup);
	// A dead worker may have committed the write but lost the step result. Require both the exact
	// reviewed data and its sources, so a retry never writes again or overwrites a later edit.
	const published =
		sameOutput(copy.data, candidate) && fit.operationIds.every((id) => copy.aiOperationIds.includes(id));
	if (!published) {
		// A user may have restored the entire original document after the first publish.
		if (
			copy.updatedAt.toISOString() !== originalRevision ||
			!sameOutput(copy.data, fittedData(setup, first.draft, first.metadata))
		)
			throw new StepFailed(PDF_CHANGED);
		// A picture or font may have changed while the reviewers were answering. Render outside the write transaction.
		if ((await renderCopy(context, setup, candidate)).sha256 !== fit.sha256) throw new StepFailed(PDF_CHANGED);
		context.signal.throwIfAborted();
		if (!context.lockRun) throw new Error("Publishing requires a claimed run.");
		await resumeService
			.update({
				lockRun: lockCopy(context.lockRun, context.run.applicationId, setup),
				id: setup.copyId,
				userId: context.run.userId,
				data: candidate,
				expectedUpdatedAt: copy.updatedAt,
				expectedContent: { data: copy.data, aiOperationIds: copy.aiOperationIds, applicationId: copy.applicationId },
				aiOperationIds: [...new Set([...copy.aiOperationIds, ...fit.operationIds])],
				proposalSafety: "v1",
				sessionId: `build-${context.run.id}`,
			})
			.catch(copyError);
	}
	await verifyReviewedCopy(context, setup, candidate, fit.sha256);
}
