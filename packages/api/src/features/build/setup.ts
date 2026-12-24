import type { LockRun, StepContext } from "../runs/procedure";
import type { LengthFrom } from "./errors";
import { ORPCError } from "@orpc/client";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { buildLineup } from "@reactive-resume/ai/build-models";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { postingSourceSchema } from "@reactive-resume/schema/applications/data";
import { preferencesForAi } from "@reactive-resume/schema/career";
import { parseResumeData } from "@reactive-resume/schema/resume/data";
import { aiProvidersService } from "../ai-providers/service";
import { activeApplications } from "../applications/access";
import { fetchJobPosting, isPostingLink, PostingFetchError, postingClosed } from "../applications/posting";
import { careerService } from "../career/service";
import { latestPlainResumeId } from "../documents/latest-plain";
import { documentsService } from "../documents/service";
import { resumeService } from "../resume/service";
import { writeVersion } from "../resume/version-history";
import { needsInput, StepFailed } from "../runs/procedure";
import { webAccessService } from "../web-access/credentials";
import {
	buildSession,
	copyIdOf,
	isBuildsOwn,
	leftByBuild,
	lockCopy,
	matchesCopy,
	ownLeftover,
	protectedResumeId,
} from "./copy-link";
import { RetryBuildError } from "./errors";
import { postingReply } from "./posting-reply";
import { COPY_PUBLIC, COPY_GONE, PASTE_POSTING, RESUME_PACKAGE } from "./procedure";

type Application = NonNullable<Awaited<ReturnType<typeof careerService.context>>["application"]>;

async function readContext(userId: string, applicationId: string | null) {
	if (!applicationId) throw new StepFailed("This build has no application.");
	try {
		const context = await careerService.context({ userId, applicationId });
		if (context.application) return { ...context, application: context.application };
	} catch (error) {
		if (!(error instanceof ORPCError && error.code === "NOT_FOUND")) throw error;
	}
	throw new StepFailed("The application is gone.");
}

/** Prefer a saved posting, then a validated reply, then the card's original link. */
async function readPosting(
	userId: string,
	application: Application,
	signal: AbortSignal,
	lockRun: LockRun,
	input: unknown,
) {
	if (application.jobDescription?.trim())
		return { text: application.jobDescription, source: application.postingSource ?? null };
	const reply = postingReply.safeParse(input).data;
	if (input != null && (!reply || reply.sourceUrl !== application.sourceUrl)) return null;
	const value = reply?.value ?? application.sourceUrl;
	if (!value) return null;
	let text = value;
	let source = postingSourceSchema.parse({
		method: "paste",
		format: "text",
		truncated: false,
		completeness: "unknown",
	});
	if (!reply || isPostingLink(value)) {
		const connection = await webAccessService.resolve(userId);
		const fetched = await fetchJobPosting(value, { userId, connection, signal }).catch((error: unknown) => {
			if (error instanceof PostingFetchError) return null;
			throw error;
		});
		if (!fetched?.text.trim()) return null;
		if (postingClosed(fetched.page, fetched.text)) throw new StepFailed("The posting is closed.");
		text = fetched.text;
		source = postingSourceSchema.parse(fetched.source);
	}
	// A concurrent paste wins. Keep the original job link even if the user supplied a different readable page.
	const [saved] = await db.transaction(async (tx) => {
		const checkRun = await lockRun(tx, userId);
		const rows = await tx
			.update(tables.application)
			.set({ jobDescription: text, postingSource: source })
			.where(
				and(
					eq(tables.application.id, application.id),
					activeApplications(userId),
					application.sourceUrl === null
						? isNull(tables.application.sourceUrl)
						: eq(tables.application.sourceUrl, application.sourceUrl),
					// JS already checked that this exact value is blank, including tabs and line breaks.
					application.jobDescription === null
						? isNull(tables.application.jobDescription)
						: eq(tables.application.jobDescription, application.jobDescription),
				),
			)
			.returning({ id: tables.application.id });
		await checkRun();
		return rows;
	});
	if (saved) return { text, source };
	const [card] = await db
		.select({ text: tables.application.jobDescription, source: tables.application.postingSource })
		.from(tables.application)
		.where(and(eq(tables.application.id, application.id), activeApplications(userId)));
	if (!card) throw new StepFailed("The application is gone.");
	if (card.text?.trim()) return { text: card.text, source: card.source ?? null };
	if (reply) return null;
	// The link changed while it was read: the next try reads the new one.
	throw new RetryBuildError("The posting's link changed while the build read it.");
}

/** The connections that write and review, frozen for the run. */
export async function readLineup(userId: string, choice: Parameters<typeof buildLineup>[0]["choice"]) {
	const providers = await aiProvidersService.list({ userId });
	const lineup = buildLineup({
		connections: providers
			.filter((provider) => provider.enabled && provider.testStatus === "success")
			.map(({ id, label, model }) => ({ id, label, model })),
		defaultId: providers.find((provider) => provider.isDefault)?.id,
		choice,
	});
	if (!lineup) throw new StepFailed("Add an AI connection and test it, then retry the build.");
	return lineup;
}

const selectionCheckpoint = z.object({
	kind: z.literal("resume-selection"),
	workingCopyId: z.string().min(1).nullable(),
	selectedResumeId: z.string().nullable(),
	submittedId: z.string().nullable(),
});

/** A posting pause clears input, and the next reply belongs to the user. Only done outputs are visible
 * to getRun, later steps and release. Setup is first, so no earlier step can reset its unfinished output.
 * Success replaces the checkpoint with the actual setup result. */
async function selectionForSetup(runId: string, userId: string, application: Application, lockRun: LockRun) {
	const step = tables.careerRunStep;
	const runningSetup = and(eq(step.runId, runId), eq(step.key, "setup"), eq(step.status, "running"));
	const [saved] = await db.select({ output: step.output }).from(step).where(runningSetup);
	const parsed = selectionCheckpoint.nullable().safeParse(saved?.output);
	if (!parsed.success) throw new StepFailed(COPY_GONE);
	const original = parsed.data;
	const submittedId = await protectedResumeId(db, userId, application);
	// A first pause may precede choosing the working copy. Only fill in its ID once.
	const rememberSelection = async (workingCopyId: string | null) => {
		if (original && (workingCopyId === null || original.workingCopyId === workingCopyId)) return;
		if (original?.workingCopyId) throw new StepFailed(COPY_GONE);
		const selection = original ?? {
			kind: "resume-selection",
			selectedResumeId: application.resumeId,
			submittedId,
		};
		await db.transaction(async (tx) => {
			const check = await lockRun(tx, userId);
			const [written] = await tx
				.update(step)
				.set({ output: { ...selection, workingCopyId } })
				.where(and(runningSetup, original ? eq(step.output, original) : isNull(step.output)))
				.returning({ id: step.id });
			if (!written) throw new StepFailed(COPY_GONE);
			await check();
		});
	};
	return { original, submittedId, rememberSelection };
}

const priorSetup = z.object({ baseId: z.string().nullable(), copyId: z.string() });

/** The copy made by the application's last completed build, from its setup's output. */
async function lastBuildCopy(userId: string, applicationId: string, runId: string) {
	const [last] = await db
		.select({ output: tables.careerRunStep.output })
		.from(tables.careerRun)
		.innerJoin(
			tables.careerRunStep,
			and(eq(tables.careerRunStep.runId, tables.careerRun.id), eq(tables.careerRunStep.key, "setup")),
		)
		.where(
			and(
				eq(tables.careerRun.userId, userId),
				eq(tables.careerRun.applicationId, applicationId),
				eq(tables.careerRun.procedure, RESUME_PACKAGE),
				eq(tables.careerRun.status, "completed"),
				ne(tables.careerRun.id, runId),
			),
		)
		.orderBy(desc(tables.careerRun.createdAt))
		.limit(1);
	return priorSetup.safeParse(last?.output).data ?? null;
}

/**
 * The run's one copy and the resume it was made from. In order: the copy this run already made (setup started
 * again); the last build's copy while it is private and live, unlocked again (a rebuild); else a copy of the base, in
 * place of the one an unfinished build left while that is still its own (`isBuildsOwn`), or a new one. The base is chosen
 * as the resume rules' base, the resume linked to the card unless it was made for this application (for the copy a failed
 * build left linked, the resume that copy was made from), or the most recently updated live resume not made for any
 * application.
 */
async function resumeCopy(
	userId: string,
	application: Application,
	runId: string,
	baseResumeId: string | null,
	lockRun: LockRun,
	checkpoint: Awaited<ReturnType<typeof selectionForSetup>>,
) {
	const resumes = await db
		.select({
			id: tables.resume.id,
			applicationId: tables.resume.applicationId,
			isLocked: tables.resume.isLocked,
			isPublic: tables.resume.isPublic,
			trashedAt: tables.resume.trashedAt,
			archivedAt: tables.resume.archivedAt,
			updatedAt: tables.resume.updatedAt,
		})
		.from(tables.resume)
		.where(eq(tables.resume.userId, userId))
		.orderBy(desc(tables.resume.updatedAt));
	const live = (resume: (typeof resumes)[number] | undefined) => !!resume && !resume.trashedAt && !resume.archivedAt;
	const copyId = copyIdOf(runId);
	const { original, submittedId, rememberSelection } = checkpoint;
	const copyOf = async (baseId: string) => {
		const left = await ownLeftover(db, userId, application, submittedId);
		if (left && left !== baseId) {
			await rememberSelection(left);
			const lockJob = lockCopy(lockRun, application.id, { copyId: left, submittedId });
			await documentsService.restartBuildCopy({
				userId,
				resumeId: baseId,
				applicationId: application.id,
				copyId: left,
				sessionId: buildSession(runId),
				lockRun: async (tx, owner) => {
					const check = await lockJob(tx, owner);
					if (!(await isBuildsOwn(tx, owner, application.id, left))) throw new StepFailed(COPY_GONE);
					return check;
				},
			});
			return { baseId, copyId: left };
		}
		await rememberSelection(copyId);
		try {
			await documentsService.createBuildCopy({
				userId,
				resumeId: baseId,
				applicationId: application.id,
				newId: copyId,
				lockRun: lockCopy(lockRun, application.id, { copyId, submittedId }, application),
			});
			return { baseId, copyId };
		} catch (error) {
			// The run's copy was deleted for good since: its id can't make another.
			if (error instanceof ORPCError && error.code === "CONFLICT") throw new StepFailed(COPY_GONE);
			throw error;
		}
	};

	const made = resumes.find((resume) => resume.id === copyId);
	if (made) {
		if (made.isPublic) throw new StepFailed(COPY_PUBLIC);
		// An already committed copy needs no repair. A missing link could be an intentional edit,
		// even when an older worker left the copy behind.
		if (
			!live(made) ||
			(original?.workingCopyId && original.workingCopyId !== copyId) ||
			made.applicationId !== application.id ||
			!(await matchesCopy(db, userId, application, {
				copyId,
				submittedId: original ? original.submittedId : submittedId,
			}))
		)
			throw new StepFailed(COPY_GONE);
		const bases = resumes.map((resume) => resume.id);
		const baseId = await documentsService.copySource({ userId, newId: copyId, applicationId: application.id, bases });
		return { baseId, copyId };
	}
	if (original && (original.selectedResumeId !== application.resumeId || original.submittedId !== submittedId))
		throw new StepFailed(COPY_GONE);
	const last = await lastBuildCopy(userId, application.id, runId);
	const previous = resumes.find((resume) => resume.id === last?.copyId);
	if (
		last &&
		previous &&
		live(previous) &&
		previous.applicationId === application.id &&
		(await matchesCopy(db, userId, application, { copyId: previous.id, submittedId }))
	) {
		// A public copy is read-only. Rebuild privately from the same source, falling back
		// to the published resume if the old source is gone.
		if (previous.isPublic) {
			const source = resumes.find((resume) => resume.id === last.baseId);
			return copyOf(source && live(source) ? source.id : previous.id);
		}
		await rememberSelection(last.copyId);
		// The build writes over this copy. Autosaves skip the last minutes of an editing session, so keep it as it is now.
		const [copy] = await db
			.select({ data: tables.resume.data, aiOperationIds: tables.resume.aiOperationIds })
			.from(tables.resume)
			.where(and(eq(tables.resume.id, last.copyId), eq(tables.resume.userId, userId)));
		if (!copy) throw new StepFailed(COPY_GONE);
		await writeVersion(db, {
			resumeId: last.copyId,
			userId,
			data: parseResumeData(copy.data),
			aiOperationIds: copy.aiOperationIds,
			kind: "auto",
		});
		if (previous.isLocked)
			await resumeService.setLocked({
				id: last.copyId,
				userId,
				isLocked: false,
				lockRun: lockCopy(lockRun, application.id, { copyId: last.copyId, submittedId }),
				expectedUpdatedAt: previous.updatedAt,
			});
		return last;
	}

	const linked = resumes.find((resume) => resume.id === application.resumeId);
	// A failed build links its own copy. Go back to the resume it was made from, not to whichever was edited last.
	const linkedSource =
		linked?.applicationId === application.id && (await leftByBuild(db, userId, application.id, linked.id))
			? await documentsService.copySource({
					userId,
					newId: linked.id,
					applicationId: application.id,
					bases: resumes.filter((r) => live(r) && r.applicationId !== application.id).map((r) => r.id),
				})
			: null;
	const baseId =
		baseResumeId ??
		(live(linked) && linked?.id !== last?.copyId && linked?.applicationId !== application.id
			? linked?.id
			: undefined) ??
		linkedSource ??
		(await latestPlainResumeId(userId));
	if (!baseId) throw new StepFailed("Create a resume for the build to start from.");
	return copyOf(baseId);
}

/** Reads, once, everything the later steps read, so a restart or a retry never builds from different inputs. */
export async function setup({ run, signal, lockRun, input }: StepContext) {
	if (!lockRun) throw new Error("Setting up a build requires a claimed run.");
	const context = await readContext(run.userId, run.applicationId);
	const { application } = context;
	const [lineup, rules] = await Promise.all([
		readLineup(run.userId, context.profile.buildModels),
		careerService.resumeRules(run.userId),
	]);
	const posting = await readPosting(run.userId, application, signal, lockRun, input);
	const checkpoint = await selectionForSetup(run.id, run.userId, application, lockRun);
	if (!posting) {
		await checkpoint.rememberSelection(null);
		return needsInput(PASTE_POSTING);
	}
	const { baseId, copyId } = await resumeCopy(run.userId, application, run.id, rules.baseResumeId, lockRun, checkpoint);

	const [[pages], groups, resumes] = await Promise.all([
		db
			.select({ copy: tables.resume.resumePages, account: tables.user.resumePages, timezone: tables.user.timezone })
			.from(tables.resume)
			.innerJoin(tables.user, eq(tables.user.id, tables.resume.userId))
			.where(eq(tables.resume.id, copyId)),
		db
			.select({ id: tables.careerFact.id, group: tables.careerFact.group })
			.from(tables.careerFact)
			.where(
				inArray(
					tables.careerFact.id,
					context.facts.map((fact) => fact.id),
				),
			),
		db
			.select({ id: tables.resume.id, name: tables.resume.name, data: tables.resume.data })
			.from(tables.resume)
			.where(and(eq(tables.resume.userId, run.userId), inArray(tables.resume.id, [baseId ?? copyId, copyId]))),
	]);
	if (!pages) throw new RetryBuildError("The resume copy is gone.");
	// The base the draft and every later step read instead of reading it again. On a first build it is the copy setup
	// just made, so nothing can change between the copy and this snapshot; on a copy an earlier build made, finished or
	// not, it is the base as it is now (the copy once the base is gone), so the draft never starts from an earlier package.
	// Read through the resume data schema, so an entry saved in an older shape comes out in today's.
	const reused = copyId !== copyIdOf(run.id);
	const source =
		(reused ? resumes.find((resume) => resume.id === baseId) : undefined) ??
		resumes.find((resume) => resume.id === copyId);
	if (!source) throw new RetryBuildError("The resume copy is gone.");
	const base = parseResumeData(source.data);
	const baseName = resumes.find((resume) => resume.id === baseId)?.name;
	// The first two are for the messages about a length the build can't reach, the timezone for the days in the note, the
	// last says the shown projects print in the draft's order.
	// Optional: runs saved before these existed still read.
	const added: { lengthFrom?: LengthFrom; baseName?: string; timezone?: string; projectOrder?: "draft" } = {
		lengthFrom: pages.copy === null ? "account" : "resume",
		...(baseName ? { baseName } : {}),
		timezone: pages.timezone || "UTC",
		projectOrder: "draft",
	};
	const groupOf = new Map(groups.map((fact) => [fact.id, fact.group]));

	return {
		output: {
			// `savedAt` is the day the card's posting was saved, empty when it was saved without one (a paste); `readAt`
			// is when this setup read it, for the note to fall back on.
			posting: {
				text: posting.text,
				source: posting.source,
				savedAt: posting.source?.retrievedAt ?? null,
				readAt: new Date().toISOString(),
			},
			sourceUrl: application.sourceUrl,
			company: application.company,
			role: application.role,
			baseId,
			copyId,
			base,
			pageTarget: pages.copy ?? pages.account,
			...added,
			facts: context.facts.map(({ id, text, category }) => ({ id, text, category, group: groupOf.get(id) ?? null })),
			stories: context.stories,
			preferences: preferencesForAi(context.profile),
			resumeRules: rules,
			card: {
				foundBy: application.foundBy,
				source: application.source,
				searchNotes: application.searchNotes,
				notes: application.notes,
			},
			// An applied job with no resume now points to our working copy. On recovery the
			// checkpoint's null still means there was no submitted resume to protect.
			submittedId: (checkpoint.original ?? checkpoint).submittedId,
			originalLanes: { primary: application.targetingPrimaryLane, secondary: application.targetingSecondaryLane },
			firstReviewRound: Math.max(0, ...application.targetingReviews.map((review) => review.round)) + 1,
			lineup,
		},
	};
}
