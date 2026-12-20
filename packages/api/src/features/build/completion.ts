import type { StepContext } from "../runs/procedure";
import type { NoteOutputs } from "./note";
import type { DbOrTx } from "@reactive-resume/db/client";
import { and, eq } from "drizzle-orm";
import { application, resume } from "@reactive-resume/db/schema";
import { activeApplications } from "../applications/access";
import { isLive } from "../documents/live";
import { parseStoredResumeData } from "../resume/resume-data-validation";
import { sameOutput } from "../runs/procedure";
import { fittedData } from "./fit";
import { COPY_GONE } from "./procedure";
import { PDF_CHANGED } from "./reviewed-copy";
import { isSkipped } from "./triage";
import { checkReviewedBullets, hasRelocatedBullet } from "./visible-bullets";

/** The step already rendered and verified the PDF. Reconstruct its exact input without rendering under lock. */
function reviewedData(outputs: NoteOutputs) {
	const { setup, fit_editor: original, review_1: first, triage_1: triage, fit_triage: fit, review_2: second } = outputs;
	if (!original?.metadata || !first?.sha256 || first.sha256 !== original.sha256 || !triage || !second) return null;
	if (isSkipped(triage) || triage.changed === false) {
		return isSkipped(second) ? fittedData(setup, original.draft, original.metadata) : null;
	}
	if (!fit || isSkipped(fit) || !fit.candidate || isSkipped(second) || !second.sha256 || second.sha256 !== fit.sha256)
		return null;
	// A completed review from an older worker needs evidence at both ends if an id moved.
	if (hasRelocatedBullet(original.draft, fit.draft)) {
		checkReviewedBullets(original, fit, triage.edits, first.visibleBulletIds, second.visibleBulletIds ?? []);
	}
	return sameOutput(fit.candidate, fittedData(setup, fit.draft, original.metadata)) ? fit.candidate : null;
}

/** Also runs after takeover when review_2 committed but the previous worker never released the run. */
export async function completionError(tx: DbOrTx, run: StepContext["run"], saved: ReadonlyMap<string, unknown>) {
	const outputs = Object.fromEntries(saved) as NoteOutputs;
	const copyId = outputs.setup?.copyId;
	if (!run.applicationId || !copyId) return COPY_GONE;
	const [job] = await tx
		.select({ id: application.id })
		.from(application)
		.where(and(eq(application.id, run.applicationId), activeApplications(run.userId)))
		.for("no key update");
	if (!job) return COPY_GONE;
	const [copy] = await tx
		.select({ data: resume.data })
		.from(resume)
		.where(and(eq(resume.id, copyId), eq(resume.userId, run.userId), eq(resume.applicationId, job.id), isLive(resume)))
		.for("update");
	if (!copy) return COPY_GONE;
	try {
		return sameOutput(parseStoredResumeData(copy.data), reviewedData(outputs)) ? null : PDF_CHANGED;
	} catch {
		// Malformed or obsolete saved data cannot be fixed by reclaiming this already finished set of steps.
		return PDF_CHANGED;
	}
}
