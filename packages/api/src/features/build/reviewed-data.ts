import type { SetupOutput } from "./draft";
import type { NoteOutputs } from "./note";
import type { Skipped } from "./triage";
import type { Draft } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { parseStoredResumeData, parseWritableResumeData } from "../resume/resume-data-validation";
import { sameOutput } from "../runs/procedure";
import { checkReviewedBullets, hasRelocatedBullet } from "./visible-bullets";

export const isSkipped = (output: unknown): output is Skipped =>
	typeof output === "object" && output !== null && "skipped" in output;

/** Use the same write-time normalization for the staged document and for the original copy comparison. */
export function fittedData(setup: SetupOutput, draft: Draft, metadata: ResumeData["metadata"]) {
	// A run set up before the order was saved wrote, measured and reviewed its copy in the base's.
	const projectOrder = setup.projectOrder ?? "base";
	return parseWritableResumeData({ ...applyDraft(setup.base, draft, { projectOrder }), metadata });
}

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

/** Both publication and historical links must identify the same document, even if a rebuild reuses its ID. */
export function matchesReviewedData(data: unknown, outputs: NoteOutputs) {
	return sameOutput(parseStoredResumeData(data), reviewedData(outputs));
}
