import type { RunModel } from "../../dto/runs";
import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { type BuildLineup, runReviewers, runWriters } from "@reactive-resume/ai/build-models";
import * as tables from "@reactive-resume/db/schema";
import { targetingReviewSchema } from "@reactive-resume/schema/applications/data";
import { type ModelOverrides, modelOverridesSchema, runConnectionSchema } from "@reactive-resume/schema/runs";
import { aiProvidersService } from "../ai-providers/service";
import { RESUME_PACKAGE } from "../build/procedure";
import { INTERVIEW_PREP, REVIEW_ROUND } from "../interview-prep/procedure";
import { currentOutputs } from "./procedure";

type Run = typeof tables.careerRun.$inferSelect;
type Step = typeof tables.careerRunStep.$inferSelect;
type Connection = NonNullable<ModelOverrides["writer"]>;

const firstRound = z.object({ firstReviewRound: targetingReviewSchema.shape.round });
/** The round a review step saves its rows under, a build's from setup's output; null for another step or an unreadable setup. */
export function reviewRound(procedure: string, key: string, setup: unknown) {
	if (procedure === INTERVIEW_PREP) return key === "review" ? REVIEW_ROUND : null;
	const first = firstRound.safeParse(setup).data?.firstReviewRound;
	if (first === undefined || (key !== "review_1" && key !== "review_2")) return null;
	return first + Number(key === "review_2");
}

/** The steps that ask the writer and offer another model when they stop. */
const WRITER_STEPS = new Set(["draft", "fit_draft", "editor", "fit_editor", "triage_1", "fit_triage"]);

const lineupShape = z.object({
	writer: runConnectionSchema,
	fallbacks: z.array(runConnectionSchema),
	reviewers: z.array(z.object({ letter: z.string(), connection: runConnectionSchema })),
});
const setupResult = z.object({
	lineup: z.custom<BuildLineup>((value) => lineupShape.safeParse(value).success),
});
const written = z.object({ connection: runConnectionSchema, model: z.string() });
const draftResult = z.object({ writtenBy: written });
const fitResult = z.object({ sha256: z.string().min(1), contributors: z.array(written).default([]) });

/** The step whose model can be switched: the one a run failed at, or the one it waits at for a provider's limit. */
function stoppedStep(run: Run, steps: readonly Step[]) {
	if (run.status === "failed") return steps.find((step) => step.status === "failed")?.key;
	return run.status === "paused" && run.pauseReason?.kind === "provider-limit" ? run.pauseReason.step : undefined;
}

/**
 * Which role can take another model where the run stopped, and what it uses now; null when none can. The run view and
 * the request both read it here, so the button never offers what the request refuses.
 */
export async function modelSwitch(tx: DbOrTx, run: Run, steps: readonly Step[]) {
	const key = run.procedure === RESUME_PACKAGE ? stoppedStep(run, steps) : undefined;
	const current = currentOutputs(steps);
	const setup = setupResult.safeParse(current.get("setup")).data;
	const overrides = modelOverridesSchema.nullable().safeParse(run.modelOverrides);
	if (!key || !setup || !overrides.success) return null;
	if (WRITER_STEPS.has(key))
		return { role: "writer" as const, current: runWriters(setup.lineup, overrides.data).writer };

	const round = reviewRound(run.procedure, key, current.get("setup"));
	const draft = draftResult.safeParse(current.get("draft")).data;
	const fit = fitResult.safeParse(current.get(key === "review_2" ? "fit_triage" : "fit_editor")).data;
	if (round === null || !draft || !fit) return null;
	const review = tables.careerBuildReview;
	const answered = await tx
		.select({ letter: review.letter, model: review.model, answeredModel: review.answeredModel })
		.from(review)
		.where(
			and(
				eq(review.runId, run.id),
				eq(review.userId, run.userId),
				eq(review.round, round),
				eq(review.pdfSha256, fit.sha256),
				eq(review.status, "ran"),
			),
		);
	const letters = runReviewers(setup.lineup, draft.writtenBy.connection, overrides.data)
		.reviewers.filter(({ letter }) => !answered.some((row) => row.letter === letter))
		.map(({ letter, connection: { id, label, model } }) => ({ letter, current: { id, label, model } }));
	if (!letters.length) return null;
	const used = [
		...[draft.writtenBy, ...fit.contributors].flatMap((writer) => [writer.connection.model, writer.model]),
		...answered.flatMap((row) => [row.model, row.answeredModel ?? row.model]),
	];
	return { role: "reviewer" as const, letters, usedModels: [...new Set(used)], round, sha256: fit.sha256 };
}

const refused = (reason: "connection-unavailable" | "role-unavailable", message: string) =>
	new ORPCError("BAD_REQUEST", { message, data: { reason } });
const connectionUnavailable = () =>
	refused("connection-unavailable", "That connection is no longer available. Choose another model.");

/** The account's usable connection the request names, as it is now. Read before the transaction; null when it has none. */
export async function chosenConnection(userId: string, model: RunModel | undefined): Promise<Connection | null> {
	if (!model) return null;
	const found = (await aiProvidersService.list({ userId })).find(
		(provider) => provider.id === model.connectionId && provider.enabled && provider.testStatus === "success",
	);
	return found ? { id: found.id, label: found.label, model: found.model } : null;
}

/**
 * Switches one role of a stopped run to another connection, for this run only. The caller holds the account's and the
 * run's locks, has made its own checks, and queues the run in the same transaction, so a run is never switched without
 * going on. Setup's saved lineup and the answered reviews stay as they are.
 */
export async function switchModel(
	tx: DbOrTx,
	run: Run,
	steps: readonly Step[],
	model: RunModel,
	to: Connection | null,
) {
	if (run.attempts !== model.attempts)
		throw new ORPCError("CONFLICT", {
			message: "This run changed since you read it. Read it again, then choose the model.",
			data: { reason: "run-changed" },
		});
	const at = await modelSwitch(tx, run, steps);
	const letter = model.role === "reviewer" ? model.letter : null;
	const round = at?.role === "reviewer" ? at : null;
	const seat = round?.letters.find((entry) => entry.letter === letter);
	if (at?.role !== model.role || (letter !== null && !seat))
		throw refused("role-unavailable", "The step this run stopped at doesn't take another model for that role.");
	if (!to) throw connectionUnavailable();
	await aiProvidersService.assertAvailable({ id: to.id, userId: run.userId }, tx).catch((error: unknown) => {
		throw error instanceof ORPCError ? connectionUnavailable() : error;
	});

	const before = run.modelOverrides ?? {};
	await tx
		.update(tables.careerRun)
		.set({
			modelOverrides:
				model.role === "writer"
					? { ...before, writer: to }
					: { ...before, reviewers: { ...before.reviewers, [model.letter]: to } },
		})
		.where(eq(tables.careerRun.id, run.id));
	if (!round || !seat) return;
	// The reviewer is asked at once. The old connection's limit and failures say nothing of a new one; the same one again
	// keeps them, as resuming does, so the 24 hours a round waits still count from the first limit.
	const review = tables.careerBuildReview;
	await tx
		.update(review)
		.set(
			seat.current.id === to.id
				? { limitedUntil: new Date() }
				: { limitedSince: null, limitedUntil: null, failures: 0 },
		)
		.where(
			and(
				eq(review.runId, run.id),
				eq(review.round, round.round),
				eq(review.letter, seat.letter),
				eq(review.pdfSha256, round.sha256),
				ne(review.status, "ran"),
			),
		);
}
