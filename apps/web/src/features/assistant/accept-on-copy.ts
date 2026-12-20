import type { Proposal } from "@reactive-resume/resume/proposals";
import type { QueryClient } from "@tanstack/react-query";
import { t } from "@lingui/core/macro";
import { ORPCError } from "@orpc/client";
import { isEqual } from "es-toolkit";
import { toast } from "@reactive-resume/ui/components/toast";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { pendingRequestId, settleRequestId, stableId } from "@reactive-resume/utils/string";
import { liveConversationOfDocument } from "./subject";
import { applicationsListQueryKey } from "@/features/applications/queries";
import { useNewDocumentsStore } from "@/features/documents/new-documents";
import { savePendingChanges, useResumeStore } from "@/features/resume/builder/draft";
import { acceptResumeProposals } from "@/features/resume/editor/proposals/proposals";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { client, orpc } from "@/libs/orpc/client";

/** How long the copy has to open in the builder before its edits are left for the user to accept there. */
const OPEN_TIMEOUT_MS = 10_000;

type AcceptOnCopyInput = {
	threadId: string;
	resumeId: string;
	/** The application whose posting the conversation shares: the copy is named after it and made for it. */
	posting: { id: string } | null;
	/** Only an explicit route choice can replace a pending job. */
	explicitApplicationId?: string | undefined;
	proposals: readonly Proposal[];
	queryClient: QueryClient;
	/**
	 * Opens the copy in the builder with Dorel's panel on This resume: this conversation, or `conversationId`, the
	 * copy's own when it already had one.
	 */
	open: (copyId: string, conversationId?: string) => Promise<unknown>;
};

const inFlight = new Set<string>();

const KEPT = () => t`Nothing was applied; the edits are still waiting.`;

/** Resolves once the builder holds `id`, or false when it hasn't opened in time. */
function opened(id: string) {
	const ready = () => {
		const state = useResumeStore.getState();
		return state.isReady && state.resume?.id === id;
	};
	if (ready()) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		const timeout = setTimeout(() => {
			unsubscribe();
			resolve(false);
		}, OPEN_TIMEOUT_MS);
		const unsubscribe = useResumeStore.subscribe(() => {
			if (!ready()) return;
			clearTimeout(timeout);
			unsubscribe();
			resolve(true);
		});
	});
}

// Persist only the request fingerprint and random UUID. Storage may be blocked in private browsing.
function copyRequest(key: string) {
	try {
		const id = pendingRequestId(key, localStorage);
		return {
			id,
			settle: () => {
				try {
					settleRequestId(key, localStorage, id);
				} catch {
					/* A retained token is safe to retry. */
				}
			},
		};
	} catch {
		return { id: pendingRequestId(key), settle: () => settleRequestId(key) };
	}
}

// copyForJob can move a saved job off the original. Keep only a scoped fingerprint so a reload
// can recover the exact payload from the account's jobs. A newly chosen posting always wins.
const volatileJobs = new Map<string, string>();
function pendingJob(scope: string) {
	const key = `assistant-copy-job:${stableId(scope)}`;
	const fingerprint = (id: string) => stableId(JSON.stringify([scope, id]));
	const read = () => {
		try {
			return volatileJobs.get(key) ?? localStorage.getItem(key);
		} catch {
			return volatileJobs.get(key);
		}
	};
	const write = (value: string | null) => {
		try {
			if (value) localStorage.setItem(key, value);
			else localStorage.removeItem(key);
			volatileJobs.delete(key);
		} catch {
			if (value) volatileJobs.set(key, value);
			else volatileJobs.delete(key);
		}
	};
	return {
		async resolve(posting: AcceptOnCopyInput["posting"], explicitApplicationId?: string) {
			if (explicitApplicationId && posting?.id !== explicitApplicationId)
				throw new Error("The selected application is unavailable");
			const saved = read();
			if (!saved || explicitApplicationId || (posting && fingerprint(posting.id) === saved)) return posting?.id;
			const jobs = await client.applications.listSummary({});
			const job = jobs.find((item) => fingerprint(item.id) === saved);
			if (!job) throw new Error("The original application is unavailable");
			return job.id;
		},
		remember(id: string | undefined) {
			if (id) write(fingerprint(id));
		},
		settle(id: string | undefined) {
			if (id && read() === fingerprint(id)) write(null);
		},
	};
}

/** The server's current destination, only for this original's live conversation. */
async function workingResume(threadId: string, resumeId: string) {
	const detail = await client.agent.threads.get({ id: threadId }).catch(() => null);
	const source = detail?.thread;
	if (!source || source.id !== threadId || source.sourceResumeId !== resumeId || source.deletedAt || detail.isReadOnly)
		return null;
	// Moving a thread during a reply would change the destination of an active send.
	if (source.workingResumeId === resumeId && source.activeRunId) return null;
	const id = source.workingResumeId;
	return id && liveConversationOfDocument([source], { kind: "resume", id }) ? id : null;
}

// A 409 alone says nothing about which tab moved the conversation. Read both sides again.
async function resolveConflict(threadId: string, resumeId: string, copyId: string) {
	const [detail, threads] = await Promise.all([
		client.agent.threads.get({ id: threadId }).catch(() => null),
		client.agent.threads.list({}).catch(() => null),
	]);
	const source = detail?.thread;
	if (!source || source.id !== threadId || source.sourceResumeId !== resumeId) return null;
	if (liveConversationOfDocument([source], { kind: "resume", id: copyId })) return { conversation: undefined };
	if (!threads || !liveConversationOfDocument([source], { kind: "resume", id: resumeId })) return null;
	const listedSource = threads.find((thread) => thread.id === threadId);
	if (listedSource && !liveConversationOfDocument([listedSource], { kind: "resume", id: resumeId })) return null;
	const existing = liveConversationOfDocument(threads, { kind: "resume", id: copyId });
	if (existing) return existing.id === threadId ? null : { conversation: existing.id };
	if (!listedSource || listedSource.sourceResumeId !== resumeId) return null;
	// The server also refuses a move when the resumes no longer read the same. Neither the
	// error message nor the local editor proves that. Only retire the token after two fresh reads.
	const [original, copy] = await Promise.all(
		[resumeId, copyId].map((id) => client.resume.getById({ id }).catch(() => null)),
	);
	if (
		original?.id !== resumeId ||
		copy?.id !== copyId ||
		!original.data ||
		!copy.data ||
		isEqual(original.data, copy.data)
	)
		return null;
	// Either conversation can change while the resume reads are in flight.
	const latest = await client.agent.threads.list({}).catch(() => null);
	if (
		!latest ||
		liveConversationOfDocument(latest, { kind: "resume", id: resumeId })?.id !== threadId ||
		liveConversationOfDocument(latest, { kind: "resume", id: copyId })
	)
		return null;
	return { renew: true };
}

/**
 * The first accepted edit on a resume the conversation started on: the assistant never edits it. A copy is made (for
 * the posting's job when there is one), the conversation moves to it, the copy opens and the edits are applied there.
 * When the copy already has a conversation of its own (one per resume), this one stays where it is, and the edits are
 * still applied on the copy, which opens on its own conversation. When the copy or the move fails otherwise, nothing
 * is applied and the edits stay pending.
 */
export async function acceptOnCopy(input: AcceptOnCopyInput) {
	const { threadId, resumeId, posting, explicitApplicationId, proposals, queryClient, open } = input;
	const account = getAccountId();
	const generation = getAccountGeneration();
	const scope = ["assistant-copy", account, resumeId, threadId];
	const key = JSON.stringify(scope);
	const current = () => getAccountGeneration() === generation;
	const onOriginal = () => current() && useResumeStore.getState().resume?.id === resumeId;
	if (!account || !onOriginal() || inFlight.has(key)) return;
	inFlight.add(key);
	const accept = async () => {
		if (!onOriginal()) return;
		if (!(await savePendingChanges(resumeId))) {
			toast.add({ type: "error", description: `${t`Save this resume's changes before copying it.`} ${KEPT()}` });
			return;
		}

		// A retry (a lost response, a second press) returns the copy already made.
		if (!onOriginal()) return;
		const job = pendingJob(key);
		let applicationId: string | undefined;
		let request: ReturnType<typeof copyRequest>;
		let copyId: string;
		try {
			applicationId = await job.resolve(posting, explicitApplicationId);
			if (!onOriginal()) return;
			// copyForJob can relink a saved job before the move. Check server ownership after
			// waiting for other tabs and resolving the job, before even reserving a request ID.
			const working = await workingResume(threadId, resumeId);
			if (!onOriginal()) return;
			if (!working) {
				void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
				toast.add({
					type: "error",
					description: t`This conversation couldn't be opened. Refresh the page to try again.`,
				});
				return;
			}
			if (working !== resumeId) {
				void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
				void queryClient.invalidateQueries({ queryKey: orpc.documents.key() });
				void queryClient.invalidateQueries({ queryKey: applicationsListQueryKey() });
				toast.add({
					description: t`Review the edits on the copy.`,
					actionProps: {
						children: t`Open copy`,
						onClick: () => {
							if (onOriginal()) void open(working, threadId);
						},
					},
				});
				return;
			}
			job.remember(applicationId);
			request = copyRequest(JSON.stringify([...scope, applicationId]));
			copyId = await client.documents.copyForJob({
				resumeId,
				...(applicationId ? { applicationId } : {}),
				newId: request.id,
			});
		} catch {
			toast.add({ type: "error", description: `${t`Couldn't make a copy to work on.`} ${KEPT()}` });
			return;
		}

		if (!onOriginal() || copyId === resumeId) return;
		let copyConversation: string | undefined;
		try {
			await client.agent.threads.update({ id: threadId, workingResumeId: copyId });
		} catch (error) {
			if (!onOriginal()) return;
			const resolution =
				error instanceof ORPCError && error.code === "CONFLICT"
					? await resolveConflict(threadId, resumeId, copyId)
					: null;
			if (!onOriginal()) return;
			if (!resolution || resolution.renew) {
				if (resolution?.renew) request.settle();
				void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
				toast.add({ type: "error", description: `${t`Couldn't move this conversation to a copy.`} ${KEPT()}` });
				return;
			}
			copyConversation = resolution.conversation;
		}
		if (!current()) return;
		// After a refusal the proposal still belongs to the original. A retry must find this exact copy, even after reload.
		if (!copyConversation) {
			request.settle();
			job.settle(applicationId);
		}
		useNewDocumentsStore.getState().markNew(copyId);
		void queryClient.invalidateQueries({ queryKey: orpc.documents.key() });
		void queryClient.invalidateQueries({ queryKey: applicationsListQueryKey() });
		await queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		if (!onOriginal()) return;

		const recover = (reason?: string) => {
			if (!current()) return;
			toast.add({
				type: "error",
				description: copyConversation
					? `${reason ?? KEPT()} ${t`Review the edits on the original and try again.`}`
					: reason
						? `${reason} ${t`Review the edits on the copy.`}`
						: t`The copy was made. Open it to accept the edits there.`,
				actionProps: {
					children: copyConversation ? t`Open original` : t`Open copy`,
					onClick: () => {
						if (current()) void open(copyConversation ? resumeId : copyId, threadId);
					},
				},
			});
		};
		try {
			await open(copyId, copyConversation);
			if (!(await opened(copyId))) return recover();
		} catch {
			return recover();
		}
		// Opening another editor can take seconds. A second tab may have moved or archived either conversation since.
		if (copyConversation && current()) {
			const latest = await client.agent.threads.list({}).catch(() => null);
			if (
				!latest ||
				liveConversationOfDocument(latest, { kind: "resume", id: resumeId })?.id !== threadId ||
				liveConversationOfDocument(latest, { kind: "resume", id: copyId })?.id !== copyConversation
			) {
				if (current())
					toast.add({
						type: "error",
						description: t`This conversation couldn't be opened. Refresh the page to try again.`,
					});
				return;
			}
		}
		// A ready notification can be followed by another navigation before the await resumes.
		const state = useResumeStore.getState();
		if (!current() || !state.isReady || state.resume?.id !== copyId) return recover();
		if (state.resume.isLocked) return recover(t`The copy is locked. Unlock it before accepting edits.`);
		const result = acceptResumeProposals(proposals);
		if (!result.applied.length) return recover(t`No edits were applied to the copy.`);
		if (copyConversation && result.applied.length === proposals.length)
			toast.add({
				description: t`This copy already has its own conversation, so ${ASSISTANT_NAME} opened that one. The edits were accepted on the copy.`,
			});
	};
	try {
		// Tabs share the request ID until the move settles. A queued click must recheck
		// the source even if the first tab has already cleared that ID.
		if (!navigator.locks) return await accept();
		await navigator.locks.request(`assistant-copy:${stableId(key)}`, accept).catch((error: unknown) => {
			if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
			if (onOriginal()) toast.add({ type: "error", description: `${t`Couldn't make a copy to work on.`} ${KEPT()}` });
		});
	} finally {
		inFlight.delete(key);
	}
}
