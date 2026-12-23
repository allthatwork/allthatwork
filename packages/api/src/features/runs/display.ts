import type { runMemberSchema } from "../../dto/runs";
import type { NoteOutputs } from "../build/note";
import type { FindOutput } from "../search/roles";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { RunNoteCode, RunPause, RunSummary } from "@reactive-resume/schema/runs";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { reviewerLetter } from "@reactive-resume/ai/build-models";
import {
	application,
	careerBuildReview,
	type careerRun,
	type careerRunStep,
	resume,
	user,
} from "@reactive-resume/db/schema";
import { targetingReviewSchema } from "@reactive-resume/schema/applications/data";
import { dayKey } from "@reactive-resume/schema/applications/recorded-day";
import { buildClassificationSchema } from "@reactive-resume/schema/build";
import { BUILD_MODELS_LIST_MAX } from "@reactive-resume/schema/career";
import { activeApplications } from "../applications/access";
import { RESUME_PACKAGE } from "../build/procedure";
import { readReviewReason } from "../build/scores";
import { isLive } from "../documents/live";
import { INTERVIEW_PREP } from "../interview-prep/procedure";
import { ROLE_SEARCH } from "../search/procedure";
import { canRetrySearch } from "../search/retry";
import { modelSwitch, reviewRound } from "./model-switch";
import { failure, NOTES, savedError, stepLabel, summaryText } from "./words";

type Run = typeof careerRun.$inferSelect;
type Step = typeof careerRunStep.$inferSelect;
type Member = z.infer<typeof runMemberSchema>;

// Read just the fields used for display, including on older runs. Never interpolate an answer, error suffix or checkpoint.
const shortName = targetingReviewSchema.shape.model.unwrap().trim().min(1);
const modelName = shortName
	.regex(/^[\p{L}\p{N} ._:/+()@-]+$/u)
	.refine((value) => !/(:\/\/|^bearer |^sk-)/i.test(value));
const reviewer = z.object({
	letter: z.enum(Array.from({ length: BUILD_MODELS_LIST_MAX }, (_, i) => reviewerLetter(i))),
	status: z.enum(["ran", "failed", "limited"]),
	model: modelName.nullish().catch(null),
	answeredModel: modelName.nullish().catch(null),
	fit: targetingReviewSchema.shape.fit.catch(null),
	verdict: z.enum(["yes", "no", "maybe"]).nullish().catch(null),
	independent: z.boolean().optional(),
	limitedUntil: z.date().nullish(),
});
function memberNote(result: z.infer<typeof reviewer>, waiting: boolean): RunNoteCode | null {
	if (result.status === "limited") {
		return waiting && result.limitedUntil && result.limitedUntil.getTime() > Date.now() ? "waiting" : "provider-limit";
	}
	if (result.status === "failed") return "no-review";
	return result.independent === false ? "shared-model" : null;
}

export function membersOf(rows: unknown[], waiting = false): Member[] {
	return rows.flatMap((row) => {
		const result = reviewer.safeParse(row).data;
		if (!result) return [];
		const ran = result.status === "ran";
		const noteCode = memberNote(result, waiting);
		return [
			{
				letter: result.letter,
				status: result.status,
				score: ran ? (result.fit ?? null) : null,
				verdict: ran ? (result.verdict ?? null) : null,
				model: result.answeredModel ?? result.model ?? null,
				note: noteCode && NOTES[noteCode],
				noteCode,
			},
		];
	});
}

const roundResult = z.object({ reviewers: z.array(z.unknown()) });
const hash = z.object({ sha256: z.string().min(1) });
/** The output that names the PDF each review step's reviewers read. */
const READS_PDF_OF: Record<string, string> = { review_1: "fit_editor", review_2: "fit_triage", review: "setup" };

async function reviewMembers(tx: DbOrTx, run: Run, step: Step, current: ReadonlyMap<string, unknown>) {
	const pdfOf = READS_PDF_OF[step.key];
	if (!pdfOf) return [];
	if (step.status === "done") return membersOf(roundResult.safeParse(step.output).data?.reviewers ?? []);
	if (!step.startedAt || step.status === "stale" || (step.status === "pending" && !step.pauseReason)) return [];
	// The round can pause before it produces an output. Count only rows for the PDF this round actually read.
	const round = reviewRound(run.procedure, step.key, current.get("setup"));
	const fit = hash.safeParse(current.get(pdfOf)).data;
	if (round === null || !fit) return [];
	const r = careerBuildReview;
	const rows = await tx
		.select({
			letter: r.letter,
			status: r.status,
			fit: r.fit,
			verdict: r.verdict,
			model: r.model,
			answeredModel: r.answeredModel,
			independent: r.independent,
			limitedUntil: r.limitedUntil,
			limitedSince: r.limitedSince,
			failures: r.failures,
		})
		.from(r)
		.where(and(eq(r.runId, run.id), eq(r.userId, run.userId), eq(r.round, round), eq(r.pdfSha256, fit.sha256)))
		.orderBy(sql`length(${r.letter})`, r.letter);
	const waiting =
		run.status === "paused" &&
		run.pauseReason?.kind === "provider-limit" &&
		run.pauseReason.step === step.key &&
		step.pauseReason?.kind === "provider-limit" &&
		Date.parse(run.pauseReason.until) > Date.now();
	if (run.procedure !== INTERVIEW_PREP || step.status !== "running") return membersOf(rows, waiting);
	// A reviewer being asked right now has no row yet, or one whose limit has passed or that a retry started again.
	const seats = lineup.safeParse(current.get("setup")).data?.lineup.reviewers ?? [];
	return seats.flatMap(({ letter, connection }): Member[] => {
		const row = rows.find((entry) => entry.letter === letter);
		const asked =
			!row ||
			(row.status === "limited" && (row.limitedUntil?.getTime() ?? Number.POSITIVE_INFINITY) <= Date.now()) ||
			(row.status !== "ran" && row.failures === 0 && !row.limitedSince);
		if (!asked) return membersOf([row]);
		const model = modelName.safeParse(connection.model).data ?? null;
		return [{ letter, status: "reading", score: null, verdict: null, model, note: null, noteCode: null }];
	});
}
const lineup = z.object({
	lineup: z.object({
		reviewers: z.array(z.object({ letter: reviewer.shape.letter, connection: z.object({ model: z.string() }) })),
	}),
});

const fitResult = z.object({
	measure: z.object({
		checks: z.object({ length: z.object({ pageCount: z.int().positive(), targetPages: z.int().positive() }) }),
	}),
});
const matchResult = z.object({ jobMatch: z.object({ matched: z.int().nonnegative(), total: z.int().nonnegative() }) });
const changes = z.object({ changed: z.boolean() });
const classification = z.object({ classification: buildClassificationSchema });
const saved = z.object({ posting: z.object({ text: z.string().trim().min(1) }) });
const note = z.object({ targetingNotes: z.string().min(1) });
const skipped = z.object({ skipped: z.string() });
const drafted = z.object({ answers: z.array(z.unknown()) });

function summary(key: string, output: unknown, members: Member[]): RunSummary | null {
	if (members.length)
		return {
			code: "reviewers",
			answered: members.filter((member) => member.status === "ran").length,
			total: members.length,
		};
	if (!output) return null;
	if (skipped.safeParse(output).success) return { code: "skipped" };
	switch (key) {
		case "setup":
			return saved.safeParse(output).success ? { code: "posting-saved" } : null;
		case "draft": {
			const draft = classification.safeParse(output).data;
			return draft ? { code: "draft", classification: draft.classification } : null;
		}
		case "fit_draft":
		case "fit_editor":
		case "fit_triage": {
			const length = fitResult.safeParse(output).data?.measure.checks.length;
			return length ? { code: "pages", pages: length.pageCount, target: length.targetPages } : null;
		}
		case "mechanical_draft":
		case "mechanical_editor":
		case "mechanical_triage": {
			const match = matchResult.safeParse(output).data?.jobMatch;
			return match ? { code: "terms", matched: match.matched, total: match.total } : null;
		}
		case "editor":
		case "triage_1": {
			const result = changes.safeParse(output).data;
			return result ? { code: "edited", changed: result.changed } : null;
		}
		case "answers": {
			const count = drafted.safeParse(output).data?.answers.length;
			return count === undefined ? null : { code: "answers", drafted: count };
		}
		case "finish":
			return note.safeParse(output).success ? { code: "note-prepared" } : null;
		default:
			return null;
	}
}

const reviewed = z.object({
	resume: z.object({ name: z.string(), source: z.enum(["sent", "picked"]), date: z.iso.datetime({ offset: true }) }),
});

/** What each step of an interview review did. The review step says how far its reviewers are while they work. */
function reviewSummary(step: Step, output: unknown, members: Member[], timeZone: string): RunSummary | null {
	if (step.key === "setup") {
		const read = reviewed.safeParse(output).data?.resume;
		if (!read) return null;
		const [, month = 0, day = 0] = dayKey(read.date, timeZone).split("-").map(Number);
		return { code: "review-read", resume: read.name, sent: read.source === "sent", month, day };
	}
	if (!members.length) return null;
	const scores = members.flatMap(({ score }) => score ?? []);
	return step.status === "done" && scores.length
		? { code: "review-scores", scores }
		: {
				code: "reviewers-done",
				done: members.filter((member) => member.status === "ran").length,
				total: members.length,
			};
}

const total = z.int().nonnegative();
const picked = z.object({ roles: z.array(z.string()) });
const targets = z.object({ targetRoles: z.array(z.string()) });
const looked = z.object({
	batches: z.array(z.array(z.unknown())),
	over: total,
	dropped: z.array(z.object({ count: total })),
	failed: z.array(z.string()),
	web: z.object({ failed: total, cutShort: z.boolean() }).nullable(),
});
const shortlisted = z.object({ picked: total, missed: total, waiting: total, roles: z.array(z.string()) });
// A search from before it looked for roles itself has no counts for its finds.
const opened = z.object({
	roles: z.array(z.object({ openChecked: z.boolean() })),
	closed: total,
	notOne: total.default(0),
	known: total.default(0),
	unread: total.default(0),
});
// A search from before roles were scored has no counts for it.
const termsRead = z.object({ read: total, kept: total.default(0), failed: total, left: total });
const scored = z.object({ scored: total, leftOut: total, failed: total, left: total });
const found = z.object({
	closed: total,
	terms: total,
	scored: total.default(0),
	good: total.default(0),
	leftOut: total,
	failed: total,
	left: total,
});

/** What a search's step hands back. The titles it looked at are for its next step, and can be a thousand: they're counted. */
function searchOutput(key: string, output: unknown) {
	const found = key === "find" ? looked.safeParse(output).data : undefined;
	if (!found) return output;
	const { batches: _, ...rest } = output as FindOutput;
	return { ...rest, titles: found.batches.flat().length };
}

/** What each finished step of an AI search did. */
function searchSummary(key: string, output: unknown): RunSummary | null {
	switch (key) {
		case "setup": {
			const wanted = targets.safeParse(output).data?.targetRoles.length;
			if (wanted) return { code: "targets", roles: wanted };
			// A search from before it looked for roles itself chose them here.
			const result = picked.safeParse(output).data;
			return result ? { code: "chosen", roles: result.roles.length } : null;
		}
		case "find": {
			const result = looked.safeParse(output).data;
			return result
				? {
						code: "titles",
						titles: result.batches.flat().length,
						over: result.over,
						dropped: result.dropped.reduce((sum, { count }) => sum + count, 0),
						companies: result.failed.length,
						web: result.web,
					}
				: null;
		}
		case "shortlist": {
			const result = shortlisted.safeParse(output).data;
			return result
				? {
						code: "shortlist",
						picked: result.picked,
						now: result.roles.length,
						waiting: result.waiting,
						missed: result.missed,
					}
				: null;
		}
		case "read": {
			const result = opened.safeParse(output).data;
			if (!result) return null;
			const open = result.roles.filter((role) => role.openChecked).length;
			return {
				code: "opened",
				open,
				closed: result.closed,
				unchecked: result.roles.length - open + result.unread,
				notOne: result.notOne,
				known: result.known,
			};
		}
		case "terms": {
			const result = termsRead.safeParse(output).data;
			return result ? { code: "terms-read", ...result } : null;
		}
		case "score": {
			const result = scored.safeParse(output).data;
			return result ? { code: "scored", ...result } : null;
		}
		case "finish": {
			const result = found.safeParse(output).data;
			return result ? { code: "found", ...result } : null;
		}
		default:
			return null;
	}
}

// Connection labels are user-written and can contain punctuation that model IDs cannot.
const providerLabel = shortName
	.regex(/^[\p{L}\p{M}\p{N} ._:/+()@'’&,–-]+$/u)
	.refine((value) => !/(:\/\/|\bbearer |\bsk-)/i.test(value));
const limitRow = z.object({ connection: z.object({ label: providerLabel }), until: z.iso.datetime({ offset: true }) });
const limits = z.object({ limited: z.array(limitRow.nullable().catch(null)) });

export function pauseInfo(pause: RunPause, build: boolean) {
	if (pause.kind === "needs-input") {
		const posting = build && pause.step === "setup";
		return {
			kind: pause.kind,
			posting,
			explanation: posting
				? "Paste the posting text or a public HTTPS link that opens without signing in."
				: "This step needs input to continue.",
		};
	}
	const time = Date.parse(pause.until);
	const rows = limits.safeParse(pause.detail).data?.limited ?? [];
	const match = rows.find((row) => row && Date.parse(row.until) === time);
	return {
		kind: pause.kind,
		provider: match?.connection.label ?? null,
		until: Number.isFinite(time) ? new Date(time) : null,
	};
}

// Publication can renumber the review rounds if another review arrived during this build.
// Ignore only those counters, and require the rest of this run's note to still be on the application.
function hasNote(history: string | null | undefined, savedNote: string | undefined) {
	if (!history || !savedNote) return false;
	const withoutCounters = (text: string) =>
		text.replace(/^(## Reviews \(round |\*\*Why the reviews stopped:\*\* round )\d+/gm, "$1");
	return withoutCounters(history).includes(withoutCounters(savedNote));
}

function elapsed(start: Date | null, end: Date | null) {
	return start && end && end >= start ? end.getTime() - start.getTime() : null;
}

// A rebuild may overwrite the private copy before it finishes. A live ID alone is not evidence of delivery.
const reviewedRound = z
	.object({ sha256: z.hash("sha256"), reviewers: z.array(reviewer), quorum: z.int().positive() })
	.refine((round) => round.reviewers.filter((row) => row.status === "ran").length >= round.quorum);

async function deliveredResume(tx: DbOrTx, run: Run, current: ReadonlyMap<string, unknown>) {
	const setup = z.object({ copyId: z.string().min(1) }).safeParse(current.get("setup")).data;
	if (!run.applicationId || !setup || !reviewedRound.safeParse(current.get("review_1")).success) return null;
	const triage = current.get("triage_1");
	const second = current.get("review_2");
	if (!changes.safeParse(triage).success && !skipped.safeParse(triage).success) return null;
	if (!skipped.safeParse(second).success && !reviewedRound.safeParse(second).success) return null;
	const [live] = await tx
		.select({ id: resume.id, data: resume.data })
		.from(resume)
		.where(
			and(
				eq(resume.id, setup.copyId),
				eq(resume.applicationId, run.applicationId),
				eq(resume.userId, run.userId),
				isLive(resume),
			),
		);
	if (!live) return null;
	const { matchesReviewedData } = await import("../build/reviewed-data");
	try {
		return matchesReviewedData(live.data, Object.fromEntries(current) as NoteOutputs) ? live.id : null;
	} catch {
		// A legacy or malformed result cannot establish the link. The rest of the run stays readable.
		return null;
	}
}

const lastRound = z.object({ round: z.int().positive(), sha256: z.string().min(1) });

/**
 * What the last review round of a finished build left open: who said no or maybe, each with the reason that closes its
 * answer. The steps save only the scores, so the reason comes from the reviewers' own rows.
 */
async function leftOpen(tx: DbOrTx, run: Run, current: ReadonlyMap<string, unknown>) {
	const last = ["review_2", "review_1"].flatMap((key) => lastRound.safeParse(current.get(key)).data ?? [])[0];
	if (!last) return [];
	const r = careerBuildReview;
	const rows = await tx
		.select({ letter: r.letter, verdict: r.verdict, answer: r.answer })
		.from(r)
		.where(
			and(
				eq(r.runId, run.id),
				eq(r.userId, run.userId),
				eq(r.round, last.round),
				eq(r.pdfSha256, last.sha256),
				eq(r.status, "ran"),
				inArray(r.verdict, ["no", "maybe"]),
			),
		)
		.orderBy(sql`length(${r.letter})`, r.letter);
	return rows.flatMap(({ letter, verdict, answer }) =>
		verdict === "no" || verdict === "maybe" ? [{ letter, verdict, reason: readReviewReason(answer ?? "") }] : [],
	);
}

export async function presentRun(tx: DbOrTx, run: Run, steps: Step[], current: ReadonlyMap<string, unknown>) {
	const build = run.procedure === RESUME_PACKAGE;
	const search = run.procedure === ROLE_SEARCH;
	const review = run.procedure === INTERVIEW_PREP;
	const [owner] = review ? await tx.select({ timezone: user.timezone }).from(user).where(eq(user.id, run.userId)) : [];
	const [job] = run.applicationId
		? await tx
				.select({ company: application.company, role: application.role, notes: application.targetingNotes })
				.from(application)
				.where(and(eq(application.id, run.applicationId), activeApplications(run.userId)))
		: [];
	const done = job && build && run.status === "completed" && current.has("finish");
	const notes = done ? note.safeParse(current.get("finish")).data?.targetingNotes : undefined;
	const pause = run.status === "paused" ? run.pauseReason : null;
	const failed = run.status === "failed";
	const why = failed ? failure(run.error) : null;
	const stopped = pause
		? steps.find((s) => s.key === pause.step)
		: failed
			? (steps.find((s) => s.status === "failed") ??
				(build && current.has("finish") ? steps.find((s) => s.key === "finish") : undefined))
			: undefined;
	const now = new Date();
	const finishedAt = failed || run.status === "completed" || run.status === "canceled" ? run.updatedAt : null;
	const startedAt = steps.reduce<Date | null>(
		(first, s) => (s.startedAt && (!first || s.startedAt < first) ? s.startedAt : first),
		null,
	);
	const open = done ? await leftOpen(tx, run, current) : [];
	const display = {
		subject: job ? { company: job.company, role: job.role } : null,
		startedAt,
		finishedAt,
		durationMs: elapsed(startedAt, finishedAt ?? now),
		stoppedAt: stopped?.position ?? null,
		kept: steps.filter((s) => s.status === "done").map((s) => s.position),
		failure: why?.text ?? null,
		failureCode: why?.code ?? null,
		failureValues: why?.values ?? null,
		...(failed && search && !(await canRetrySearch(tx, run)) ? { retryable: false } : {}),
		pause: pause ? pauseInfo(pause, build) : null,
		switch: await modelSwitch(tx, run, steps),
		...(open.length ? { leftOpen: open } : {}),
		delivered: {
			resumeId: notes ? await deliveredResume(tx, run, current) : null,
			targetingNote: hasNote(job?.notes, notes),
		},
	};
	const projected = await Promise.all(
		steps.map(async (step) => {
			const output = current.get(step.key) ?? null;
			const members = build || review ? await reviewMembers(tx, run, step, current) : [];
			const did = build
				? summary(step.key, output, members)
				: review
					? reviewSummary(step, output, members, owner?.timezone ?? "UTC")
					: search
						? searchSummary(step.key, output)
						: null;
			const end =
				step.status === "done" || step.status === "failed"
					? step.finishedAt
					: step.status === "running"
						? now
						: pause && stopped === step
							? run.updatedAt
							: null;
			return {
				...step,
				error: savedError(step.error),
				output: search ? searchOutput(step.key, output) : output,
				display: {
					label: stepLabel(step.key, step.position, run.procedure),
					summary: did && summaryText(did),
					summaryCode: did,
					model: step.status === "done" ? (modelName.safeParse(step.model).data ?? null) : null,
					durationMs: elapsed(step.startedAt, end),
					members,
				},
			};
		}),
	);
	return { ...run, error: savedError(run.error), display, steps: projected };
}
