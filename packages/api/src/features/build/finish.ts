import type { Procedure } from "../runs/procedure";
import type { NoteOutputs } from "./note";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { TargetingReview } from "@reactive-resume/schema/applications/data";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { application, careerRunStep } from "@reactive-resume/db/schema";
import { applicationDto, MAX_APPLICATION_TARGETING_NOTES_CHARS } from "../../dto/application";
import { applicationService } from "../applications/service";
import { careerService } from "../career/service";
import { documentsService } from "../documents/service";
import { sameOutput } from "../runs/procedure";
import { composeTargetingNote, readable } from "./note";
import { isSkipped } from "./reviewed-data";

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
	// An outside write can add rounds while the models work: the rows go on from the live history. The note counts its own.
	const round = Math.max(first.round, after + 1);
	const rounds = [{ ...first, round }, ...(isSkipped(second) ? [] : [{ ...second, round: round + 1 }])];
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
		targetingNotes: composeTargetingNote(outputs),
		targetingPrimaryLane: draft.targeting.primaryLane,
		targetingSecondaryLane: draft.targeting.secondaryLane,
	};
}

export function finish(inputs: Record<string, unknown>) {
	return { output: prepare(inputs as NoteOutputs) };
}

const separator = "\n\n---\n\n";
const withHistory = (note: string, previous: string | null) => (previous ? note + separator + previous : note);
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
const diagnostic = z.object({ length: z.number().int().positive(), digest: z.string() });
const finishStep = (runId: string) => and(eq(careerRunStep.runId, runId), eq(careerRunStep.key, "finish"));

/** Finish never pauses for user input. Its retry input identifies just the diagnostic saved with this run's failure.
 * An edited prefix belongs to the user. Always take the rest of the history from the locked job. */
export async function earlierNotes(tx: DbOrTx, runId: string, notes: string | null) {
	if (!notes) return notes;
	const [step] = await tx.select({ input: careerRunStep.input }).from(careerRunStep).where(finishStep(runId));
	const prior = diagnostic.safeParse(step?.input).data;
	if (!prior || notes.length < prior.length || fingerprint(notes.slice(0, prior.length)) !== prior.digest) return notes;
	if (notes.length === prior.length) return null;
	return notes.startsWith(separator, prior.length) ? notes.slice(prior.length + separator.length) : notes;
}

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
	const outputs = Object.fromEntries(saved) as NoteOutputs;
	const result = saved.get("finish") as ReturnType<typeof prepare> | undefined;
	const again = prepare(outputs);
	// A run set up before the timezone was saved can hold a note in the old wording, with raw times and fact ids. So can
	// one drafted before the reasons for leaving facts off were per fact, with the writer's own lists of facts, and one
	// set up before the projects' order was saved, which can quote facts with their Markdown. A lineup saved with
	// `fallbackSkipsOwnReview` is from when a note called a review by the writer's model not independent.
	const oldWording =
		!outputs.setup.timezone ||
		!outputs.setup.projectOrder ||
		!Array.isArray(outputs.draft.targeting.leftOff) ||
		"fallbackSkipsOwnReview" in outputs.setup.lineup;
	// One finished before the page was checked for the keyword map has the writer's word in it, and one finished before
	// the note counted its own rounds has the saved rows' numbers too.
	const oldNote = [1, outputs.review_1?.round].some(
		(round) => result?.targetingNotes === composeTargetingNote(outputs, round, true),
	);
	if ((oldWording || oldNote) && result) again.targetingNotes = result.targetingNotes;
	if (!sameOutput(result, again)) return "The saved package no longer matches its reviews.";
	if (!targetingSchema.safeParse(merged(saved, job)).success)
		return "The package and earlier results do not fit on this application. Check the targeting note and reviews.";
	return null;
}

/** The drafted form answers go to the Apply tab. A problem with them never holds back the package. */
async function saveAnswers(
	tx: DbOrTx,
	{ userId, applicationId }: { userId: string; applicationId: string },
	drafted: NoteOutputs["answers"],
) {
	if (!drafted || isSkipped(drafted) || !drafted.answers.length) return;
	try {
		await tx.transaction((savepoint) =>
			careerService.addBuildAnswers(savepoint, userId, applicationId, drafted.answers),
		);
	} catch {
		console.error("[runs] Could not save the build's application answers.");
	}
}

export const publish: NonNullable<Procedure["onEnd"]> = async (tx, run, end) => {
	const { userId, applicationId } = run;
	const [job] = await tx
		.select({
			targetingNotes: application.targetingNotes,
			targetingReviews: application.targetingReviews,
		})
		.from(application)
		.where(and(eq(application.userId, userId), eq(application.id, applicationId)))
		.for("no key update");
	if (!job) throw new Error("The build's application is missing.");
	job.targetingNotes = await earlierNotes(tx, run.id, job.targetingNotes);
	const outputs = Object.fromEntries(end.outputs) as NoteOutputs;
	const reason = (end.error || "The build failed.").replace(/[\r\n]+/g, " ");
	const done = end.status === "completed";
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
		await saveAnswers(tx, run, outputs.answers);
		return notify;
	}
	// The failure status and report must survive even a database error writing the diagnostic note.
	try {
		await tx.transaction(async (savepoint) => {
			const warning = "The resume made for this job holds the build's last try and wasn't reviewed in full.";
			const header = `${outputs.setup ? readable(reason, outputs.setup) : reason}\n${warning}`;
			const note = outputs.setup && outputs.draft ? `${header}\n\n${composeTargetingNote(outputs)}` : header;
			const prefix =
				withHistory(note, job.targetingNotes).length <= MAX_APPLICATION_TARGETING_NOTES_CHARS ? note : header;
			const targetingNotes = withHistory(prefix, job.targetingNotes);
			if (targetingNotes.length > MAX_APPLICATION_TARGETING_NOTES_CHARS)
				throw new Error("No room for the failure note.");
			await applicationService.writeBuildResult(savepoint, userId, applicationId, { targetingNotes });
			await savepoint
				.update(careerRunStep)
				.set({ input: { length: prefix.length, digest: fingerprint(prefix) } })
				.where(finishStep(run.id));
		});
	} catch {
		console.error("[runs] Could not save the failed build's targeting note.");
	}
};
