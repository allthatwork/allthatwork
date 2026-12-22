import type { runMemberSchema } from "../../dto/runs";
import type { NoteOutputs } from "../build/note";
import type { FindOutput } from "../search/roles";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { RunPause } from "@reactive-resume/schema/runs";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { reviewerLetter } from "@reactive-resume/ai/build-models";
import { application, careerBuildReview, type careerRun, type careerRunStep, resume } from "@reactive-resume/db/schema";
import { targetingReviewSchema } from "@reactive-resume/schema/applications/data";
import { buildClassificationSchema } from "@reactive-resume/schema/build";
import { BUILD_MODELS_LIST_MAX } from "@reactive-resume/schema/career";
import { activeApplications } from "../applications/access";
import {
	CALL_TIMEOUT_PREFIX,
	DRAFT_UNREADABLE,
	EDITOR_BROKE_RULE,
	EDITOR_UNREADABLE,
	LANES_CHANGED,
	lengthMessage,
	REVIEW_TIMEOUT,
	SHARED_ID,
	SUPPORT_REFUSED,
	TRIAGE_BROKE_RULE,
	TRIAGE_UNREADABLE,
} from "../build/errors";
import { COPY_GONE, COPY_PUBLIC, RESUME_PACKAGE } from "../build/procedure";
import { isLive } from "../documents/live";
import {
	CONNECTION_CHANGED,
	NO_KNOWLEDGE,
	NO_TARGET_ROLES,
	REPLIES_UNREADABLE,
	SEARCH_CHANGED,
	SEARCH_FAILED,
	SEARCH_TIMED_OUT,
} from "../search/errors";
import { ROLE_SEARCH } from "../search/procedure";
import { canRetrySearch } from "../search/retry";

type Run = typeof careerRun.$inferSelect;
type Step = typeof careerRunStep.$inferSelect;
type Member = z.infer<typeof runMemberSchema>;

export const stepLabel = (key: string, position: number, procedure: string = RESUME_PACKAGE) =>
	labels.get(procedure)?.get(key) ?? `Step ${position + 1}`;

const buildLabels = {
	setup: "Save the posting",
	draft: "Draft",
	fit_draft: "Fit the draft",
	mechanical_draft: "Check the draft",
	editor: "Editor",
	fit_editor: "Fit the edited resume",
	mechanical_editor: "Check the edited resume",
	review_1: "Review round 1",
	triage_1: "Triage",
	fit_triage: "Fit the revised resume",
	mechanical_triage: "Check the revised resume",
	review_2: "Review round 2",
	answers: "Application answers",
	finish: "Finish",
};
const searchLabels = {
	setup: "Check your preferences",
	find: "Look for new roles",
	shortlist: "Pick which to read",
	read: "Check they're open",
	terms: "Read the terms",
	score: "Score against Knowledge",
	finish: "Finish",
};
const labels = new Map([
	[RESUME_PACKAGE, new Map(Object.entries(buildLabels))],
	[ROLE_SEARCH, new Map(Object.entries(searchLabels))],
]);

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
function memberNote(result: z.infer<typeof reviewer>, waiting: boolean) {
	if (result.status === "limited") {
		return waiting && result.limitedUntil && result.limitedUntil.getTime() > Date.now()
			? "Waiting for the provider limit to reset."
			: "The provider limit prevented a review.";
	}
	if (result.status === "failed") return "No review was recorded.";
	return result.independent === false ? "Shares a model with another contributor." : null;
}

export function membersOf(rows: unknown[], waiting = false): Member[] {
	return rows.flatMap((row) => {
		const result = reviewer.safeParse(row).data;
		if (!result) return [];
		const ran = result.status === "ran";
		return [
			{
				letter: result.letter,
				status: result.status,
				score: ran ? (result.fit ?? null) : null,
				verdict: ran ? (result.verdict ?? null) : null,
				model: result.answeredModel ?? result.model ?? null,
				note: memberNote(result, waiting),
			},
		];
	});
}

const roundResult = z.object({ reviewers: z.array(z.unknown()) });
const hash = z.object({ sha256: z.string().min(1) });
const firstRound = z.object({ firstReviewRound: targetingReviewSchema.shape.round });
/** The round a review step saves its rows under, from setup's output; null for another step or an unreadable setup. */
export function reviewRound(key: string, setup: unknown) {
	const first = firstRound.safeParse(setup).data?.firstReviewRound;
	if (first === undefined || (key !== "review_1" && key !== "review_2")) return null;
	return first + Number(key === "review_2");
}

async function reviewMembers(tx: DbOrTx, run: Run, step: Step, current: ReadonlyMap<string, unknown>) {
	if (step.key !== "review_1" && step.key !== "review_2") return [];
	if (step.status === "done") return membersOf(roundResult.safeParse(step.output).data?.reviewers ?? []);
	if (!step.startedAt || step.status === "stale" || (step.status === "pending" && !step.pauseReason)) return [];
	// The round can pause before it produces an output. Count only rows for the PDF this round actually read.
	const round = reviewRound(step.key, current.get("setup"));
	const fit = hash.safeParse(current.get(step.key === "review_2" ? "fit_triage" : "fit_editor")).data;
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
	return membersOf(rows, waiting);
}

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

function summary(key: string, output: unknown, members: Member[]) {
	if (members.length)
		return `${members.filter((member) => member.status === "ran").length} of ${members.length} recorded reviewers answered.`;
	if (!output) return null;
	if (skipped.safeParse(output).success) return "Skipped.";
	switch (key) {
		case "setup":
			return saved.safeParse(output).success ? "Posting saved." : null;
		case "draft": {
			const draft = classification.safeParse(output).data;
			return draft
				? { "core-fit": "Core fit.", intersection: "Intersection.", stretch: "Stretch." }[draft.classification]
				: null;
		}
		case "fit_draft":
		case "fit_editor":
		case "fit_triage": {
			const length = fitResult.safeParse(output).data?.measure.checks.length;
			return length ? `Pages: ${length.pageCount} of ${length.targetPages} targeted.` : null;
		}
		case "mechanical_draft":
		case "mechanical_editor":
		case "mechanical_triage": {
			const match = matchResult.safeParse(output).data?.jobMatch;
			return match ? `${match.matched} of ${match.total} terms matched.` : null;
		}
		case "editor":
		case "triage_1": {
			const result = changes.safeParse(output).data;
			return result ? (result.changed ? "Revised the draft." : "No changes to the draft.") : null;
		}
		case "answers": {
			const count = drafted.safeParse(output).data?.answers.length;
			if (count === undefined) return null;
			return count ? `${count} ${count === 1 ? "answer" : "answers"} drafted.` : "No answers drafted.";
		}
		case "finish":
			return note.safeParse(output).success ? "Prepared the targeting note." : null;
		default:
			return null;
	}
}

const roles = (count: number) => `${count} ${count === 1 ? "role" : "roles"}`;
const counted = (counts: [number, string][]) =>
	`${counts
		.filter(([count], index) => index === 0 || count > 0)
		.map(([count, what]) => `${count} ${what}`)
		.join(", ")}.`;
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

/** One line for each finished step of an AI search. A count of zero is left out, except the first. */
function searchSummary(key: string, output: unknown) {
	switch (key) {
		case "setup": {
			const wanted = targets.safeParse(output).data?.targetRoles.length;
			if (wanted) return `Looking for ${wanted} target ${wanted === 1 ? "role" : "roles"}.`;
			// A search from before it looked for roles itself chose them here.
			const result = picked.safeParse(output).data;
			return result ? (result.roles.length ? `Chose ${roles(result.roles.length)}.` : "No roles to read.") : null;
		}
		case "find": {
			const result = looked.safeParse(output).data;
			if (!result) return null;
			const titles = result.batches.flat().length;
			const { web } = result;
			return [
				counted([
					[titles, titles === 1 ? "new title" : "new titles"],
					[result.over, "past the limit"],
					[result.dropped.reduce((sum, { count }) => sum + count, 0), "dropped on pay or office days"],
					[
						result.failed.length,
						result.failed.length === 1 ? "company couldn't be read" : "companies couldn't be read",
					],
				]),
				web ? "" : "Web search was skipped.",
				web?.failed ? `${web.failed} web ${web.failed === 1 ? "search" : "searches"} failed.` : "",
				web?.cutShort ? "Web search was cut short." : "",
			]
				.filter(Boolean)
				.join(" ");
		}
		case "shortlist": {
			const result = shortlisted.safeParse(output).data;
			return result
				? counted([
						[result.picked, "picked"],
						[result.roles.length, "to read now"],
						[result.waiting, "waiting for the next search"],
						[result.missed, "not looked at"],
					])
				: null;
		}
		case "read": {
			const result = opened.safeParse(output).data;
			if (!result) return null;
			const open = result.roles.filter((role) => role.openChecked).length;
			return counted([
				[open, "open"],
				[result.closed, "closed"],
				[result.roles.length - open + result.unread, "couldn't be checked"],
				[result.notOne, "not a posting"],
				[result.known, "already known"],
			]);
		}
		case "terms": {
			const result = termsRead.safeParse(output).data;
			return result
				? counted([
						[result.read, "read"],
						[result.kept, "read before"],
						[result.failed, "failed"],
						[result.left, "left for the next search"],
					])
				: null;
		}
		case "score": {
			const result = scored.safeParse(output).data;
			return result
				? counted([
						[result.scored, "scored"],
						[result.leftOut, "left out by a dealbreaker"],
						[result.failed, "failed"],
						[result.left, "left for the next search"],
					])
				: null;
		}
		case "finish": {
			const result = found.safeParse(output).data;
			return result
				? counted([
						[result.terms, "with terms"],
						[result.scored, "scored"],
						[result.good, "at or above your lowest score"],
						[result.leftOut, "left out by a dealbreaker"],
						[result.closed, "closed"],
						[result.failed, "failed"],
						[result.left, "left for the next search"],
					])
				: null;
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

const safeErrors = new Set([
	LANES_CHANGED,
	COPY_GONE,
	COPY_PUBLIC,
	"The posting is closed.",
	"The application is gone.",
	"Add an AI connection and test it, then retry the build.",
	"Create a resume for the build to start from.",
	"The AI request failed. Check your connection and retry the build.",
	"The worker stopped while running this step.",
	"The procedure changed since this run started.",
	"This run's procedure no longer exists.",
	"This build's resume copy is locked. Unlock it, then retry the build.",
	"The package and earlier results do not fit on this application. Check the targeting note and reviews.",
	CONNECTION_CHANGED,
	NO_KNOWLEDGE,
	NO_TARGET_ROLES,
	REPLIES_UNREADABLE,
	SEARCH_TIMED_OUT,
	SEARCH_CHANGED,
	SEARCH_FAILED,
]);
export function failure(error: string | null) {
	if (error && safeErrors.has(error)) return error;
	// Every failure is a sentence: more text follows it on the job and in the report.
	if (error && /^Status [45]\d\d$/.test(error)) return `${error}.`;
	const length = error && lengthMessage(error);
	if (length) return length;
	// A short round lists why each reviewer failed, so a reviewer that ran out of time names the limit too.
	if (
		error?.startsWith(CALL_TIMEOUT_PREFIX) ||
		(error?.startsWith("Fewer reviewers answered") && error.includes(CALL_TIMEOUT_PREFIX))
	)
		return "The AI request timed out. Raise the time limit for one build call in Settings → AI → AI limits, or use a faster model, then retry this step.";
	if (error?.startsWith(EDITOR_UNREADABLE)) return `${EDITOR_UNREADABLE} Retry to ask the editor for a new reply.`;
	if (error?.startsWith(TRIAGE_UNREADABLE)) return `${TRIAGE_UNREADABLE} Retry to ask for a new triage reply.`;
	if (error?.startsWith(TRIAGE_BROKE_RULE))
		return "A triage edit failed the claim check. Retry asks triage again. After changing facts or rules, choose Start over.";
	if (error?.startsWith("reviewer ") && error.includes(REVIEW_TIMEOUT))
		return "Too few reviews came in after 24 hours. Check your provider limits before retrying.";
	if (error?.startsWith(EDITOR_BROKE_RULE)) return "The editor made a change that failed the claim check.";
	if (error?.startsWith(SHARED_ID))
		return `${SHARED_ID} an id, so the build can't tell them apart. Re-create one of them in the resume, then choose Start over.`;
	if (
		error?.startsWith(DRAFT_UNREADABLE) ||
		// How runs that failed before said it.
		error?.startsWith("The claim gate refused the draft twice: The reply must be one JSON object")
	)
		return "The model's answer couldn't be read. Retry to ask again. If it keeps failing, choose another model for the writer in Settings and start over.";
	if (error?.startsWith("The claim gate refused")) return "The draft failed the claim check.";
	if (error?.startsWith(SUPPORT_REFUSED))
		return "The draft states something your facts don't support. Retry writes a new draft. After changing facts, choose Start over.";
	// Runs that failed before the messages above.
	if (error?.startsWith("The layout still fails after three fixes:"))
		return "The resume did not fit after layout adjustments.";
	if (error?.startsWith("Fewer reviewers answered")) return "Too few reviewers answered.";
	if (error?.startsWith("The resume copy is no longer")) return "The reviewed resume changed. Start a new build.";
	return "The run could not finish.";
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

export async function presentRun(tx: DbOrTx, run: Run, steps: Step[], current: ReadonlyMap<string, unknown>) {
	const build = run.procedure === RESUME_PACKAGE;
	const search = run.procedure === ROLE_SEARCH;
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
	const display = {
		subject: job ? { company: job.company, role: job.role } : null,
		startedAt,
		finishedAt,
		durationMs: elapsed(startedAt, finishedAt ?? now),
		stoppedAt: stopped?.position ?? null,
		kept: steps.filter((s) => s.status === "done").map((s) => s.position),
		failure: failed ? failure(run.error) : null,
		...(failed && search && !(await canRetrySearch(tx, run)) ? { retryable: false } : {}),
		pause: pause ? pauseInfo(pause, build) : null,
		delivered: {
			resumeId: notes ? await deliveredResume(tx, run, current) : null,
			targetingNote: hasNote(job?.notes, notes),
		},
	};
	const projected = await Promise.all(
		steps.map(async (step) => {
			const output = current.get(step.key) ?? null;
			const members = build ? await reviewMembers(tx, run, step, current) : [];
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
				output: search ? searchOutput(step.key, output) : output,
				display: {
					label: stepLabel(step.key, step.position, run.procedure),
					summary: build ? summary(step.key, output, members) : search ? searchSummary(step.key, output) : null,
					model: step.status === "done" ? (modelName.safeParse(step.model).data ?? null) : null,
					durationMs: elapsed(step.startedAt, end),
					members,
				},
			};
		}),
	);
	return { ...run, display, steps: projected };
}
