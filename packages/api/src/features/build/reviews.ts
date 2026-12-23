import type { StepContext, StepResult } from "../runs/procedure";
import type { DraftOutput, SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { ModelCall, WrittenBy } from "./model";
import type { ReviewVerdict } from "./scores";
import type { BuildConnection, BuildReviewer, SameModelAs } from "@reactive-resume/ai/build-models";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { TriageEdit } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { RunUsage } from "@reactive-resume/schema/runs";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { ORPCError } from "@orpc/client";
import { and, eq, sql } from "drizzle-orm";
import { runReviewers } from "@reactive-resume/ai/build-models";
import { buildReviewerPrompt } from "@reactive-resume/ai/prompts";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { buildExtractedDocument } from "@reactive-resume/resume/ats-pdf";
import { dayKey } from "@reactive-resume/schema/applications/recorded-day";
import { careerService } from "../career/service";
import { extractPdf } from "../resume/pdf-analysis";
import { StepFailed } from "../runs/procedure";
import { listFailure } from "./draft";
import { requestError, REVIEW_TIMEOUT } from "./errors";
import { PROVIDER_LIMIT_WAIT_MS, REVIEW_FORMAT_RETRIES, REVIEW_ROUND_RERUNS, REVIEW_WAIT_MAX_MS } from "./limits";
import { addUsage, budgetWaitedFor, callModel, ProviderLimited } from "./model";
import { pageImages, withPageImages } from "./page-images";
import { reviewModels, type ReviewIdentity } from "./review-models";
import {
	type CopySetup,
	PDF_CHANGED,
	readLinkedCopy,
	type RenderSetup,
	renderCopy,
	verifyReviewedCopy,
} from "./reviewed-copy";
import { readReviewScore } from "./scores";
import { checkReviewedBullets, reviewedBulletIds } from "./visible-bullets";

type ReviewRow = typeof tables.careerBuildReview.$inferSelect;

/** One reviewer of a round as the round step's output reports it. */
export type ReviewerResult = {
	letter: string;
	connection: BuildConnection;
	/** The model the connection was set to. */
	model: string;
	/** The model the response named; null when no answer came. */
	answeredModel: string | null;
	independent: boolean;
	/** What the reviewer shares a model with; null when its review is independent. */
	sameModelAs: SameModelAs | null;
	status: ReviewRow["status"];
	fit: number | null;
	verdict: ReviewVerdict | null;
	reason: string | null;
	/** Whether the answer came from a call with the page images; left out when none were sent. */
	seenImages?: boolean;
};

export type ReviewOutput = {
	round: number;
	reviewOnly: boolean;
	/** The sha256 of the PDF every reviewer read. */
	sha256: string;
	/** The linked copy's revision after round one. A later restore can have identical content. */
	copyRevision?: string;
	/** Each round that checks edits records the bullets present in both the keyed layout and the reviewer text. */
	visibleBulletIds?: string[];
	/** How many reviewers had to answer. */
	quorum: number;
	/** Every reviewer that answered was independent. */
	independent: boolean;
	reviewers: ReviewerResult[];
};

export { PDF_CHANGED };
export const SHORT_ROUND = "Fewer reviewers answered than the round needs:";
export const NO_SCORE = "no fit or verdict";
export const CONNECTION_GONE = "Its connection was removed.";

const name = (reviewer: BuildReviewer) => `reviewer ${reviewer.letter} (${reviewer.connection.label})`;

function sameModels(
	reviewers: readonly BuildReviewer[],
	identity: (letter: string) => ReviewIdentity | undefined,
	writers: readonly WrittenBy[],
) {
	return reviewModels(
		reviewers.flatMap(({ letter }) => {
			const row = identity(letter);
			return row ? [{ ...row, letter }] : [];
		}),
		writers,
	);
}

/** Blind reviews read only the PDF, whether the source is linked or staged. */
async function readCopy(input: ReviewRoundInput) {
	const data = hasCandidate(input) ? input.fit.candidate : (await readLinkedCopy(input, input.setup)).data;
	const rendered = await renderCopy(input, input.setup, data);
	const file = new File([rendered.pdf as Uint8Array<ArrayBuffer>], "resume.pdf", { type: "application/pdf" });
	// No operator pass: the reviewers read the text, not the drawing.
	const document = buildExtractedDocument(await extractPdf(file, input.signal, 0));
	let visibleBulletIds: string[] | undefined;
	if (!input.reviewOnly || input.staged) {
		// The prompt can interleave a sidebar with wrapped bullets. Put only spans included in the prompt
		// back in PDF stream order to check the wording across lines and pages.
		const pages = document.pages.map((page) =>
			page.lines
				.flatMap((line) => line.spans.filter((span) => line.text.includes(span.text)))
				.sort((a, b) => a.streamIndex - b.streamIndex)
				.map((span) => span.text)
				.join(""),
		);
		const ids = reviewedBulletIds(input.fit, input.setup.base, rendered.lists, pages);
		if (input.staged)
			checkReviewedBullets(input.staged.first, input.fit, input.staged.edits, input.staged.firstIds, ids);
		visibleBulletIds = ids;
	}
	const text = document.pages
		.map((page) => `--- PAGE ${page.pageNumber} ---\n${page.lines.map((line) => line.text).join("\n")}`)
		.join("\n\n");
	return { sha256: rendered.sha256, pdf: rendered.pdf, text, data, visibleBulletIds };
}

export type ReviewRoundInput = {
	run: StepContext["run"];
	lockRun: StepContext["lockRun"];
	signal: AbortSignal;
	round: number;
	/** Who wrote the draft: the reviewers follow from it (#187's run reviewers). */
	writtenBy: WrittenBy;
	/** What the reviewers' calls are for, when it isn't a resume build. */
	kind?: ModelCall["kind"];
	/** Fails the round where it would wait for the server's AI budget to start again. */
	endsOutOfBudget?: boolean;
} & (
	| {
			/** A round with no triage after it. */
			reviewOnly: boolean;
			setup: ReviewSetup & CopySetup & Pick<SetupOutput, "base">;
			/** The last fit step's output: the PDF every reviewer must read is the one it measured. */
			fit: FitOutput;
			staged?: { first: FitOutput; firstIds: readonly string[] | undefined; edits: readonly TriageEdit[] };
	  }
	| {
			/** One round on the data given, outside a build: no copy is read or written. */
			reviewOnly: true;
			setup: ReviewSetup;
			fit: Pick<FitOutput, "sha256" | "contributors"> & { candidate: ResumeData };
			staged?: undefined;
	  }
);

type ReviewSetup = Pick<SetupOutput, "lineup"> & RenderSetup & { posting: Pick<SetupOutput["posting"], "text"> };

const hasCandidate = (input: ReviewRoundInput): input is ReviewRoundInput & { fit: { candidate: ResumeData } } =>
	input.fit.candidate !== undefined;

/**
 * One blind review round. Each reviewer gets only the reviewer prompt (the posting and the rendered resume's text) and
 * the page images, with no system prompt, side by side, and its row is saved as it lands; a reviewer with a `ran` row
 * for this round and this PDF is never asked again. The round counts once #187's quorum ran. A limited reviewer is
 * asked again only once its own limit has passed. A short round that its limited reviewers can fill pauses until
 * enough of them may be asked; any other short round asks its failed reviewers once more (`REVIEW_ROUND_RERUNS`) and
 * then fails.
 *
 * One life of a round runs from its start, or from a retry of the failed run, across every pause, resume and dead
 * worker: its counts are saved with the rows. In it a failed reviewer is asked at most twice, and a reviewer's first
 * limit stays through a failure in between. The waiting stops 24 hours after the life's first limit: the step never
 * pauses past it, and woken then it asks a reviewer whose own limit has ended once more and fails while one is still
 * limited. When the step fails the run the counts start again, so a retry asks each reviewer without an answer at once.
 */
export async function runReviewRound(input: ReviewRoundInput): Promise<StepResult> {
	const { run, signal, round, setup, writtenBy } = input;
	const writers = [writtenBy, ...(input.fit.contributors ?? [])];
	const review = runReviewers(setup.lineup, writtenBy.connection, run.modelOverrides);
	if (review.waitsForWriter) {
		// No one else can review: the run waits until the first writer's limit has passed.
		const limit = writtenBy.fellBackFrom.find((entry) => entry.connection.id === setup.lineup.writer.id);
		const until = new Date(limit?.until ?? 0);
		if (until.getTime() > Date.now())
			return { pause: { kind: "provider-limit", until, detail: { limited: limit ? [limit] : [] } } };
	}

	const [{ sha256, pdf, text, data, visibleBulletIds }, limits, [owner]] = await Promise.all([
		readCopy(input),
		careerService.aiLimits(run.userId),
		db.select({ timezone: tables.user.timezone }).from(tables.user).where(eq(tables.user.id, run.userId)),
	]);
	if (sha256 !== input.fit.sha256) throw new StepFailed(PDF_CHANGED);
	const date = dayKey(new Date(), owner?.timezone ?? "UTC");
	const posting = setup.posting.text.slice(0, limits.buildPostingChars);
	// Drawn once, from the PDF just checked, for every reviewer of the round.
	const request = withPageImages(await pageImages(pdf, signal), (images) =>
		buildReviewerPrompt({ date, posting, resume: text, images }),
	);

	const table = tables.careerBuildReview;
	const saved = await db
		.select()
		.from(table)
		.where(and(eq(table.runId, run.id), eq(table.round, round)));
	// Only a row for this PDF counts: one for an earlier render is asked again and replaced.
	const rows = new Map(saved.filter((row) => row.pdfSha256 === sha256).map((row) => [row.letter, row]));
	let usage: RunUsage = {};

	// Each response lands in its own short transaction. A wait for a review row can outlast the lease.
	const write = <T>(save: (tx: DbOrTx) => Promise<T>) =>
		db.transaction(async (tx) => {
			if (!input.lockRun) throw new Error("Saving a review requires a claimed run.");
			const check = await input.lockRun(tx, run.userId);
			const result = await save(tx);
			await check();
			return result;
		});

	const upsert = async (values: PgInsertValue<typeof table>) => {
		const [row] = await write((tx) =>
			tx
				.insert(table)
				.values(values)
				.onConflictDoUpdate({
					target: [table.runId, table.round, table.letter],
					set: values,
					setWhere: sql`${table.status} <> 'ran' or ${table.pdfSha256} <> ${sha256}`,
				})
				.returning(),
		);
		if (!row) throw new Error("This review was already saved.");
		rows.set(row.letter, row);
	};

	type Landed = Pick<ReviewRow, "status"> &
		Partial<Pick<ReviewRow, "reason" | "answer" | "fit" | "verdict" | "limitedUntil" | "seenImages">>;
	const save = async (
		reviewer: BuildReviewer,
		landed: Landed & Pick<ReviewRow, "model" | "answeredModel" | "usage">,
	) => {
		const before = rows.get(reviewer.letter);
		await upsert({
			userId: run.userId,
			runId: run.id,
			round,
			letter: reviewer.letter,
			// Null when the connection was deleted since setup: the row keeps its letter and model.
			connectionId: sql<
				string | null
			>`(select ${tables.aiProvider.id} from ${tables.aiProvider} where ${tables.aiProvider.id} = ${reviewer.connection.id})`,
			pdfSha256: sha256,
			reason: null,
			answer: null,
			fit: null,
			verdict: null,
			limitedUntil: null,
			seenImages: null,
			...landed,
			// Marked against what is known as it lands; the finished round marks every row again.
			independent: !sameModels(
				review.reviewers,
				(letter) => (letter === reviewer.letter ? landed : rows.get(letter)),
				writers,
			).sameModelAs(reviewer.letter),
			// This life's counts: the first limit stays through a failure in between, and only an answer clears it.
			limitedSince:
				landed.status === "ran" ? null : (before?.limitedSince ?? (landed.status === "limited" ? new Date() : null)),
			failures: landed.status === "ran" ? 0 : (before?.failures ?? 0) + (landed.status === "failed" ? 1 : 0),
		});
	};

	/**
	 * Ends this life of the round as the step fails the run: a retry starts both counts again and asks every reviewer
	 * without an answer once more at once. The rows keep what happened (status, reason, answer).
	 */
	const fail = async (message: string): Promise<never> => {
		for (const row of rows.values())
			if (row.status !== "ran") {
				const { connectionId: _kept, id: _id, createdAt: _created, updatedAt: _updated, ...rest } = row;
				await upsert({ ...rest, failures: 0, limitedSince: null, limitedUntil: null });
			}
		throw new StepFailed(message);
	};

	/** Asks one reviewer, once more when its answer lacks the format lines, and saves its row. */
	const ask = async (reviewer: BuildReviewer) => {
		let own: RunUsage = {};
		type Answer = { text: string; model: string; answeredModel: string; seenImages: boolean | null };
		let sent = request;
		let kept: (Answer & { score: ReturnType<typeof readReviewScore> }) | null = null;
		let last: Answer | null = null;
		let failure: unknown = null;
		for (let retry = 0; retry <= REVIEW_FORMAT_RETRIES; retry++) {
			try {
				const reply = await callModel({
					userId: run.userId,
					...sent,
					signal,
					connectionId: reviewer.connection.id,
					kind: input.kind,
				});
				own = addUsage(own, reply.usage);
				usage = addUsage(usage, reply.usage);
				last = {
					text: reply.text,
					model: reply.connection.model,
					answeredModel: reply.answeredModel,
					// Images there to send that this reply didn't get were refused, by this call or by the one before.
					seenImages: request.withoutImages ? (reply.seenImages ?? false) : null,
				};
				// A connection that refused the images isn't sent them again.
				if (reply.seenImages === false && request.withoutImages) sent = { content: request.withoutImages };
				const score = readReviewScore(reply.text);
				// The latest answer with a fit and a verdict counts; the format lines end the asking.
				if (score.fit !== null && score.verdict) kept = { ...last, score };
				if (score.from === "format-lines") break;
			} catch (error) {
				if (signal.aborted) throw error;
				failure = error;
				break;
			}
		}
		if (kept)
			return save(reviewer, {
				status: "ran",
				answer: kept.text,
				model: kept.model,
				answeredModel: kept.answeredModel,
				fit: kept.score.fit,
				verdict: kept.score.verdict,
				seenImages: kept.seenImages,
				usage: own,
			});
		if (failure instanceof ProviderLimited)
			return save(reviewer, {
				status: "limited",
				reason: `At its provider limit until ${failure.until.toISOString()}.`,
				limitedUntil: failure.until,
				model: last?.model ?? reviewer.connection.model,
				answeredModel: last?.answeredModel ?? null,
				usage: own,
			});
		const gone = failure instanceof ORPCError && failure.code === "NOT_FOUND";
		return save(reviewer, {
			status: "failed",
			reason: gone ? CONNECTION_GONE : failure ? requestError(failure) : NO_SCORE,
			answer: last?.text ?? null,
			seenImages: last?.seenImages ?? null,
			model: last?.model ?? reviewer.connection.model,
			answeredModel: last?.answeredModel ?? null,
			usage: own,
		});
	};

	// Never release a failed attempt while another request can still write a row.
	const askAll = async (reviewers: BuildReviewer[]) => {
		const settled = await Promise.allSettled(reviewers.map(ask));
		const failed = settled.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
	};

	const rowOf = (reviewer: BuildReviewer) => rows.get(reviewer.letter);
	const ran = () => review.reviewers.filter((reviewer) => rowOf(reviewer)?.status === "ran");
	const limited = () => review.reviewers.filter((reviewer) => rowOf(reviewer)?.status === "limited");
	const since = (reviewer: BuildReviewer) => rowOf(reviewer)?.limitedSince ?? new Date();
	// The 24 hours count the waiting of this life: from the first limit of a reviewer that hasn't answered.
	const deadline = () => {
		const starts = [...rows.values()].flatMap((row) =>
			row.status !== "ran" && row.limitedSince ? [row.limitedSince.getTime()] : [],
		);
		return starts.length ? Math.min(...starts) + REVIEW_WAIT_MAX_MS : Number.POSITIVE_INFINITY;
	};
	// When the provider said the reviewer may be asked again.
	const ends = (reviewer: BuildReviewer) =>
		rowOf(reviewer)?.limitedUntil?.getTime() ?? since(reviewer).getTime() + PROVIDER_LIMIT_WAIT_MS;
	// Not asked yet in this life: no row for this PDF, or one a failed run's retry started again.
	const fresh = (reviewer: BuildReviewer) => {
		const row = rowOf(reviewer);
		return !row || (row.status !== "ran" && row.failures === 0 && !row.limitedSince);
	};
	for (;;) {
		// A worker may die after quorum but before every reviewer has a row. Fill only missing rows.
		// A saved failure or limit is already a result and its clocks no longer matter at quorum.
		if (ran().length >= review.quorum) {
			await askAll(review.reviewers.filter((reviewer) => !rowOf(reviewer)));
			break;
		}
		const now = Date.now();
		// First asks, and a limited reviewer whose own limit has ended (once more, even past the 24 hours).
		const due = review.reviewers.filter(
			(reviewer) => fresh(reviewer) || (rowOf(reviewer)?.status === "limited" && ends(reviewer) <= now),
		);
		if (due.length) {
			await askAll(due);
			continue;
		}
		// 24 hours of waiting in this life: a reviewer still limited, or whose limit hasn't ended, stops the round.
		if (limited().length && now >= deadline())
			return fail(
				`${limited().map(name).join(", ")} ${REVIEW_TIMEOUT}, since ${new Date(deadline() - REVIEW_WAIT_MAX_MS).toISOString()}, and the round can't count without ${limited().length === 1 ? "it" : "them"}.`,
			);
		// Wait while the limited reviewers can fill the round: until enough of them may be asked again, and never past
		// the 24 hours.
		const waiting = limited();
		const needed = review.quorum - ran().length;
		const times = waiting.map((reviewer) => Math.min(ends(reviewer), deadline())).sort((a, b) => a - b);
		const enough = times[needed - 1];
		if (enough !== undefined) {
			const detail = {
				limited: waiting.map((reviewer) => ({
					letter: reviewer.letter,
					connection: reviewer.connection,
					reason: "provider-limit",
					until: new Date(Math.min(ends(reviewer), deadline())).toISOString(),
					since: since(reviewer).toISOString(),
				})),
			};
			const paused = { pause: { kind: "provider-limit" as const, until: new Date(enough), detail } };
			const outOfBudget = input.endsOutOfBudget ? await budgetWaitedFor(run.userId, paused) : null;
			if (outOfBudget) return fail(outOfBudget.message);
			return paused;
		}
		// The round's one re-run: a failed reviewer is asked at most twice in a life, and one that was limited not again
		// once the 24 hours have passed (its one more ask was then).
		const rerun = review.reviewers.filter((reviewer) => {
			const row = rowOf(reviewer);
			return (
				row?.status === "failed" && row.failures <= REVIEW_ROUND_RERUNS && !(row.limitedSince && now >= deadline())
			);
		});
		if (rerun.length) {
			await askAll(rerun);
			continue;
		}
		return fail(
			listFailure(SHORT_ROUND, [
				`${ran().length} answered and ${review.quorum} must`,
				...review.reviewers
					.filter((reviewer) => !ran().includes(reviewer))
					.map((reviewer) => `${name(reviewer)}: ${rowOf(reviewer)?.reason ?? NO_SCORE}`),
			]),
		);
	}

	// Every row marked again, now that each reviewer's answered model is known.
	const groups = sameModels(review.reviewers, (letter) => rows.get(letter), writers);
	const reviewers: ReviewerResult[] = [];
	for (const reviewer of review.reviewers) {
		const row = rows.get(reviewer.letter);
		if (!row) throw new Error(`Reviewer ${reviewer.letter} has no row.`);
		const sameModelAs = groups.sameModelAs(reviewer.letter);
		if (row.independent !== !sameModelAs)
			await write((tx) => tx.update(table).set({ independent: !sameModelAs }).where(eq(table.id, row.id)));
		reviewers.push({
			letter: reviewer.letter,
			connection: { ...reviewer.connection, model: row.model },
			model: row.model,
			answeredModel: row.answeredModel,
			independent: !sameModelAs,
			sameModelAs,
			status: row.status,
			fit: row.fit,
			verdict: row.verdict,
			reason: row.reason,
			...(row.seenImages === null ? {} : { seenImages: row.seenImages }),
		});
	}
	const output: ReviewOutput = {
		round,
		reviewOnly: input.reviewOnly,
		sha256,
		quorum: review.quorum,
		independent: reviewers.every((reviewer) => reviewer.status !== "ran" || reviewer.independent),
		reviewers,
	};
	if (visibleBulletIds) output.visibleBulletIds = visibleBulletIds;
	if (!hasCandidate(input)) output.copyRevision = await verifyReviewedCopy(input, input.setup, data, sha256);
	return { output, usage };
}

/** The first review round, after the last fit step: setup's round, on the PDF `fit_editor` measured. Review only for a stretch. */
export const reviewFirst = (context: StepContext): Promise<StepResult> => {
	const setup = context.inputs.setup as SetupOutput;
	return runReviewRound({
		run: context.run,
		lockRun: context.lockRun,
		signal: context.signal,
		round: setup.firstReviewRound,
		// A stretch gets this one round and no triage after it.
		reviewOnly: (context.inputs.draft as DraftOutput).classification === "stretch",
		setup,
		writtenBy: (context.inputs.draft as DraftOutput).writtenBy,
		fit: context.inputs.fit_editor as FitOutput,
	});
};
