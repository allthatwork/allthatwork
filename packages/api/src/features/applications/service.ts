import type { ApplicationDocumentKind, EditableFields, ExpectedBuild } from "../../dto/application";
import type { DbOrTx } from "@reactive-resume/db/client";
import type {
	AiMetadata,
	ApplicationClosedReason,
	ApplicationStatus,
	ApplicationTimelineEntry,
	InterviewDetails,
	TargetingQuestion,
	TargetingQuestionStatus,
} from "@reactive-resume/schema/applications/data";
import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/client";
import { and, arrayContains, asc, count, desc, eq, getTableColumns, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as schema from "@reactive-resume/db/schema";
import { lintResumeForAts } from "@reactive-resume/resume/ats";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { latestStageEntryId, targetingFitOf } from "@reactive-resume/schema/applications/data";
import { SUBMITTED_DOCUMENT_LOCKED } from "@reactive-resume/schema/applications/errors";
import { isDateOnlyFollowUp } from "@reactive-resume/schema/applications/follow-up";
import { canLogFollowUp, isFollowUpDue } from "@reactive-resume/schema/applications/next-step";
import { canonicalOpportunityUrl } from "@reactive-resume/schema/applications/posting-url";
import { dayKey, recordedDay } from "@reactive-resume/schema/applications/recorded-day";
import { careerWorkspaceDataSchema, EMPTY_WORKSPACE } from "@reactive-resume/schema/career";
import { coverLetterSchema } from "@reactive-resume/schema/cover-letter/data";
import { generateId } from "@reactive-resume/utils/string";
import { requestRunCancellation } from "../agent/cancellation";
import { protectedResumeId } from "../build/copy-link";
import { prepareRunAt } from "../career/scheduling";
import { coverLetterService, linkLetterToApplication } from "../cover-letters/service";
import { writeLetterVersion } from "../cover-letters/versions";
import { linkApplicationDirectory, lockDirectoryOwner } from "../directory/links";
import { isLive } from "../documents/live";
import { idInUse, isRetriedCreate, lockUser, recordCreateRequest } from "../documents/ownership";
import { resumeService } from "../resume/service";
import { writeVersion } from "../resume/version-history";
import { cancelRunsOf, settleBuildStatus } from "../runs/card-builds";
import { getStorageService, uploadFile } from "../storage/service";
import { activeApplications } from "./access";
import { snapshotSentAnswers } from "./answers";
import { assertUntrackedPosting, findTrackedPosting } from "./duplicates";
import { entryAtOnLocalDay } from "./entry-date";
import { accountTimezone, syncFollowUp } from "./follow-up";
import { applicationTransitionValues, ensureApplicationPipeline, savedStageOf } from "./lanes";
import { referralContact } from "./referral";

/**
 * Saves a new application inside the caller's transaction, under the user's lock: Add application, and Copy for a job
 * when the job is saved with its copy. Returns its ID. With a client-chosen ID, `request` is what the client asked for:
 * a retry of the same request returns the application without saving again, and any other use of the ID is refused.
 */
export async function insertApplication(
	tx: DbOrTx,
	input: {
		userId: string;
		id?: string | undefined;
		request?: unknown;
		fields: EditableFields & { company: string; role: string };
		stage?: {
			status?: ApplicationStatus | undefined;
			laneId?: string | undefined;
			closedReason?: ApplicationClosedReason | null | undefined;
		};
		at?: Date;
	},
) {
	const id = input.id ?? generateId();
	const fields = stampAssessments(input.fields, new Date());
	const created = input.id ? { table: "application" as const, id, userId: input.userId, request: input.request } : null;
	await lockUser(tx, input.userId);
	if (created && (await isRetriedCreate(tx, created))) return id;
	await assertUntrackedPosting(tx, input.userId, fields.sourceUrl);
	const { values } = await applicationTransitionValues(tx, input.userId, input.stage ?? {}, undefined, input.at);
	const [row] = await tx
		.insert(schema.application)
		.values({
			id,
			userId: input.userId,
			...fields,
			...(fields.targetingQuestions?.length
				? {
						targetingQuestions: mergeTargetingQuestions(
							[],
							fields.targetingQuestions,
							await settledTopicsElsewhere(tx, input.userId),
						),
					}
				: {}),
			followUpDateOnly:
				fields.followUpDateOnly ??
				isDateOnlyFollowUp({
					followUpAt: fields.followUpAt ?? null,
					followUpDateOnly: fields.followUpDateOnly,
				}),
			...values,
		})
		.onConflictDoNothing({ target: schema.application.id })
		.returning();
	// Another account took this ID since the check above; the lock only queues one user's own requests.
	if (!row) throw idInUse();
	if (created) await recordCreateRequest(tx, created);
	await recordSentResume(await linkApplicationDirectory(tx, row), tx);
	if (row.coverLetterId)
		await linkLetterToApplication(tx, { userId: input.userId, letterId: row.coverLetterId, applicationId: row.id });
	if (row.followUpAt) await syncFollowUp(tx, row);
	return id;
}

function timelineDate(value: Date | string): Date {
	return value instanceof Date ? value : new Date(value);
}

/** A day typed as YYYY-MM-DD, stored at noon UTC: a day picked by hand, that day in any timezone. */
function atFromDateString(date: string): Date {
	const [year, month, day] = date.split("-").map(Number);
	if (!year || !month || !day) throw new ORPCError("BAD_REQUEST", { message: "Enter the date as YYYY-MM-DD." });
	const parsed = new Date(Date.UTC(year, month - 1, day, 12));
	if (timelineDay(parsed) !== date) throw new ORPCError("BAD_REQUEST", { message: "Enter the date as YYYY-MM-DD." });
	return parsed;
}

function localDayAt(date: string, existing: Date | string, timeZone: string): Date {
	const at = entryAtOnLocalDay(date, timelineDate(existing), timeZone);
	if (!at) throw new ORPCError("BAD_REQUEST", { message: "Enter the date as YYYY-MM-DD." });
	return at;
}

function noteEntry(text: string, date?: string): Extract<ApplicationTimelineEntry, { type: "note" }> {
	return { id: generateId(), type: "note", text, at: date ? atFromDateString(date) : new Date() };
}

function interviewAt(value: string): Date {
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime()))
		throw new ORPCError("BAD_REQUEST", { message: "Enter a valid interview date and time." });
	return parsed;
}

function interviewEntry(at: string, details: InterviewDetails): ApplicationTimelineEntry {
	return { id: generateId(), type: "interview", at: interviewAt(at), ...details };
}

function timelineDay(value: Date | string) {
	return dayKey(timelineDate(value), "UTC");
}

function sortTimeline(activity: ApplicationTimelineEntry[]): ApplicationTimelineEntry[] {
	return [...activity].sort(
		(a, b) =>
			new Date(b.at).getTime() - new Date(a.at).getTime() ||
			(b.type === "stage" ? (b.writeSequence ?? 0) : 0) - (a.type === "stage" ? (a.writeSequence ?? 0) : 0),
	);
}

/** Lane-only transitions also anchor the current stage. Retirement preserves the last event's identity. */
function currentStageAnchor(activity: ApplicationTimelineEntry[], status: ApplicationStatus) {
	const id = latestStageEntryId(activity);
	return (
		activity.find((entry) => entry.id === id && entry.type === "stage" && entry.stage === status) ??
		sortTimeline(activity).find((entry) => entry.type === "stage" && entry.stage === status)
	);
}

/** The account's timezone: the app shows timeline days in it, so date edits and their checks read days in it too. */
async function accountTimeZone(tx: DbOrTx, userId: string) {
	const [owner] = await tx
		.select({ timezone: schema.user.timezone })
		.from(schema.user)
		.where(eq(schema.user.id, userId));
	return owner?.timezone ?? "UTC";
}

function assertCurrentStageAnchorLatest(
	activity: ApplicationTimelineEntry[],
	status: ApplicationStatus,
	timeZone: string,
	anchorId?: string,
) {
	// Capture identity before editing dates; re-resolving after a date edit could select another lane's event.
	const anchor = anchorId ? activity.find((entry) => entry.id === anchorId) : currentStageAnchor(activity, status);
	if (!anchor)
		throw new ORPCError("BAD_REQUEST", {
			message: "This application's timeline is missing its current stage. Reload the application and try again.",
		});
	if (anchor.type === "stage" && anchor.dateUnknown) return;
	// Days as the app shows them: a day picked by hand in UTC, anything else in the account's timezone.
	const anchorDay = recordedDay(anchor.at, timeZone);
	if (
		activity.some(
			(entry) => entry.type === "stage" && !entry.dateUnknown && recordedDay(entry.at, timeZone) > anchorDay,
		)
	) {
		throw new ORPCError("BAD_REQUEST", { message: "Choose a current stage date on or after the other stage dates." });
	}
}

function appliedAtFromTimeline(activity: ApplicationTimelineEntry[], fallback: Date): Date {
	const sorted = sortTimeline(activity).filter(
		(entry) => entry.type !== "stage" || entry.canonicalTransition !== false,
	);
	const applied = sorted.find((entry) => entry.type === "stage" && entry.stage === "applied");
	const fallbackEntry = sorted.at(-1);
	return applied ? timelineDate(applied.at) : fallbackEntry ? timelineDate(fallbackEntry.at) : fallback;
}

export function stampAssessments<T extends EditableFields>(fields: T, now: Date): T & { targetingFit?: number | null } {
	const written = (...values: unknown[]) => values.some((value) => value !== undefined && value !== null);
	return {
		...fields,
		...(fields.targetingReviews !== undefined ? { targetingFit: targetingFitOf(fields.targetingReviews) } : {}),
		...(fields.searchAt === undefined && written(fields.searchFit, fields.searchNotes) ? { searchAt: now } : {}),
		...(fields.targetingAt === undefined &&
		written(
			fields.targetingNotes,
			fields.targetingReviews?.length ? fields.targetingReviews : undefined,
			fields.targetingPrimaryLane,
			fields.targetingSecondaryLane,
			fields.targetingQuestions?.length ? fields.targetingQuestions : undefined,
		)
			? { targetingAt: now }
			: {}),
	};
}

const questionKey = (question: Pick<TargetingQuestion, "question">) =>
	question.question.trim().replace(/\s+/g, " ").toLowerCase();

export type SettledTopic = Pick<TargetingQuestion, "status" | "answer" | "factId" | "answeredAt"> & {
	answeredOn: NonNullable<TargetingQuestion["answeredOn"]>;
};

export function mergeTargetingQuestions(
	current: TargetingQuestion[],
	incoming: TargetingQuestion[],
	elsewhere: ReadonlyMap<string, SettledTopic> = new Map(),
): TargetingQuestion[] {
	const settled = current.filter((question) => question.status !== "open");
	const settledIds = new Set(settled.map((question) => question.id));
	const settledText = new Set(settled.map(questionKey));
	const settledTopics = new Set(settled.flatMap((question) => (question.topic ? [question.topic] : [])));
	const fresh = incoming
		.filter(
			(question) =>
				!settledIds.has(question.id) &&
				!settledText.has(questionKey(question)) &&
				!(question.topic && settledTopics.has(question.topic)),
		)
		.map((question) => {
			const prior = question.topic && question.status === "open" ? elsewhere.get(question.topic) : undefined;
			return prior ? { ...question, ...prior } : question;
		});
	return [...settled, ...fresh];
}

async function settledTopicsElsewhere(client: DbOrTx, userId: string, exceptId?: string) {
	const rows = await client
		.select({
			id: schema.application.id,
			company: schema.application.company,
			questions: schema.application.targetingQuestions,
		})
		.from(schema.application)
		.where(
			and(
				activeApplications(userId),
				sql`jsonb_path_exists(${schema.application.targetingQuestions}, '$[*] ? (@.topic != null && @.status != "open")')`,
			),
		);
	const settled = new Map<string, SettledTopic>();
	for (const row of rows) {
		if (row.id === exceptId) continue;
		for (const question of row.questions) {
			if (!question.topic || question.status === "open" || question.answeredOn || settled.has(question.topic)) continue;
			settled.set(question.topic, {
				status: question.status,
				answer: question.answer,
				factId: question.factId,
				answeredAt: question.answeredAt,
				answeredOn: { applicationId: row.id, company: row.company },
			});
		}
	}
	return settled;
}

const { targetingNotes: _targetingNotes, ...listColumns } = getTableColumns(schema.application);

// All reads/writes filter on userId — the single ownership guard every route funnels through.
async function requireOwned(id: string, userId: string, client: DbOrTx = db) {
	const [row] = await client
		.select()
		.from(schema.application)
		.where(and(eq(schema.application.id, id), activeApplications(userId)));
	if (!row) throw new ORPCError("NOT_FOUND");
	return row;
}

export async function assertApplicationVersion(
	reader: DbOrTx,
	userId: string,
	expected: { id: string; updatedAt: Date },
) {
	const [current] = await reader
		.select({ updatedAt: schema.application.updatedAt })
		.from(schema.application)
		.where(and(eq(schema.application.id, expected.id), activeApplications(userId)))
		.for("share");
	if (!current) throw new ORPCError("NOT_FOUND");
	if (current.updatedAt.getTime() !== expected.updatedAt.getTime())
		throw new ORPCError("CONFLICT", { message: "The application changed. Review it and try again." });
}

async function assertOwnedResume(userId: string, resumeId: string | null | undefined) {
	if (!resumeId) return;
	await resumeService.getById({ id: resumeId, userId });
}

async function assertOwnedCoverLetter(userId: string, coverLetterId: string | null | undefined) {
	if (!coverLetterId) return;
	await coverLetterService.getById({ id: coverLetterId, userId });
}

// Stages at which an application has been sent.
const SENT_STAGES = new Set<ApplicationStatus>(["applied", "screening", "interview", "offer"]);

/** Whether a stage means the application has already been sent (and so carries a submission record). */
const isSentStage = (status: ApplicationStatus) => SENT_STAGES.has(status);

type ApplicationRow = typeof schema.application.$inferSelect;

type SubmissionHistory = Pick<
	ApplicationRow,
	"status" | "activity" | "sentResumeVersionId" | "sentCoverLetterVersionId" | "submittedAt"
>;

/**
 * Whether this application has already been submitted at any point in its life. The immediate status alone is not
 * enough: a Closed job may have been Applied earlier, and reopening it must not turn a late-linked draft into a new
 * sent receipt. `submittedAt` is durable (timeline edits cannot remove it); sent versions and a stage entry in a sent
 * stage are fallbacks for rows created before the marker existed. appliedAt is not sound (Saved rows carry a default).
 */
export const hasSubmitted = (row: SubmissionHistory) =>
	row.submittedAt != null ||
	isSentStage(row.status) ||
	Boolean(row.sentResumeVersionId) ||
	Boolean(row.sentCoverLetterVersionId) ||
	row.activity.some((entry) => entry.type === "stage" && isSentStage(entry.stage));

/**
 * Once an application has been sent (Applied or later), its linked resume is saved as a "sent" version, named after
 * the company, with its Check score at the time, and so is its linked letter. The application keeps pointing at
 * them, so it can open exactly what went out while the documents move on.
 */
export async function recordSentResume(
	row: ApplicationRow,
	client: DbOrTx,
	previouslySubmitted = false,
): Promise<ApplicationRow> {
	if (!SENT_STAGES.has(row.status)) return row;
	const changes: Partial<ApplicationRow> = {};
	const recordedAt = row.submittedAt ?? new Date();
	// The first sent snapshot also fixes the durable lifetime submission marker. Later timeline edits cannot erase it.
	if (!row.submittedAt) changes.submittedAt = recordedAt;
	const [workspace] = await client
		.select()
		.from(schema.careerWorkspace)
		.where(and(eq(schema.careerWorkspace.applicationId, row.id), eq(schema.careerWorkspace.userId, row.userId)));
	if (!workspace?.submissionReview && !row.submittedAt && !previouslySubmitted) {
		const data = careerWorkspaceDataSchema.parse({ ...EMPTY_WORKSPACE, ...workspace?.data });
		const submissionReview = {
			at: recordedAt.toISOString(),
			checklist: [...data.checklist],
			documents: Boolean(row.resumeId || row.coverLetterId || row.resumeFileUrl || row.coverLetterUrl),
			answers: data.answers.length > 0,
			answerVersionId: null,
			stageEntryId:
				row.activity.findLast(
					(entry) => entry.type === "stage" && entry.stage === "applied" && entry.canonicalTransition !== false,
				)?.id ?? null,
		};
		await client
			.insert(schema.careerWorkspace)
			.values({ applicationId: row.id, userId: row.userId, data, submissionReview })
			// Recording review metadata must not make unchanged answers look edited after submission.
			.onConflictDoUpdate({
				target: schema.careerWorkspace.applicationId,
				set: { submissionReview, updatedAt: sql`${schema.careerWorkspace.updatedAt}` },
			});
	}

	if (row.resumeId && !row.sentResumeVersionId) {
		const [resume] = await client
			.select()
			.from(schema.resume)
			.where(and(eq(schema.resume.id, row.resumeId), eq(schema.resume.userId, row.userId), isLive(schema.resume)))
			.for("update");
		if (!resume)
			throw new ORPCError("NOT_FOUND", { message: "The linked resume is unavailable. Restore it before submitting." });
		const version = await writeVersion(client, {
			resumeId: row.resumeId,
			userId: row.userId,
			data: resume.data,
			aiOperationIds: resume.aiOperationIds,
			kind: "sent",
			name: row.company,
		});
		changes.sentResumeVersionId = version.id;
		changes.sentCheckScore = lintResumeForAts(resume.data).score;
	}

	// The letter sent with it is kept the same way.
	if (row.coverLetterId && !row.sentCoverLetterVersionId) {
		const [stored] = await client
			.select()
			.from(schema.coverLetter)
			.where(
				and(
					eq(schema.coverLetter.id, row.coverLetterId),
					eq(schema.coverLetter.userId, row.userId),
					isLive(schema.coverLetter),
				),
			)
			.for("update");
		if (!stored)
			throw new ORPCError("NOT_FOUND", { message: "The linked letter is unavailable. Restore it before submitting." });
		const letter = coverLetterSchema.parse(stored);
		if (letter.sourceResumeId && (letter.senderLinked || letter.designLinked)) {
			const [source] = await client
				.select()
				.from(schema.resume)
				.where(
					and(eq(schema.resume.id, letter.sourceResumeId), eq(schema.resume.userId, row.userId), isLive(schema.resume)),
				)
				.for("update");
			if (source) {
				const linked = copyCoverLetterStyle(source.data, letter.style.sectionId, letter.style.itemId);
				letter.style = {
					...letter.style,
					...(letter.senderLinked ? { basics: linked.basics, picture: linked.picture } : {}),
					...(letter.designLinked ? { metadata: linked.metadata } : {}),
				};
			}
		}
		const version = await writeLetterVersion(client, { letter, userId: row.userId, kind: "sent", name: row.company });
		changes.sentCoverLetterVersionId = version.id;
	}

	if (Object.keys(changes).length === 0) return row;
	const [updated] = await client
		.update(schema.application)
		.set(changes)
		.where(eq(schema.application.id, row.id))
		.returning();
	return updated ?? row;
}

async function assertOwnedResumes(userId: string, resumeIds: (string | null | undefined)[]) {
	const uniqueResumeIds = [...new Set(resumeIds.filter((id): id is string => !!id))];
	await Promise.all(uniqueResumeIds.map((resumeId) => assertOwnedResume(userId, resumeId)));
}

function storageKeyFromApplicationUrl(userId: string, value: string | null | undefined) {
	if (!value) return null;

	let pathname: string;
	try {
		pathname = value.startsWith("/") ? value : new URL(value).pathname;
	} catch {
		return null;
	}

	// Only the single file uploadFile writes (pictures/<uuid>.pdf, older ones <timestamp>.pdf): an edited URL
	// must never point delete at a folder or another kind of file.
	const key = pathname.match(/^\/(?:api\/)?(uploads\/[^/]+\/pictures\/[\w-]+\.pdf)$/)?.[1];
	return key?.startsWith(`uploads/${userId}/`) ? key : null;
}

async function deleteApplicationAttachments(
	userId: string,
	applications: Pick<EditableFields, "resumeFileUrl" | "coverLetterUrl" | "postingFileUrl">[],
) {
	const candidateKeys = [
		...new Set(
			applications.flatMap((application) => [
				storageKeyFromApplicationUrl(userId, application.resumeFileUrl),
				storageKeyFromApplicationUrl(userId, application.coverLetterUrl),
				storageKeyFromApplicationUrl(userId, application.postingFileUrl),
			]),
		),
	].filter((key): key is string => !!key);

	if (candidateKeys.length === 0) return;

	const remainingApplications = await db
		.select({
			resumeFileUrl: schema.application.resumeFileUrl,
			coverLetterUrl: schema.application.coverLetterUrl,
			postingFileUrl: schema.application.postingFileUrl,
		})
		.from(schema.application)
		.where(eq(schema.application.userId, userId));

	const referencedKeys = new Set(
		remainingApplications.flatMap((application) => [
			storageKeyFromApplicationUrl(userId, application.resumeFileUrl),
			storageKeyFromApplicationUrl(userId, application.coverLetterUrl),
			storageKeyFromApplicationUrl(userId, application.postingFileUrl),
		]),
	);
	const keys = candidateKeys.filter((key) => !referencedKeys.has(key));

	if (keys.length === 0) return;
	const storageService = getStorageService();
	await Promise.allSettled(keys.map((key) => storageService.delete(key)));
}

function applicationThreads(reader: DbOrTx, userId: string, applicationIds: string[]) {
	if (!applicationIds.length) return Promise.resolve([]);
	return reader
		.select({ id: schema.agentThread.id, runId: schema.agentThread.activeRunId })
		.from(schema.agentThread)
		.where(and(eq(schema.agentThread.userId, userId), inArray(schema.agentThread.applicationId, applicationIds)));
}

/** A job saved already queued (Add application, CSV import) is queued like any other; one saved `building` is a claim. */
async function settleNewJob(
	tx: DbOrTx,
	userId: string,
	id: string,
	status: ApplicationRow["targetingBuildStatus"] | undefined,
) {
	if (!status) return;
	const { status: settled } = await settleBuildStatus(tx, {
		userId,
		applicationId: id,
		current: null,
		requested: status,
	});
	if (settled !== status)
		await tx
			.update(schema.application)
			.set({ targetingBuildStatus: settled })
			.where(and(eq(schema.application.id, id), eq(schema.application.userId, userId)));
}

/** Captured run IDs cannot cancel a newer conversation started after a restore. */
async function stopApplicationRuns(threads: { runId: string | null }[]) {
	await Promise.allSettled(
		threads.flatMap((thread) => (thread.runId ? [requestRunCancellation(thread.runId, "APPLICATION_TRASHED")] : [])),
	);
}

/** Preserve rows, foreign keys and files; serialize with application/document writers before hiding active work. */
async function trashApplications(userId: string, ids: string[]) {
	const result = await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		const rows = await tx
			.select()
			.from(schema.application)
			.where(and(activeApplications(userId), inArray(schema.application.id, ids)))
			.orderBy(schema.application.id)
			.for("update");
		const threads = await applicationThreads(
			tx,
			userId,
			rows.map((row) => row.id),
		);
		// A job being built or reviewed here stops, and comes back from Trash not queued.
		await cancelRunsOf(
			tx,
			userId,
			rows.map((row) => row.id),
		);
		for (const row of rows) {
			// Millisecond tokens stay distinct even when restore and re-trash occur within one clock tick.
			const at = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
			await tx
				.update(schema.application)
				.set({ trashedAt: at, updatedAt: at })
				.where(and(eq(schema.application.id, row.id), activeApplications(userId)));
		}
		if (rows.length)
			await tx
				.update(schema.careerJob)
				.set({ status: "canceled", lease: null, leaseUntil: null })
				.where(
					and(
						eq(schema.careerJob.userId, userId),
						inArray(
							schema.careerJob.scheduleId,
							tx
								.select({ id: schema.careerSchedule.id })
								.from(schema.careerSchedule)
								.where(
									and(
										eq(schema.careerSchedule.userId, userId),
										inArray(
											schema.careerSchedule.applicationId,
											rows.map((row) => row.id),
										),
									),
								),
						),
						inArray(schema.careerJob.status, ["queued", "running"]),
					),
				);
		return { deleted: rows.length, threads };
	});
	await stopApplicationRuns(result.threads);
	return { deleted: result.deleted };
}

/** Trash keeps an application for 30 days, the same rule as documents (documents/service.ts). */
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Applications had no expiry before this rule shipped. Anything already in Trash then counts its 30 days from this
 * date, so nothing a person parked there under the old promise disappears early. Set to the release date.
 */
const TRASH_RETENTION_FROM = Date.UTC(2026, 11, 1);

/** When an application trashed at this time is deleted permanently. */
function trashExpiresAt(trashedAt: Date) {
	return new Date(Math.max(trashedAt.getTime(), TRASH_RETENTION_FROM) + TRASH_RETENTION_MS);
}

async function lockedTrash(tx: DbOrTx, input: { userId: string; id: string; trashedAt: Date }) {
	await lockUser(tx, input.userId);
	const [row] = await tx
		.select()
		.from(schema.application)
		.where(and(eq(schema.application.id, input.id), eq(schema.application.userId, input.userId)))
		.for("update");
	if (!row) throw new ORPCError("NOT_FOUND");
	if (!row.trashedAt || row.trashedAt.getTime() !== input.trashedAt.getTime())
		throw new ORPCError("CONFLICT", { message: "This application changed in Trash. Reload before trying again." });
	return row;
}

/**
 * A rescheduled round moves its briefings with it (24h, 2h or the morning before the new time); a removed round pauses
 * them and says so in Today. Either way, work already queued for the old time is canceled.
 */
async function followInterviewSchedules(
	tx: DbOrTx,
	userId: string,
	applicationId: string,
	interviewId: string,
	at: Date | null,
) {
	const schedules = await tx
		.select()
		.from(schema.careerSchedule)
		.where(
			and(
				eq(schema.careerSchedule.userId, userId),
				eq(schema.careerSchedule.applicationId, applicationId),
				eq(schema.careerSchedule.interviewId, interviewId),
			),
		)
		.orderBy(schema.careerSchedule.id)
		.for("update");
	if (!schedules.length) return;
	await tx
		.update(schema.careerJob)
		.set({ status: "canceled", lease: null, leaseUntil: null })
		.where(
			and(
				eq(schema.careerJob.userId, userId),
				inArray(
					schema.careerJob.scheduleId,
					schedules.map((row) => row.id),
				),
				inArray(schema.careerJob.status, ["queued", "running"]),
			),
		);
	const now = Date.now();
	for (const schedule of schedules) {
		const nextRunAt = at
			? prepareRunAt(at, (schedule.lead ?? "24h") as "24h" | "2h" | "morning", schedule.timezone)
			: null;
		await tx
			.update(schema.careerSchedule)
			.set(
				nextRunAt
					? {
							nextRunAt,
							lastQueuedAt: null,
							// As when a schedule is saved: a lead that has already passed never becomes an immediate paid run.
							...(nextRunAt.getTime() <= now ? { enabled: false } : {}),
						}
					: { enabled: false },
			)
			.where(eq(schema.careerSchedule.id, schedule.id));
	}
	if (at || !schedules.some((schedule) => schedule.enabled)) return;
	await tx.insert(schema.careerNotification).values({
		userId,
		applicationId,
		key: `interview-removed:${generateId()}`,
		notice: { type: "briefing-paused" },
		url: `/dashboard/career?schedule=${encodeURIComponent(schedules[0]?.id ?? "")}`,
	});
}

function documentFields(kind: ApplicationDocumentKind) {
	return kind === "resume"
		? ({
				file: "resumeFile",
				url: "resumeFileUrl",
				name: "resumeFileName",
			} as const)
		: kind === "posting"
			? ({
					file: "postingFile",
					url: "postingFileUrl",
					name: "postingFileName",
				} as const)
			: ({
					file: "coverLetterFile",
					url: "coverLetterUrl",
					name: "coverLetterName",
				} as const);
}

type UploadedDocumentFields = Pick<
	EditableFields,
	"resumeFileUrl" | "resumeFileName" | "coverLetterUrl" | "coverLetterName" | "postingFileUrl" | "postingFileName"
>;

type DocumentFiles = {
	resumeFile?: File | undefined;
	coverLetterFile?: File | undefined;
	postingFile?: File | undefined;
};

// One request owns the uploads and record write; browser dismissal cannot strand an upload.
async function withDocumentFiles<T>(
	userId: string,
	files: DocumentFiles,
	save: (fields: UploadedDocumentFields) => Promise<T>,
) {
	const uploadedFields: UploadedDocumentFields = {};
	try {
		// ponytail: at most three sequential uploads; use allSettled if measured latency warrants concurrency.
		for (const kind of ["resume", "cover-letter", "posting"] as const) {
			const fields = documentFields(kind);
			const file = files[fields.file];
			if (!file) continue;
			if (file.type !== "application/pdf") {
				throw new ORPCError("BAD_REQUEST", { message: "Attach a PDF file." });
			}
			const uploaded = await uploadFile({
				userId,
				data: new Uint8Array(await file.arrayBuffer()),
				contentType: file.type,
			});
			uploadedFields[fields.url] = uploaded.url;
			// Native pickers can hand over a nameless Blob; keep a useful filename in that case.
			uploadedFields[fields.name] = file.name && file.name !== "blob" ? file.name : `${kind}.pdf`;
		}
		return await save(uploadedFields);
	} catch (error) {
		// The record may already have committed before later work failed. Never delete referenced files.
		await deleteApplicationAttachments(userId, [uploadedFields]).catch(() => {});
		throw error;
	}
}

const stripUserId = <T extends { userId: string; activity?: ApplicationTimelineEntry[] }>(row: T) => {
	const { userId: _userId, ...rest } = row;
	return rest.activity ? { ...rest, activity: sortTimeline(rest.activity) } : rest;
};

// Hash the stored snapshot before display sorting; a timestamp alone can collide within one millisecond.
// A posting check that found nothing new isn't a change to review, so its times are left out.
const applicationReplyVersion = (row: ApplicationRow) =>
	createHash("sha256")
		.update(JSON.stringify({ ...row, postingCheckedAt: undefined, postingMissingAt: undefined }))
		.digest("hex");
const applicationContactsVersion = (row: Pick<ApplicationRow, "contacts">) =>
	createHash("sha256").update(JSON.stringify(row.contacts)).digest("hex");
const applicationView = (row: ApplicationRow) => ({
	...stripUserId(row),
	replyVersion: applicationReplyVersion(row),
	contactsVersion: applicationContactsVersion(row),
});

const applicationSummarySelect = {
	id: schema.application.id,
	userId: schema.application.userId,
	company: schema.application.company,
	role: schema.application.role,
	location: schema.application.location,
	salary: schema.application.salary,
	status: schema.application.status,
	closedReason: schema.application.closedReason,
	resumeId: schema.application.resumeId,
	resumeFileUrl: schema.application.resumeFileUrl,
	coverLetterUrl: schema.application.coverLetterUrl,
	coverLetterId: schema.application.coverLetterId,
	sentResumeVersionId: schema.application.sentResumeVersionId,
	sentCoverLetterVersionId: schema.application.sentCoverLetterVersionId,
	source: schema.application.source,
	tags: schema.application.tags,
	sourceUrl: schema.application.sourceUrl,
	matchScore: schema.application.matchScore,
	followUpAt: schema.application.followUpAt,
	followUpNote: schema.application.followUpNote,
	followUpDateOnly: schema.application.followUpDateOnly,
	contacts: schema.application.contacts,
	activity: sql<ApplicationTimelineEntry[]>`(select coalesce(jsonb_agg(case when entry->>'type' = 'note'
		then entry || '{"text":"Followed up"}'::jsonb else entry end), '[]'::jsonb)
		from jsonb_path_query(${schema.application.activity},
		'$[*] ? (@.type == "stage" || @.type == "interview" || (@.type == "note" && exists(@.followedUp)))') as entry)`,
	appliedAt: schema.application.appliedAt,
	createdAt: schema.application.createdAt,
	updatedAt: schema.application.updatedAt,
	laneId: schema.application.laneId,
	companyId: schema.application.companyId,
	foundBy: schema.application.foundBy,
	searchFit: schema.application.searchFit,
	searchAt: schema.application.searchAt,
	targetingBuildStatus: schema.application.targetingBuildStatus,
	targetingFit: schema.application.targetingFit,
	targetingReviews: schema.application.targetingReviews,
	targetingPrimaryLane: schema.application.targetingPrimaryLane,
	targetingSecondaryLane: schema.application.targetingSecondaryLane,
	targetingAt: schema.application.targetingAt,
	targetingQuestions: schema.application.targetingQuestions,
	closesAt: schema.application.closesAt,
	postingCheckedAt: schema.application.postingCheckedAt,
	postingClosedAt: schema.application.postingClosedAt,
	referralContact,
};

async function clearResumeChecks(tx: DbOrTx, { id, userId }: ApplicationRow) {
	const [workspace] = await tx
		.select()
		.from(schema.careerWorkspace)
		.where(and(eq(schema.careerWorkspace.applicationId, id), eq(schema.careerWorkspace.userId, userId)));
	if (workspace)
		await tx
			.update(schema.careerWorkspace)
			.set({
				data: {
					...workspace.data,
					checklist: workspace.data.checklist.filter((index) => index !== 0 && index !== 1),
				},
				updatedAt: new Date(),
			})
			.where(eq(schema.careerWorkspace.applicationId, id));
}

async function resetResumeChecklist(tx: DbOrTx, current: ApplicationRow, resumeId: string | null) {
	if (current.status === "saved" && !hasSubmitted(current) && resumeId !== current.resumeId)
		await clearResumeChecks(tx, current);
}

export const applicationService = {
	/** Worker only. The claim owns the job lock and the working copy was made or started again in this transaction. */
	selectBuildCopy: async (tx: DbOrTx, userId: string, id: string, resumeId: string) => {
		const [current] = await tx
			.select()
			.from(schema.application)
			.where(and(eq(schema.application.id, id), activeApplications(userId)))
			.for("no key update");
		if (!current) throw new ORPCError("NOT_FOUND");
		if (current.sentResumeVersionId || (await protectedResumeId(tx, userId, current))) return;
		const [updated] = await tx
			.update(schema.application)
			.set({ resumeId })
			.where(and(eq(schema.application.id, id), activeApplications(userId)))
			.returning();
		if (!updated) throw new ORPCError("NOT_FOUND");
		// The build replaced the copy an unfinished one left, or what was on it, so the checks made on that copy go too.
		if (current.resumeId === resumeId || (current.status !== "saved" && current.resumeId))
			await clearResumeChecks(tx, current);
		else await resetResumeChecklist(tx, current, resumeId);
		await linkApplicationDirectory(tx, updated);
	},

	/** Worker only. The account, run and job are locked. Avoid re-entering queue handling or changing the stage. */
	writeBuildResult: async (
		tx: DbOrTx,
		userId: string,
		id: string,
		fields: Pick<
			EditableFields,
			"targetingNotes" | "targetingReviews" | "targetingPrimaryLane" | "targetingSecondaryLane" | "targetingBuildStatus"
		>,
	) => {
		const [written] = await tx
			.update(schema.application)
			.set(stampAssessments(fields, new Date()))
			.where(and(activeApplications(userId), eq(schema.application.id, id)))
			.returning({ id: schema.application.id });
		if (!written) throw new ORPCError("NOT_FOUND");
	},
	findPosting: (input: { userId: string; sourceUrl: string }) => findTrackedPosting(db, input.userId, input.sourceUrl),
	list: async (input: {
		userId: string;
		status?: ApplicationStatus;
		laneId?: string;
		tags?: string[];
		limit?: number;
		offset?: number;
	}) => {
		const where = and(
			activeApplications(input.userId),
			input.status ? eq(schema.application.status, input.status) : undefined,
			input.laneId ? eq(schema.application.laneId, input.laneId) : undefined,
			input.tags && input.tags.length > 0 ? arrayContains(schema.application.tags, input.tags) : undefined,
		);
		// Bulk imports share an update timestamp; the ID keeps their pages stable.
		const query = db
			.select(listColumns)
			.from(schema.application)
			.where(where)
			.orderBy(sql`${schema.application.updatedAt} desc nulls last`, desc(schema.application.id));
		const paged = input.limit !== undefined || input.offset !== undefined;
		const [rows, totals] = await Promise.all([
			paged ? query.limit(input.limit ?? 20).offset(input.offset ?? 0) : query,
			paged ? db.select({ total: count() }).from(schema.application).where(where) : undefined,
		]);

		return {
			items: rows.map((row) => {
				const listed = { ...row, targetingNotes: null };
				return { ...stripUserId(listed), contactsVersion: applicationContactsVersion(listed) };
			}),
			total: totals?.[0]?.total ?? rows.length,
		};
	},

	listSummary: async (input: {
		userId: string;
		status?: ApplicationStatus;
		laneId?: string;
		tags?: string[];
		limit?: number;
		offset?: number;
		includeInitialDetails?: number;
	}) => {
		const where = and(
			activeApplications(input.userId),
			input.status ? eq(schema.application.status, input.status) : undefined,
			input.laneId ? eq(schema.application.laneId, input.laneId) : undefined,
			input.tags && input.tags.length > 0 ? arrayContains(schema.application.tags, input.tags) : undefined,
		);
		const query = db
			.select(applicationSummarySelect)
			.from(schema.application)
			.where(where)
			.orderBy(sql`${schema.application.updatedAt} desc nulls last`, desc(schema.application.id));
		const paged = input.limit !== undefined || input.offset !== undefined;
		const [rows, totals] = await Promise.all([
			paged ? query.limit(input.limit ?? 20).offset(input.offset ?? 0) : query,
			paged ? db.select({ total: count() }).from(schema.application).where(where) : undefined,
		]);

		const items = rows.map(stripUserId);
		const initialDetailCount = input.includeInitialDetails ?? 0;
		if (initialDetailCount === 0 || items.length === 0) {
			return { items, total: totals?.[0]?.total ?? rows.length };
		}

		// Web keeps SQL order within each stage. Mobile differs only when the cutoff
		// falls inside a timestamp tie, so only that group needs an ID sort.
		const stageOrder: readonly ApplicationStatus[] = ["interview", "offer", "screening", "applied", "saved", "closed"];
		const buckets = new Map<ApplicationStatus, typeof items>();
		for (const item of items) {
			if (item.status === "closed" && input.status === undefined) continue;
			const bucket = buckets.get(item.status);
			if (bucket) bucket.push(item);
			else buckets.set(item.status, [item]);
		}
		const webCandidates = stageOrder.flatMap((status) => buckets.get(status) ?? []).slice(0, initialDetailCount);
		const candidateIds = new Set(webCandidates.map((item) => item.id));
		const boundary = webCandidates.at(-1);
		if (boundary) {
			const sameGroup = (item: (typeof items)[number]) =>
				item.status === boundary.status && item.updatedAt.getTime() === boundary.updatedAt.getTime();
			const mobileCount = webCandidates.filter(sameGroup).length;
			const tied = items.filter(sameGroup);
			for (const item of tied.toSorted((a, b) => a.id.localeCompare(b.id)).slice(0, mobileCount)) {
				candidateIds.add(item.id);
			}
		}
		if (candidateIds.size === 0) return { items, total: totals?.[0]?.total ?? rows.length };

		// Fetch candidates together so the initial response adds one bounded query, never one query per row.
		const fullRows = await db
			.select()
			.from(schema.application)
			.where(and(activeApplications(input.userId), inArray(schema.application.id, [...candidateIds])));
		const details = new Map(fullRows.map((row) => [row.id, applicationView(row)]));
		return {
			items: items.map((item) => {
				const detail = details.get(item.id);
				return detail ? { ...item, initialDetail: { ...detail, referralContact: item.referralContact } } : item;
			}),
			total: totals?.[0]?.total ?? rows.length,
		};
	},

	/**
	 * Earlier applications at the same company: by default those that ended without a response (older clients word
	 * their notice that way); with `anyOutcome`, every closed one, with its outcome.
	 */
	priorNoResponse: (input: {
		userId: string;
		company: string;
		excludeId?: string | undefined;
		anyOutcome?: boolean | undefined;
	}) => {
		const at = input.anyOutcome
			? sql<Date>`coalesce((select max((entry->>'at')::timestamptz) from jsonb_array_elements(${schema.application.activity}) entry
   where entry->>'type' = 'stage' and entry->>'stage' = 'closed'), ${schema.application.updatedAt})`.mapWith(
					schema.application.updatedAt,
				)
			: sql<Date>`coalesce((select max((entry->>'at')::timestamptz) from jsonb_array_elements(${schema.application.activity}) entry
   where entry->>'type' = 'stage' and entry->>'closedReason' = 'no-response'), ${schema.application.updatedAt})`.mapWith(
					schema.application.updatedAt,
				);
		const ghosted = sql`exists
     (select 1 from jsonb_array_elements(${schema.application.activity}) entry where entry->>'type' = 'stage' and entry->>'closedReason' = 'no-response')`;
		// A reopened application that once went unanswered still counts, and still reads as "no reply".
		const outcome = input.anyOutcome
			? sql`(${schema.application.status} = 'closed' or ${ghosted})`
			: sql`((${schema.application.status} = 'closed' and ${schema.application.closedReason} = 'no-response') or ${ghosted})`;
		// Closed by the posting check without ever being sent (the rule in hasSubmitted): not an application to them.
		const neverSent = sql`(${schema.application.postingClosedAt} is not null and ${schema.application.submittedAt} is null
     and ${schema.application.sentResumeVersionId} is null and ${schema.application.sentCoverLetterVersionId} is null and not exists
     (select 1 from jsonb_array_elements(${schema.application.activity}) entry where entry->>'type' = 'stage' and entry->>'stage' not in ('saved', 'closed')))`;
		const closedReason = sql<ApplicationClosedReason | null>`case
     when ${schema.application.status} = 'closed' then ${schema.application.closedReason}
     when ${ghosted} then 'no-response'
     end`;
		return db
			.select({
				id: schema.application.id,
				company: schema.application.company,
				role: schema.application.role,
				at,
				closedReason,
			})
			.from(schema.application)
			.where(
				and(
					activeApplications(input.userId),
					sql`lower(regexp_replace(trim(${schema.application.company}), '\\s+', ' ', 'g')) = lower(regexp_replace(trim(${input.company}), '\\s+', ' ', 'g'))`,
					input.excludeId ? sql`${schema.application.id} <> ${input.excludeId}` : undefined,
					outcome,
					sql`not ${neverSent}`,
				),
			)
			.orderBy(desc(at), schema.application.id)
			.limit(10);
	},

	getById: async (input: { id: string; userId: string }) => {
		const [row] = await db
			.select({ application: getTableColumns(schema.application), referralContact })
			.from(schema.application)
			.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)));
		if (!row) throw new ORPCError("NOT_FOUND");
		return { ...applicationView(row.application), referralContact: row.referralContact };
	},

	create: async (
		input: EditableFields &
			DocumentFiles & {
				userId: string;
				/** The new application's ID, chosen by the client so a retry can't save it twice. */
				newId?: string | undefined;
				company: string;
				role: string;
				status?: ApplicationStatus | undefined;
				laneId?: string | undefined;
				closedReason?: ApplicationClosedReason | null | undefined;
				stageEnteredAt?: string | undefined;
			},
	) => {
		const {
			userId,
			status,
			laneId,
			stageEnteredAt,
			closedReason,
			resumeFile,
			coverLetterFile,
			postingFile,
			newId,
			...fields
		} = input;
		const file = async (value: File | undefined) =>
			value && {
				name: value.name,
				size: value.size,
				type: value.type,
				sha256: createHash("sha256")
					.update(new Uint8Array(await value.arrayBuffer()))
					.digest("hex"),
			};
		const request = {
			operation: "applications.create",
			// Match receipts written before the review schema supplied independent=true.
			fields: {
				...fields,
				targetingReviews: fields.targetingReviews?.map(({ independent, ...review }) =>
					independent === false ? { ...review, independent } : review,
				),
			},
			stage: { status, laneId, closedReason, stageEnteredAt },
			files: {
				resume: await file(resumeFile),
				coverLetter: await file(coverLetterFile),
				posting: await file(postingFile),
			},
		};
		// A retry of a create that already landed (a lost response, a second press) returns the same application.
		if (newId && (await isRetriedCreate(db, { table: "application", id: newId, userId, request }))) return newId;
		await assertOwnedResume(userId, fields.resumeId);
		await assertOwnedCoverLetter(userId, fields.coverLetterId);
		return withDocumentFiles(userId, { resumeFile, coverLetterFile, postingFile }, (uploadedFields) =>
			db.transaction(async (tx) => {
				const id = await insertApplication(tx, {
					userId,
					id: newId,
					request,
					fields: { ...fields, ...uploadedFields },
					stage: { status, laneId, closedReason },
					at: stageEnteredAt ? atFromDateString(stageEnteredAt) : new Date(),
				});
				await settleNewJob(tx, userId, id, fields.targetingBuildStatus);
				return id;
			}),
		);
	},
	importMany: async (input: {
		userId: string;
		items: (EditableFields & {
			company: string;
			role: string;
			status?: ApplicationStatus | undefined;
			laneId?: string | undefined;
			closedReason?: ApplicationClosedReason | null | undefined;
			stageEnteredAt?: string | undefined;
			applicationDate?: string | undefined;
		})[];
	}) => {
		if (!input.items.length) return { imported: 0 };
		await assertOwnedResumes(
			input.userId,
			input.items.map((item) => item.resumeId),
		);
		const coverLetterIds = new Set(input.items.map((item) => item.coverLetterId).filter((id) => !!id));
		await Promise.all([...coverLetterIds].map((id) => assertOwnedCoverLetter(input.userId, id)));
		const now = new Date();
		return db.transaction(async (tx) => {
			await lockUser(tx, input.userId);
			const pipeline = await ensureApplicationPipeline(tx, input.userId);
			const settled = input.items.some((item) => item.targetingQuestions?.length)
				? await settledTopicsElsewhere(tx, input.userId)
				: new Map<string, SettledTopic>();
			const values = [];
			const urls = new Set<string>();
			for (const { status, laneId, closedReason, stageEnteredAt, applicationDate, ...given } of input.items) {
				const fields = stampAssessments(given, now);
				await assertUntrackedPosting(tx, input.userId, fields.sourceUrl);
				const url = fields.sourceUrl && canonicalOpportunityUrl(fields.sourceUrl);
				if (url && urls.has(url))
					throw new ORPCError("CONFLICT", { message: "Import contains the same posting twice." });
				if (url) urls.add(url);
				if (applicationDate && stageEnteredAt && stageEnteredAt < applicationDate)
					throw new ORPCError("BAD_REQUEST", { message: "Stage date must be on or after the application date." });
				const appliedDate = applicationDate ? atFromDateString(applicationDate) : undefined;
				const enteredAt = stageEnteredAt
					? atFromDateString(stageEnteredAt)
					: status === "applied" && appliedDate
						? appliedDate
						: new Date();
				const transition = await applicationTransitionValues(
					tx,
					input.userId,
					{ status, laneId, closedReason },
					undefined,
					enteredAt,
					pipeline,
				);
				let activity = (transition.values.activity ?? []).map((entry) => ({
					...entry,
					...(!stageEnteredAt && transition.values.status === "applied" && appliedDate ? { at: appliedDate } : {}),
					...(!stageEnteredAt && !(transition.values.status === "applied" && appliedDate) ? { dateUnknown: true } : {}),
				}));
				if (
					appliedDate &&
					(transition.values.status !== "applied" ||
						(!!stageEnteredAt && enteredAt.getTime() !== appliedDate.getTime()))
				) {
					const sent = await applicationTransitionValues(
						tx,
						input.userId,
						{ status: "applied" },
						undefined,
						appliedDate,
						pipeline,
					);
					activity = [...(sent.values.activity ?? []), ...activity.map((entry) => ({ ...entry, writeSequence: 2 }))];
				}
				values.push({
					id: generateId(),
					userId: input.userId,
					...fields,
					...(fields.targetingQuestions?.length
						? { targetingQuestions: mergeTargetingQuestions([], fields.targetingQuestions, settled) }
						: {}),
					followUpDateOnly: fields.followUpDateOnly ?? isDateOnlyFollowUp({ followUpAt: fields.followUpAt ?? null }),
					...transition.values,
					activity,
					...(appliedDate ? { appliedAt: appliedDate } : {}),
				});
			}
			const rows = await tx.insert(schema.application).values(values).returning();
			for (const row of rows) {
				await settleNewJob(tx, input.userId, row.id, row.targetingBuildStatus);
				await recordSentResume(await linkApplicationDirectory(tx, row), tx, true);
				if (row.followUpAt) await syncFollowUp(tx, row);
				if (row.coverLetterId)
					await linkLetterToApplication(tx, {
						userId: input.userId,
						letterId: row.coverLetterId,
						applicationId: row.id,
					});
			}
			return { imported: rows.length };
		});
	},

	update: async (
		input: EditableFields &
			DocumentFiles & {
				id: string;
				userId: string;
				canDeleteAttachments?: boolean;
				expectedBuild?: ExpectedBuild | undefined;
				status?: ApplicationStatus | undefined;
				laneId?: string | undefined;
				stageEnteredAt?: string | undefined;
				closedReason?: ApplicationClosedReason | null | undefined;
				/** Refuse the write with CONFLICT when the application has left this stage. */
				expectedStatus?: ApplicationStatus | undefined;
			},
		/** The caller's transaction, to save this together with its own writes. */
		client: DbOrTx = db,
	) => {
		const existing = await requireOwned(input.id, input.userId, client);

		const {
			id,
			userId,
			status,
			laneId,
			stageEnteredAt,
			closedReason,
			resumeFile,
			coverLetterFile,
			postingFile,
			canDeleteAttachments = false,
			expectedBuild,
			expectedStatus,
			...given
		} = input;
		if (expectedBuild && given.targetingBuildStatus !== "build") throw new ORPCError("BAD_REQUEST");
		const fields = stampAssessments(given, new Date());
		const assertAttachmentPermission = (current: typeof existing) => {
			if (
				!canDeleteAttachments &&
				((current.resumeFileUrl &&
					(resumeFile || (fields.resumeFileUrl !== undefined && fields.resumeFileUrl !== current.resumeFileUrl))) ||
					(current.coverLetterUrl &&
						(coverLetterFile ||
							(fields.coverLetterUrl !== undefined && fields.coverLetterUrl !== current.coverLetterUrl))) ||
					(current.postingFileUrl &&
						(postingFile || (fields.postingFileUrl !== undefined && fields.postingFileUrl !== current.postingFileUrl))))
			)
				throw new ORPCError("FORBIDDEN", {
					message: "Replacing or removing an attachment requires api:delete permission.",
				});
		};
		assertAttachmentPermission(existing);
		if (
			(existing.sentResumeVersionId && fields.resumeId !== undefined && fields.resumeId !== existing.resumeId) ||
			(existing.sentCoverLetterVersionId &&
				fields.coverLetterId !== undefined &&
				fields.coverLetterId !== existing.coverLetterId)
		) {
			throw new ORPCError("BAD_REQUEST", {
				message:
					"Recorded submitted documents cannot be replaced. Prepare a copy to keep the submitted versions intact.",
				data: { reason: SUBMITTED_DOCUMENT_LOCKED },
			});
		}
		await assertOwnedResume(userId, fields.resumeId);
		await assertOwnedCoverLetter(userId, fields.coverLetterId);

		return withDocumentFiles(userId, { resumeFile, coverLetterFile, postingFile }, async (uploadedFields) => {
			const { view, afterCommit } = await client.transaction(async (tx) => {
				await lockUser(tx, userId);
				const [current] = await tx
					.select()
					.from(schema.application)
					.where(and(eq(schema.application.id, id), activeApplications(userId)))
					.for("update");
				if (!current) throw new ORPCError("NOT_FOUND");
				if (expectedStatus && current.status !== expectedStatus)
					throw new ORPCError("CONFLICT", { message: "The application changed. Review it and try again." });
				if (fields.followUpAt !== undefined && fields.followUpDateOnly === undefined)
					fields.followUpDateOnly =
						fields.followUpAt?.getTime() === current.followUpAt?.getTime()
							? current.followUpDateOnly
							: isDateOnlyFollowUp({ followUpAt: fields.followUpAt });
				await assertUntrackedPosting(tx, userId, fields.sourceUrl, id);
				assertAttachmentPermission(current);
				if (
					(current.sentResumeVersionId && fields.resumeId !== undefined && fields.resumeId !== current.resumeId) ||
					(current.sentCoverLetterVersionId &&
						fields.coverLetterId !== undefined &&
						fields.coverLetterId !== current.coverLetterId)
				)
					throw new ORPCError("BAD_REQUEST", {
						message:
							"Recorded submitted documents cannot be replaced. Prepare a copy to keep the submitted versions intact.",
						data: { reason: SUBMITTED_DOCUMENT_LOCKED },
					});
				const { values, transition } = await applicationTransitionValues(
					tx,
					userId,
					{ status, laneId, closedReason },
					current,
					stageEnteredAt ? atFromDateString(stageEnteredAt) : new Date(),
				);
				if (
					!transition.changed &&
					Object.values(fields).every((value) => value === undefined) &&
					Object.keys(uploadedFields).length === 0
				)
					return { view: applicationView(current), afterCommit: undefined };
				// Queuing, clearing or claiming a build moves its run here in the same transaction.
				const build =
					fields.targetingBuildStatus === undefined
						? undefined
						: await settleBuildStatus(tx, {
								userId,
								applicationId: id,
								current: current.targetingBuildStatus,
								requested: fields.targetingBuildStatus,
								expectedBuild,
							});
				const [updated] = await tx
					.update(schema.application)
					.set({
						...fields,
						...(build ? { targetingBuildStatus: build.status } : {}),
						...(fields.targetingQuestions !== undefined
							? {
									targetingQuestions: mergeTargetingQuestions(
										current.targetingQuestions,
										fields.targetingQuestions,
										await settledTopicsElsewhere(tx, userId, id),
									),
								}
							: {}),
						...(fields.company !== undefined && fields.company !== current.company && fields.companyId === undefined
							? { companyId: null }
							: {}),
						...(fields.sourceUrl !== undefined && fields.sourceUrl !== current.sourceUrl
							? { postingCheckedAt: null, postingMissingAt: null, postingClosedAt: null }
							: {}),
						...uploadedFields,
						...values,
					})
					.where(and(eq(schema.application.id, id), activeApplications(userId)))
					.returning();

				if (!updated) throw new ORPCError("NOT_FOUND");
				if (
					fields.followUpAt !== undefined ||
					fields.followUpNote !== undefined ||
					fields.followUpDateOnly !== undefined
				)
					await syncFollowUp(tx, updated);
				await resetResumeChecklist(tx, current, updated.resumeId);
				const linked = await linkApplicationDirectory(tx, updated);
				// A sent snapshot belongs to the moment the application first enters a sent stage, or to an explicit
				// submission. Later metadata saves and stage advances must not turn a late-linked draft into "sent".
				const result =
					!hasSubmitted(current) && isSentStage(updated.status) ? await recordSentResume(linked, tx) : linked;
				if (current.status === "saved" && SENT_STAGES.has(updated.status))
					await snapshotSentAnswers(tx, userId, updated.id);
				// Every explicit letter-link write reconciles both sides, including an equal-ID save that may be
				// repairing a legacy null reverse or multiple aliases.
				if (fields.coverLetterId !== undefined) {
					if (fields.coverLetterId !== current.coverLetterId && current.coverLetterId)
						await linkLetterToApplication(tx, {
							userId,
							letterId: current.coverLetterId,
							applicationId: null,
							clearApplicationId: id,
						});
					if (fields.coverLetterId)
						await linkLetterToApplication(tx, {
							userId,
							letterId: fields.coverLetterId,
							applicationId: id,
						});
				}
				return { view: applicationView(result), afterCommit: build?.afterCommit };
			});
			await afterCommit?.();
			if (
				fields.resumeFileUrl !== undefined ||
				fields.coverLetterUrl !== undefined ||
				fields.postingFileUrl !== undefined ||
				resumeFile ||
				coverLetterFile ||
				postingFile
			) {
				await deleteApplicationAttachments(userId, [existing]).catch(() => {});
			}
			return view;
		});
	},

	attachDocument: (input: {
		id: string;
		userId: string;
		kind: ApplicationDocumentKind;
		file: File;
		canDeleteAttachments?: boolean;
	}) => {
		const fields = documentFields(input.kind);
		return applicationService.update({
			id: input.id,
			userId: input.userId,
			[fields.file]: input.file,
			canDeleteAttachments: input.canDeleteAttachments ?? false,
		});
	},

	removeDocument: (input: { id: string; userId: string; kind: ApplicationDocumentKind }) => {
		const fields = documentFields(input.kind);
		return applicationService.update({
			id: input.id,
			userId: input.userId,
			[fields.url]: null,
			[fields.name]: null,
			canDeleteAttachments: true,
		});
	},

	// Persist AI-owned enrichment (match score + freeform metadata). Separate from the editable
	// update path so these fields are only ever written by the AI procedures.
	setAiResult: (input: {
		id: string;
		userId: string;
		matchScore?: number | null;
		aiMetadata?: AiMetadata | null;
		check?: (tx: DbOrTx) => Promise<void>;
	}) =>
		db.transaction(async (tx) => {
			await lockUser(tx, input.userId);
			await input.check?.(tx);
			const [updated] = await tx
				.update(schema.application)
				.set({
					...(input.matchScore !== undefined ? { matchScore: input.matchScore } : {}),
					...(input.aiMetadata !== undefined ? { aiMetadata: input.aiMetadata } : {}),
				})
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.returning();

			if (!updated) throw new ORPCError("NOT_FOUND");
			return applicationView(updated);
		}),

	updateQuestion: (input: {
		id: string;
		userId: string;
		questionId: string;
		status: TargetingQuestionStatus;
		answer?: string | null | undefined;
		factId?: string | null | undefined;
	}) =>
		db.transaction(async (tx) => {
			await lockUser(tx, input.userId);
			const [current] = await tx
				.select()
				.from(schema.application)
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.for("update");
			if (!current) throw new ORPCError("NOT_FOUND");
			if (!current.targetingQuestions.some((question) => question.id === input.questionId))
				throw new ORPCError("NOT_FOUND", { message: "That question isn't on this application." });
			const open = input.status === "open";
			const targetingQuestions = current.targetingQuestions.map((question) =>
				question.id !== input.questionId
					? question
					: {
							...question,
							status: input.status,
							answer: open ? null : (input.answer ?? question.answer),
							factId: open ? null : (input.factId ?? question.factId),
							answeredAt: open ? null : new Date().toISOString(),
							answeredOn: null,
						},
			);
			const [updated] = await tx
				.update(schema.application)
				.set({ targetingQuestions })
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.returning();
			if (!updated) throw new ORPCError("NOT_FOUND");

			const closed = targetingQuestions.find((question) => question.id === input.questionId);
			if (!open && closed?.topic) {
				const others = await tx
					.select({ id: schema.application.id, questions: schema.application.targetingQuestions })
					.from(schema.application)
					.where(
						and(
							activeApplications(input.userId),
							sql`${schema.application.id} <> ${input.id}`,
							sql`${schema.application.targetingQuestions} @> ${JSON.stringify([{ topic: closed.topic, status: "open" }])}::jsonb`,
						),
					)
					.for("update");
				for (const other of others) {
					await tx
						.update(schema.application)
						.set({
							targetingQuestions: other.questions.map((question) =>
								question.topic === closed.topic && question.status === "open"
									? {
											...question,
											status: closed.status,
											answer: closed.answer,
											factId: closed.factId,
											answeredAt: closed.answeredAt,
											answeredOn: { applicationId: current.id, company: current.company },
										}
									: question,
							),
						})
						.where(eq(schema.application.id, other.id));
				}
			}
			return applicationView(updated);
		}),

	addNote: async (input: { id: string; userId: string; text: string; date?: string | undefined }) => {
		// Append in a single statement (activity || [event]) so concurrent notes can't drop each
		// other via read-then-write; ownership is enforced by the WHERE clause.
		const event = noteEntry(input.text, input.date);
		const [updated] = await db
			.update(schema.application)
			.set({ activity: sql`${schema.application.activity} || ${JSON.stringify([event])}::jsonb` })
			.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
			.returning();

		if (!updated) throw new ORPCError("NOT_FOUND");
		return applicationView(updated);
	},

	deleteContact: (input: { id: string; userId: string; index: number; expectedVersion: string }) =>
		db.transaction(async (tx) => {
			const [existing] = await tx
				.select()
				.from(schema.application)
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.for("update");
			if (!existing) throw new ORPCError("NOT_FOUND");
			if (applicationContactsVersion(existing) !== input.expectedVersion || !existing.contacts[input.index])
				throw new ORPCError("CONFLICT", { message: "The contacts changed. Reload them before removing the contact." });
			const [updated] = await tx
				.update(schema.application)
				.set({ contacts: existing.contacts.filter((_, index) => index !== input.index) })
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.returning({ id: schema.application.id });
			if (!updated) throw new ORPCError("NOT_FOUND");
		}),

	/**
	 * Records contact within the locked visit, and clears a follow-up that is due with its schedule: its note stays on
	 * the timeline entry. An explicit reply clears the follow-up whatever its date.
	 */
	logFollowUp: (input: { id: string; userId: string; reply?: { expectedVersion: string } | undefined }) =>
		db.transaction(async (tx) => {
			await lockUser(tx, input.userId);
			const [existing] = await tx
				.select()
				.from(schema.application)
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.for("update");
			if (!existing) throw new ORPCError("NOT_FOUND");
			const timezone = await accountTimezone(tx, input.userId);
			const due = !input.reply && isFollowUpDue(existing, timezone);
			// A reply is to a sent application, whatever follow-up a saved one has.
			if (!canLogFollowUp(existing, timezone) || (input.reply && existing.status === "saved"))
				throw new ORPCError("BAD_REQUEST", {
					message:
						"Follow-ups can only be logged for open, sent applications, or for a saved one whose follow-up is due.",
				});
			if (input.reply && applicationReplyVersion(existing) !== input.reply.expectedVersion)
				throw new ORPCError("CONFLICT", { message: "The application changed. Reload it before logging your reply." });
			const event: ApplicationTimelineEntry = {
				...noteEntry(input.reply ? "Replied" : (due && existing.followUpNote?.trim()) || "Followed up"),
				followedUp: {
					...(input.reply ? { kind: "reply" as const } : {}),
					stageEntryId: latestStageEntryId(
						existing.activity.filter((entry) => entry.type === "stage" && entry.canonicalTransition !== false),
					),
				},
			};
			const clears = !!input.reply || due;
			const [updated] = await tx
				.update(schema.application)
				.set({
					activity: sql`${schema.application.activity} || ${JSON.stringify([event])}::jsonb`,
					...(clears ? { followUpAt: null, followUpNote: null, followUpDateOnly: false } : {}),
				})
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.returning();
			if (!updated) throw new ORPCError("NOT_FOUND");
			if (clears) await syncFollowUp(tx, updated);
			return applicationView(updated);
		}),

	addInterview: (input: InterviewDetails & { id: string; userId: string; at: string }) => {
		const { id, userId, at, ...details } = input;
		const event = interviewEntry(at, details);
		// Same atomic append as addNote so a concurrent note/stage move can't be dropped.
		return db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, userId);
			const [updated] = await tx
				.update(schema.application)
				.set({ activity: sql`${schema.application.activity} || ${JSON.stringify([event])}::jsonb` })
				.where(and(eq(schema.application.id, id), activeApplications(userId)))
				.returning();
			if (!updated) throw new ORPCError("NOT_FOUND");
			return applicationView(await linkApplicationDirectory(tx, updated));
		});
	},

	updateInterview: (
		input: Partial<{ [K in keyof InterviewDetails]: InterviewDetails[K] | undefined }> & {
			id: string;
			userId: string;
			entryId: string;
			at?: string | undefined;
		},
	) => {
		const { id, userId, entryId, at, ...details } = input;
		const patch = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));

		return db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, input.userId);
			const [existing] = await tx
				.select()
				.from(schema.application)
				.where(and(eq(schema.application.id, id), activeApplications(userId)))
				.for("update");
			if (!existing) throw new ORPCError("NOT_FOUND");

			const target = existing.activity.find((entry) => entry.id === entryId);
			if (!target) throw new ORPCError("NOT_FOUND");
			if (target.type !== "interview") {
				throw new ORPCError("BAD_REQUEST", { message: "Timeline entry is not an interview." });
			}

			const activity = existing.activity.map((entry) =>
				entry.id === entryId ? { ...entry, ...patch, ...(at !== undefined ? { at: interviewAt(at) } : {}) } : entry,
			);

			const [updated] = await tx
				.update(schema.application)
				.set({ activity })
				.where(and(eq(schema.application.id, id), activeApplications(userId)))
				.returning();

			if (!updated) throw new ORPCError("NOT_FOUND");
			// Only a new time moves briefings; re-saving the same time would cancel a briefing that's running.
			const moved = at !== undefined && interviewAt(at).getTime() !== new Date(target.at).getTime();
			if (moved) await followInterviewSchedules(tx, userId, id, entryId, interviewAt(at));
			return applicationView(await linkApplicationDirectory(tx, updated));
		});
	},

	updateTimelineEntry: (input: {
		id: string;
		userId: string;
		entryId: string;
		date?: string | undefined;
		text?: string | undefined;
	}) => {
		return db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, input.userId);
			const [existing] = await tx
				.select()
				.from(schema.application)
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.for("update");
			if (!existing) throw new ORPCError("NOT_FOUND");

			const anchor = currentStageAnchor(existing.activity, existing.status);
			const timeZone = await accountTimeZone(tx, input.userId);
			const activity = existing.activity.map((entry) => {
				if (entry.id !== input.entryId) return entry;

				// Interviews hold an exact time; a day-granular date edit here could move them to the wrong local day.
				if (entry.type === "interview") {
					throw new ORPCError("BAD_REQUEST", {
						message: "Interview entries must be edited with updateInterview (update_application_interview).",
					});
				}

				if (entry.type !== "note" && input.text !== undefined) {
					throw new ORPCError("BAD_REQUEST", { message: "Only note timeline entries have editable text." });
				}

				return {
					...entry,
					...(input.date !== undefined
						? {
								at: localDayAt(input.date, entry.at, timeZone),
								...(entry.type === "stage" ? { dateUnknown: false } : {}),
							}
						: {}),
					...(entry.type === "note" && input.text !== undefined ? { text: input.text } : {}),
				};
			});

			if (!activity.some((entry) => entry.id === input.entryId)) throw new ORPCError("NOT_FOUND");
			if (input.date !== undefined && activity.some((entry) => entry.id === input.entryId && entry.type === "stage"))
				assertCurrentStageAnchorLatest(activity, existing.status, timeZone, anchor?.id);

			const [updated] = await tx
				.update(schema.application)
				.set({
					activity,
					appliedAt: existing.activity.some(
						(entry) => entry.id === input.entryId && (entry.type !== "stage" || entry.canonicalTransition === false),
					)
						? existing.appliedAt
						: appliedAtFromTimeline(activity, existing.appliedAt),
				})
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.returning();

			if (!updated) throw new ORPCError("NOT_FOUND");
			return applicationView(updated);
		});
	},

	deleteTimelineEntry: (input: { id: string; userId: string; entryId: string }) => {
		return db.transaction(async (tx) => {
			await lockDirectoryOwner(tx, input.userId);
			const [existing] = await tx
				.select()
				.from(schema.application)
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.for("update");
			if (!existing) throw new ORPCError("NOT_FOUND");

			const entry = existing.activity.find((item) => item.id === input.entryId);
			if (!entry) throw new ORPCError("NOT_FOUND");

			const anchor = currentStageAnchor(existing.activity, existing.status);
			if (entry.type === "stage" && anchor?.id === entry.id) {
				throw new ORPCError("BAD_REQUEST", { message: "The current stage can't be deleted. Change the stage first." });
			}

			const activity = existing.activity.filter((item) => item.id !== input.entryId);
			if (entry.type === "stage")
				assertCurrentStageAnchorLatest(activity, existing.status, await accountTimeZone(tx, input.userId), anchor?.id);

			const [updated] = await tx
				.update(schema.application)
				.set({
					activity,
					appliedAt: existing.activity.some(
						(entry) => entry.id === input.entryId && (entry.type !== "stage" || entry.canonicalTransition === false),
					)
						? existing.appliedAt
						: appliedAtFromTimeline(activity, existing.appliedAt),
				})
				.where(and(eq(schema.application.id, input.id), activeApplications(input.userId)))
				.returning();

			if (!updated) throw new ORPCError("NOT_FOUND");
			if (entry.type === "interview") await followInterviewSchedules(tx, input.userId, input.id, entry.id, null);
			return applicationView(updated);
		});
	},

	delete: async (input: { id: string; userId: string }) => {
		const result = await trashApplications(input.userId, [input.id]);
		if (!result.deleted) throw new ORPCError("NOT_FOUND");
	},

	listTrash: async (input: { userId: string; limit: number; offset: number }) => {
		const scope = and(eq(schema.application.userId, input.userId), isNotNull(schema.application.trashedAt));
		const [items, [total]] = await Promise.all([
			db
				.select({
					id: schema.application.id,
					company: schema.application.company,
					role: schema.application.role,
					location: schema.application.location,
					status: schema.application.status,
					trashedAt: schema.application.trashedAt,
				})
				.from(schema.application)
				.where(scope)
				.orderBy(desc(schema.application.trashedAt), schema.application.id)
				.limit(input.limit)
				.offset(input.offset),
			db.select({ count: count() }).from(schema.application).where(scope),
		]);
		return {
			items: items.flatMap((row) =>
				row.trashedAt ? [{ ...row, trashedAt: row.trashedAt, expiresAt: trashExpiresAt(row.trashedAt) }] : [],
			),
			total: total?.count ?? 0,
		};
	},

	restore: (input: { userId: string; id: string; trashedAt: Date }) =>
		db.transaction(async (tx) => {
			const row = await lockedTrash(tx, input);
			await assertUntrackedPosting(tx, input.userId, row.sourceUrl, row.id);
			await tx
				.update(schema.application)
				.set({ trashedAt: null, updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)) })
				.where(
					and(
						eq(schema.application.id, input.id),
						eq(schema.application.userId, input.userId),
						eq(schema.application.trashedAt, input.trashedAt),
					),
				);
		}),

	purge: async (input: { userId: string; id: string; trashedAt: Date }) => {
		const { row, threads } = await db.transaction(async (tx) => {
			const row = await lockedTrash(tx, input);
			const threads = await applicationThreads(tx, input.userId, [input.id]);
			await tx
				.delete(schema.application)
				.where(
					and(
						eq(schema.application.id, input.id),
						eq(schema.application.userId, input.userId),
						eq(schema.application.trashedAt, input.trashedAt),
					),
				);
			return { row, threads };
		});
		await stopApplicationRuns(threads);
		await Promise.allSettled(
			threads.map((thread) => getStorageService().delete(`uploads/${input.userId}/agent/${thread.id}`)),
		);
		await deleteApplicationAttachments(input.userId, [row]);
	},

	/**
	 * Empty Trash: permanently deletes every application this account has in Trash, server-side, one generation at a
	 * time. A concurrent restore wins: that row's purge is refused and it stays.
	 */
	emptyTrash: async (input: { userId: string }) => {
		const rows = await db
			.select({ id: schema.application.id, trashedAt: schema.application.trashedAt })
			.from(schema.application)
			.where(and(eq(schema.application.userId, input.userId), isNotNull(schema.application.trashedAt)));
		const results = await Promise.allSettled(
			rows.flatMap((row) =>
				row.trashedAt ? [applicationService.purge({ userId: input.userId, id: row.id, trashedAt: row.trashedAt })] : [],
			),
		);
		return { deleted: results.filter((result) => result.status === "fulfilled").length };
	},

	/**
	 * Applications trashed more than 30 days ago go for good, across all accounts, a batch per scheduler tick. Rows
	 * trashed before the rule shipped count from TRASH_RETENTION_FROM.
	 */
	purgeExpiredTrash: async (limit = 50) => {
		const now = Date.now();
		if (now < TRASH_RETENTION_FROM + TRASH_RETENTION_MS) return;
		const rows = await db
			.select({
				id: schema.application.id,
				userId: schema.application.userId,
				trashedAt: schema.application.trashedAt,
			})
			.from(schema.application)
			.where(lt(schema.application.trashedAt, new Date(now - TRASH_RETENTION_MS)))
			.orderBy(asc(schema.application.trashedAt))
			.limit(limit);
		await Promise.allSettled(
			rows.flatMap((row) =>
				row.trashedAt ? [applicationService.purge({ userId: row.userId, id: row.id, trashedAt: row.trashedAt })] : [],
			),
		);
	},

	bulkUpdate: (input: {
		userId: string;
		ids: string[];
		status?: ApplicationStatus | undefined;
		laneId?: string | undefined;
		closedReason?: ApplicationClosedReason | null | undefined;
		addTags?: string[] | undefined;
		expectedStages?:
			| {
					id: string;
					status: ApplicationStatus;
					laneId?: string | null | undefined;
					closedReason: ApplicationClosedReason | null;
					stageEntryId?: string | null | undefined;
			  }[]
			| undefined;
	}) =>
		db.transaction(async (tx) => {
			await lockUser(tx, input.userId);
			const pipeline = await ensureApplicationPipeline(tx, input.userId);
			const scope = and(inArray(schema.application.id, input.ids), activeApplications(input.userId));
			const rows = await tx.select().from(schema.application).where(scope).for("update");
			const expected = new Map(input.expectedStages?.map((stage) => [stage.id, stage]));
			// Each moved row's stage as saved, so the client's next move of it can start from there.
			const stages: ReturnType<typeof savedStageOf>[] = [];
			const saved = (row: ApplicationRow) => stages.push(savedStageOf(row));
			let updated = 0;
			for (const row of rows) {
				// Rows are locked, so this check and the write below see the same stage: a move made since wins, even one
				// that has come back to the same stage. Every move, lane-only ones too, adds a stage change, so a client that
				// sends one is checked on it rather than on the lane, which also changes without a move (a retired lane's
				// rows going to its replacement, a legacy row getting its default lane).
				const stage = expected.get(row.id);
				if (
					stage &&
					(stage.status !== row.status ||
						(stage.closedReason ?? null) !== (row.closedReason ?? null) ||
						(stage.stageEntryId === undefined
							? stage.laneId !== undefined && (stage.laneId ?? null) !== (row.laneId ?? null)
							: stage.stageEntryId !== latestStageEntryId(row.activity)))
				)
					continue;
				updated += 1;
				const { values, transition } = await applicationTransitionValues(
					tx,
					input.userId,
					input,
					row,
					new Date(),
					pipeline,
				);
				const tags = [...new Set([...row.tags, ...(input.addTags ?? [])])];
				if (!transition.changed && tags.length === row.tags.length) {
					saved(row);
					continue;
				}
				const [written] = await tx
					.update(schema.application)
					.set({ ...values, tags })
					.where(and(eq(schema.application.id, row.id), activeApplications(input.userId)))
					.returning();
				saved(written ?? row);
				if (written && transition.canonicalTransition && !hasSubmitted(row)) await recordSentResume(written, tx);
				if (written && row.status === "saved" && SENT_STAGES.has(written.status))
					await snapshotSentAnswers(tx, input.userId, written.id);
			}
			return { updated, stages };
		}),

	bulkDelete: (input: { userId: string; ids: string[] }) => {
		return trashApplications(input.userId, input.ids);
	},

	// Raw counts for Insights; funnel/sankey/tiles are derived client-side from these.
	stats: async (input: { userId: string }) => {
		const scope = activeApplications(input.userId);

		const byStage = await db
			.select({ status: schema.application.status, count: sql<number>`count(*)::int` })
			.from(schema.application)
			.where(scope)
			.groupBy(schema.application.status);

		const bySource = await db
			.select({ source: schema.application.source, count: sql<number>`count(*)::int` })
			.from(schema.application)
			.where(scope)
			.groupBy(schema.application.source);

		const total = byStage.reduce((sum, row) => sum + row.count, 0);

		return {
			total,
			byStage,
			bySource: bySource
				.filter((row): row is { source: string; count: number } => !!row.source)
				.sort((a, b) => b.count - a.count),
		};
	},

	listTags: async (input: { userId: string }) => {
		const rows = await db
			.select({ tag: sql<string>`distinct unnest(${schema.application.tags})` })
			.from(schema.application)
			.where(activeApplications(input.userId));

		return rows.map((row) => row.tag).sort((a, b) => a.localeCompare(b));
	},
};
