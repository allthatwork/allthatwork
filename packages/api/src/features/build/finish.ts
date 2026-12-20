import type { Procedure } from "../runs/procedure";
import type { NoteOutputs } from "./note";
import type { TargetingReview } from "@reactive-resume/schema/applications/data";
import { and, eq } from "drizzle-orm";
import { application, careerNotification } from "@reactive-resume/db/schema";
import { applicationDto, MAX_APPLICATION_TARGETING_NOTES_CHARS } from "../../dto/application";
import { applicationService } from "../applications/service";
import { documentsService } from "../documents/service";
import { sameOutput } from "../runs/procedure";
import { composeTargetingNote } from "./note";
import { isSkipped, unchanged } from "./triage";

const targetingSchema = applicationDto.getById.output.pick({
	targetingReviews: true,
	targetingNotes: true,
	targetingPrimaryLane: true,
	targetingSecondaryLane: true,
});
type History = Pick<typeof application.$inferSelect, "targetingReviews" | "targetingNotes">;

function prepare(outputs: NoteOutputs, after = 0) {
	const { draft, review_1: first, review_2: second } = outputs;
	if (!first || !second) throw new Error("The build has no final review.");
	// An outside write can add rounds while the models work. Number both the tables and the rows from the live history.
	const round = Math.max(first.round, after + 1);
	const review_1 = { ...first, round };
	const review_2 = !isSkipped(second)
		? { ...second, round: round + 1 }
		: second.skipped === unchanged(first.round)
			? { skipped: unchanged(round) }
			: second;
	const rounds = isSkipped(review_2) ? [review_1] : [review_1, review_2];
	const targetingReviews = rounds.flatMap((review) =>
		review.reviewers.map((row): TargetingReview => ({
			round: review.round,
			reviewer: row.letter,
			model: row.answeredModel ?? row.model,
			independent: row.independent,
			status: row.status === "ran" ? "ran" : "skipped",
			fit: row.fit,
			verdict: row.verdict ?? "",
			reason: row.reason,
		})),
	);
	return {
		targetingReviews,
		targetingNotes: composeTargetingNote({ ...outputs, review_1, review_2 }),
		targetingPrimaryLane: draft.targeting.primaryLane,
		targetingSecondaryLane: draft.targeting.secondaryLane,
	};
}

export function finish(inputs: Record<string, unknown>) {
	return { output: prepare(inputs as NoteOutputs) };
}

const withHistory = (note: string, previous: string | null) => (previous ? `${note}\n\n---\n\n${previous}` : note);

function merged(saved: ReadonlyMap<string, unknown>, job: History) {
	const prior = Math.max(0, ...job.targetingReviews.map((row) => row.round));
	const result = saved.get("finish") as ReturnType<typeof prepare>;
	const fresh = result.targetingReviews.some((row) => row.round <= prior)
		? prepare(Object.fromEntries(saved) as NoteOutputs, prior)
		: result;
	return {
		...fresh,
		targetingReviews: [...job.targetingReviews, ...fresh.targetingReviews],
		targetingNotes: withHistory(fresh.targetingNotes, job.targetingNotes),
	};
}

/** Check the saved finish and API limits against the locked job before publishing anything. */
export function deliveryError(saved: ReadonlyMap<string, unknown>, job: History) {
	if (!sameOutput(saved.get("finish"), prepare(Object.fromEntries(saved) as NoteOutputs)))
		return "The saved package no longer matches its reviews.";
	if (!targetingSchema.safeParse(merged(saved, job)).success)
		return "The package and earlier results do not fit on this application. Check the targeting note and reviews.";
	return null;
}

export const publish: NonNullable<Procedure["onEnd"]> = async (tx, run, end) => {
	const { userId, applicationId } = run;
	const [job] = await tx
		.select({
			company: application.company,
			role: application.role,
			targetingNotes: application.targetingNotes,
			targetingReviews: application.targetingReviews,
		})
		.from(application)
		.where(and(eq(application.userId, userId), eq(application.id, applicationId)))
		.for("no key update");
	if (!job) throw new Error("The build's application is missing.");
	const { company, role } = job;
	const outputs = Object.fromEntries(end.outputs) as NoteOutputs;
	const reason = (end.error || "The build failed.").replace(/[\r\n]+/g, " ");
	const done = end.status === "completed";
	await tx.insert(careerNotification).values({
		userId,
		applicationId,
		key: `build:${run.id}:${run.attempts}`,
		notice: done ? { type: "build-done", company, role } : { type: "build-failed", company, role, reason },
		url: `/dashboard/applications/${encodeURIComponent(applicationId)}`,
	});
	if (done) {
		// Setup already linked this copy. The guard locked that link and rejected any later unlink or edit.
		const notify = await documentsService.setLocked(
			{ type: "resume", id: outputs.setup.copyId, userId, isLocked: true },
			tx,
		);
		await applicationService.writeBuildResult(tx, userId, applicationId, {
			...merged(end.outputs, job),
			targetingBuildStatus: "built",
		});
		return notify;
	}
	// The failure status and notification must survive even a database error writing the diagnostic note.
	try {
		await tx.transaction(async (savepoint) => {
			const warning = "The resume made for this job holds the build's last try and wasn't reviewed in full.";
			const header = `${reason}\n${warning}`;
			const note = outputs.setup && outputs.draft ? `${header}\n\n${composeTargetingNote(outputs)}` : header;
			if (job.targetingNotes === note || job.targetingNotes?.startsWith(note + "\n\n---\n\n")) return;
			const full = withHistory(note, job.targetingNotes);
			const targetingNotes =
				full.length <= MAX_APPLICATION_TARGETING_NOTES_CHARS ? full : withHistory(header, job.targetingNotes);
			if (targetingNotes.length > MAX_APPLICATION_TARGETING_NOTES_CHARS)
				throw new Error("No room for the failure note.");
			await applicationService.writeBuildResult(savepoint, userId, applicationId, { targetingNotes });
		});
	} catch {
		console.error("[runs] Could not save the failed build's targeting note.");
	}
};
