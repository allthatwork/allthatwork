import type { ChatAttachment, MessageContext } from "./chat";
import type { ChangeDraft } from "./conversation";
import type { AssistantDocument } from "./document";
import type { DocumentConversations } from "@/features/dorel/panel";
import type { AssistantDraft, AssistantTab } from "@/features/resume/editor/store";
import type { RouterOutput } from "@/libs/orpc/client";
import type { IconName } from "@reactive-resume/ui/components/icon";
import type { QueryObserverResult, RefetchOptions } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { i18n } from "@lingui/core";
import { ph, plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { measureOverflow } from "@reactive-resume/pdf/page-map";
import { lintResumeForAts } from "@reactive-resume/resume/ats";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { acceptOnCopy } from "./accept-on-copy";
import { documentContext } from "./chat";
import { ChatWelcome, ModelMenu } from "./chat-chrome";
import { ConnectionNotice } from "./connection-notice";
import { Composer, Conversation } from "./conversation";
import { aboutDocument, liveConversationOfDocument } from "./subject";
import { TranslateResume } from "./translate-resume";
import { ListRow } from "@/components/calm/list-row";
import { SetUpAiLine } from "@/components/calm/set-up-ai-line";
import { useDialogStore } from "@/dialogs/store";
import { useSetUpAi } from "@/features/ai/set-up-ai";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { useConversationActions } from "@/features/dorel/actions";
import { isLive } from "@/features/dorel/conversations";
import { DorelPanelFrame, PanelConversations } from "@/features/dorel/panel";
import { useWindowDraft } from "@/features/dorel/window-draft";
import { useWindowRequests } from "@/features/dorel/window-requests";
import { useWindowReview } from "@/features/dorel/window-review";
import { useResumeStore } from "@/features/resume/builder/draft";
import { useUnlockResume } from "@/features/resume/builder/use-unlock-resume";
import { buildIssues } from "@/features/resume/editor/check/issues";
import { useEffectiveResumePages } from "@/features/resume/editor/design/fit";
import { useEditorStore } from "@/features/resume/editor/store";
import { LeftOpen } from "@/features/runs/left-open";
import { AiProviderLoadState } from "@/features/settings/integrations/ai-provider-load-state";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

type ThreadSummary = RouterOutput["agent"]["threads"]["list"][number];

type AssistantPanelProps = {
	document: AssistantDocument;
	onClose: () => void;
};

/**
 * Dorel's panel in the editor: the name, the connection and Close, then This resume (This letter), the document's one
 * conversation, and Conversations, the same list as beside any other page. Its edits come back as proposals to accept.
 */
export function AssistantPanel({ document, onClose }: AssistantPanelProps) {
	const tab = useEditorStore((state) => state.assistantTab);
	const conversations = useDocumentConversations(document);
	// Keep the composer, uploads and pending first send together for the life of this editor.
	const [visited, setVisited] = useState(tab === "document");
	if (tab === "document" && !visited) setVisited(true);

	return (
		<DorelPanelFrame
			className="bg-surface"
			tabs={[
				{
					value: "document",
					label: document.kind === "letter" ? <Trans>This letter</Trans> : <Trans>This resume</Trans>,
				},
				{ value: "conversations", label: <Trans>Conversations</Trans> },
			]}
			tab={tab}
			onTabChange={(value) => useEditorStore.setState({ assistantTab: value as AssistantTab })}
			onClose={onClose}
			takeFocus={() => {
				if (!useEditorStore.getState().assistantFocus) return false;
				useEditorStore.setState({ assistantFocus: false });
				return true;
			}}
		>
			{(modelSlot) => (
				<>
					{visited && (
						<div hidden={tab !== "document"} className={tab === "document" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
							<DocumentTab
								key={JSON.stringify([getAccountGeneration(), document.kind, document.id])}
								document={document}
								onClose={onClose}
								modelSlot={tab === "document" ? modelSlot : null}
							/>
						</div>
					)}
					{tab === "conversations" && <PanelConversations modelSlot={modelSlot} document={conversations} />}
				</>
			)}
		</DorelPanelFrame>
	);
}

/** In the Conversations tab: this document's own conversations stay in the editor; its live one is This resume. */
function useDocumentConversations(document: AssistantDocument): DocumentConversations {
	const ref = useMemo(() => ({ kind: document.kind, id: document.id }), [document.kind, document.id]);
	const threads = useQuery(orpc.agent.threads.list.queryOptions());
	const liveId = liveConversationOfDocument(threads.data ?? [], ref)?.id;
	const onOpenLive = useCallback(() => useEditorStore.setState({ assistantTab: "document" }), []);
	return {
		owns: (thread) => aboutDocument(thread, ref),
		isLive: (thread) => thread.id === liveId,
		onOpenLive,
		render: (thread, headStart) => (
			<EarlierConversation
				key={JSON.stringify([getAccountGeneration(), document.kind, document.id, thread.id, thread.aiProviderId])}
				thread={thread}
				document={document}
				headStart={headStart}
			/>
		),
	};
}

// Invalidation can cancel a return check. Join the newer read instead of treating
// the old cache returned by the cancelled request as proof of ownership or deletion.
async function readCurrent<T>(
	refetch: (options?: RefetchOptions) => Promise<QueryObserverResult<T>>,
	isCurrent: () => boolean,
) {
	let result = await refetch();
	while (result.isFetching && isCurrent()) result = await refetch({ cancelRefetch: false });
	return result.isSuccess ? result.data : null;
}

// A browser tab can come back while both queries are still fresh by the clock.
// Only an explicit check pauses the composer. Routine invalidations during a reply do not.
type CheckOptions = { handoff?: AssistantDraft | null | undefined; enabled?: boolean };
function useReturnCheck<T>(
	refetch: (isCurrent: () => boolean) => Promise<T>,
	{ handoff, enabled = true }: CheckOptions,
) {
	const tab = useEditorStore((state) => state.assistantTab);
	const previousTab = useRef<AssistantTab | null>(tab);
	const sequence = useRef(0);
	// Closing the editor panel disconnects effects without discarding the SDK chat.
	// On reconnect, refresh the same transcript and attachments as a tab return.
	useEffect(
		() => () => {
			previousTab.current = null;
			// A detached observer may still report fetching after cancellation. Only
			// the mounted loader should follow the replacement request.
			sequence.current++;
		},
		[],
	);
	const previousHandoff = useRef<AssistantDraft | null | undefined>(null);
	const [result, setResult] = useState<T | null>(null);
	const [checking, setChecking] = useState(false);
	const check = useCallback(() => {
		const request = ++sequence.current;
		setChecking(true);
		void refetch(() => request === sequence.current)
			.then((value) => {
				if (request === sequence.current) setResult(value);
			})
			.finally(() => {
				if (request === sequence.current) setChecking(false);
			});
	}, [refetch]);
	useEffect(() => {
		if (!enabled) return;
		const visible = () => {
			if (document.visibilityState === "visible") check();
		};
		document.addEventListener("visibilitychange", visible);
		return () => document.removeEventListener("visibilitychange", visible);
	}, [enabled, check]);
	useEffect(() => {
		if (
			enabled &&
			((tab === "document" && previousTab.current !== "document") || (handoff && handoff !== previousHandoff.current))
		)
			check();
		previousTab.current = tab;
		previousHandoff.current = handoff;
	}, [tab, handoff, enabled, check]);
	return { checking, check, result };
}

type RetryCheckProps = { retry: () => void };

function RetryCheck({ retry }: RetryCheckProps) {
	return (
		<div role="alert" className="mx-4 flex items-center justify-between gap-2 text-sm text-danger-text">
			<Trans>This conversation couldn't be opened.</Trans>
			<Button size="sm" variant="secondary" onClick={retry}>
				<Trans>Retry</Trans>
			</Button>
		</div>
	);
}

const DEFAULT_CONTEXT: MessageContext = { document: true, posting: true };

type QueuedSend = {
	automatic: boolean;
	text: string;
	attachments: ChatAttachment[];
	providerId: string;
	context: MessageContext;
};

function sameSharing(a: MessageContext, b: MessageContext) {
	return (
		a.document === b.document && a.posting === b.posting && a.memory === b.memory && a.applicationId === b.applicationId
	);
}

type DisplacedDraft = { owner: string; text: string };

function keepDraft(drafts: DisplacedDraft[], owner: string, text: string) {
	if (!text || drafts.some((draft) => draft.owner === owner && draft.text === text)) return drafts;
	return [...drafts, { owner, text }];
}

type DocumentTabProps = { document: AssistantDocument; onClose: () => void; modelSlot: HTMLElement | null };

/**
 * This resume (This letter): the document's one live conversation, started by its first message (the server finds it
 * when it already exists), and before that what Dorel can do here.
 */
function DocumentTab({ document, onClose, modelSlot }: DocumentTabProps) {
	const queryClient = useQueryClient();
	const providers = useHasUsableAiProvider();
	// A cached empty list cannot tell us whether another tab started a thread while the panel was closed.
	const threads = useQuery({
		...orpc.agent.threads.list.queryOptions(),
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
	});

	const { requests, consume } = useWindowRequests(document);
	const [input, save] = useWindowDraft<{
		previousDrafts?: DisplacedDraft[];
		owner: string | null;
		providerId: string;
		context: MessageContext;
		text: string;
		posting: string | null;
	}>(`${document.kind}:${document.id}`);
	const question = useEditorStore((state) => state.assistantPrompt);
	const [questionOwner, setQuestionOwner] = useState<(QueuedSend & { id: string | null }) | string | null>(null);
	const displayed = useRef<(Pick<QueuedSend, "providerId" | "context"> & { id: string | null }) | null>(null);
	const visible = useEditorStore((state) => state.assistantOpen && state.assistantTab === "document");
	const handoff = useEditorStore((state) => state.assistantDraft);
	// A live conversation may appear while the empty composer is hidden. Carry only its text
	// across that mount. Files always belong to the thread that received the upload.
	const [edit, setEdit] = useState<{ handoff: AssistantDraft | null; text: string; owner: string | null } | null>(() =>
		input?.text ? { text: input.text, handoff: null, owner: input.owner } : null,
	);
	const setUp = useSetUpAi();

	const [translating, setTranslating] = useState(false);
	const [providerId, setProviderId] = useState<string | null>(input?.providerId ?? null);
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [context, setContext] = useState(input?.context ?? DEFAULT_CONTEXT);
	const { applicationId } = useSearch({ strict: false });
	const [generation] = useState(getAccountGeneration);
	// Retries can have identical text and find the same thread. Only the active request can queue a send.
	const startingRequest = useRef<QueuedSend | null>(null);
	const [starting, setStarting] = useState(false);
	const [firstMessage, setFirstMessage] = useState<(QueuedSend & { id: string }) | null>(null);
	/** The conversation the first message went to, until the list shows it. */
	const [started, setStarted] = useState<ThreadSummary | null>(null);
	/** Created for a file attached before the first message: its reply box stays open until that message goes. */
	const [draftId, setDraftId] = useState<string | null>(null);
	const [previousDrafts, setPreviousDrafts] = useState<DisplacedDraft[]>(input?.previousDrafts ?? []);
	const [rejected, setRejected] = useState<DisplacedDraft | null>(null);
	const [switching, setSwitching] = useState(false);
	const [composerKey, setComposerKey] = useState(0);
	const creatingThread = useRef<Promise<string> | null>(null);

	// A list read that started before an upload created its thread cannot disprove that start.
	const [uploading, setUploading] = useState(false);
	const { refetch } = threads;
	const listCheck = useReturnCheck(
		useCallback(
			async (isCurrent: () => boolean) => {
				const rows = await readCurrent(refetch, isCurrent);
				return rows ? { draftId, handoff, missing: draftId && !rows.some((row) => row.id === draftId) } : null;
			},
			[refetch, draftId, handoff],
		),
		{ handoff },
	);
	const confirmedStart = draftId && listCheck.result?.draftId === draftId ? listCheck.result : null;
	const ref = { kind: document.kind, id: document.id };
	const live = liveConversationOfDocument(threads.data ?? [], ref);
	const listedStart = started && threads.data?.some((item) => item.id === started.id);
	const missingStart = confirmedStart?.missing;
	if (started && (listedStart || live || missingStart)) setStarted(null);
	// Only ever this document's live conversation: one archived or moved since (the list says so) isn't shown here.
	const current = live?.id ?? (listedStart || missingStart ? null : (started?.id ?? null));
	// Keep the empty composer's choices for its first thread only. An archive, move
	// or replacement must never carry a Knowledge opt-in into the next conversation.
	// A cached list can predate a thread created by an attachment in the other window.
	const checkingRestore =
		(!!input && !threads.isFetchedAfterMount && threads.isFetching) ||
		(!!edit?.owner && edit.owner !== current && (threads.isFetching || threads.isError));
	const [contextOwner, setContextOwner] = useState(input?.owner ?? current);
	if (!checkingRestore && contextOwner !== current) {
		if (contextOwner) setContext(DEFAULT_CONTEXT);
		setContextOwner(current);
	}
	const postingId = document.posting?.id;
	const [hadPosting, setHadPosting] = useState(!!postingId);
	if (postingId && !hadPosting) setHadPosting(true);
	const sharing = useMemo(
		() => documentContext(context, postingId, hadPosting || !!applicationId),
		[context, postingId, hadPosting, applicationId],
	);
	// Never send a queued message (especially files) to a later replacement conversation.
	const pending = firstMessage?.id === current ? firstMessage : null;
	// Reopening can list the created thread before start returns. Keep the first
	// composer until the request settles so its sent text never seeds a second reply.
	const threadId = starting || current === draftId ? null : current;
	const summary = threadId ? (live ?? started) : null;
	const usable = providers.usableProviders;
	// A conversation runs on its own connection. One switched off or removed is never swapped silently: the user picks
	// another before the next message goes anywhere. A new conversation starts on the account default (listed first).
	const saved = threadId ? usable.find((item) => item.id === summary?.aiProviderId) : undefined;
	const stranded = threadId !== null && summary != null && saved === undefined && !providers.isLoading;
	const provider = threadId ? saved : providerId ? usable.find((item) => item.id === providerId) : usable[0];
	// Job match can reopen a hidden editor whose query cache already changed. Bind
	// the question to the last displayed choices before accepting any newer ones.
	const connection = provider?.id ?? summary?.aiProviderId;
	const known = !!current || (!threads.isPending && !!provider);
	useLayoutEffect(() => {
		const destination = { id: current, providerId: connection ?? "", context: sharing };
		// Consume the handoff in this keyed editor immediately, even while the initial
		// list loads. A different document or session must never inherit a pending send.
		const incoming = question && useEditorStore.getState().assistantPrompt === question;
		const text = incoming ? question : typeof questionOwner === "string" ? questionOwner : null;
		if (text) {
			if (displayed.current || known)
				setQuestionOwner({ ...(displayed.current ?? destination), automatic: true, text, attachments: [] });
			else setQuestionOwner(text);
		}
		if (incoming) useEditorStore.setState({ assistantPrompt: null });
		if (visible && known) displayed.current = destination;
	}, [question, questionOwner, known, current, connection, sharing, visible]);
	const request = typeof questionOwner === "string" ? null : questionOwner;
	if (request && !request.id && current) setQuestionOwner({ ...request, id: current });
	const staleQuestion =
		!!request &&
		((!!request.id && request.id !== current) ||
			switching ||
			request.providerId !== connection ||
			!sameSharing(request.context, sharing));
	const prompt = staleQuestion ? null : (request?.text ?? null);
	const queuedSend = pending ?? (prompt ? request : null);
	// A handoff belongs to the document until the new list and the matching detail agree.
	const awaitingHandoff = !!handoff && edit?.handoff !== handoff;
	const checkedList =
		listCheck.result?.handoff === handoff &&
		(live?.id ?? null) === current &&
		!listCheck.checking &&
		!threads.isFetching &&
		!threads.isError;
	const acceptDraft = useCallback((request: AssistantDraft, owner: string | null) => {
		if (useEditorStore.getState().assistantDraft !== request) return;
		setEdit({ handoff: request, text: request.text, owner });
	}, []);
	if (awaitingHandoff && checkedList && !current && !starting) acceptDraft(handoff, null);
	if (!checkingRestore && edit && current && !starting && !edit.owner && !awaitingHandoff)
		setEdit({ ...edit, owner: current });
	const restored = !!input && !!edit && edit.text === input.text && !handoff;
	const changedDestination =
		restored &&
		!threads.isFetching &&
		!providers.isLoading &&
		(input.providerId !== connection || (input.posting && postingId && input.posting !== postingId));
	const staleDraft =
		!!edit &&
		!checkingRestore &&
		!threads.isPending &&
		!threads.isError &&
		!threads.isFetching &&
		((!!edit.owner && edit.owner !== current) || !!changedDestination);
	// Several requests can lose their owner in one refresh. Keep each distinct text
	// together with its origin in this editor only, outside the new composer.
	let displaced = previousDrafts;
	if (staleDraft) displaced = keepDraft(displaced, edit.owner ?? document.id, edit.text);
	if (staleQuestion && request) displaced = keepDraft(displaced, request.id ?? document.id, request.text);
	if (firstMessage && !pending) displaced = keepDraft(displaced, firstMessage.id, firstMessage.text);
	if (rejected) {
		setRejected(null);
		if (edit || handoff || rejected.owner !== current) displaced = keepDraft(displaced, rejected.owner, rejected.text);
		else setEdit({ ...rejected, handoff: null });
	}
	if (displaced !== previousDrafts) setPreviousDrafts(displaced);
	const listFailed = threads.isError && (awaitingHandoff || !(started && pending));
	const blocked =
		checkingRestore ||
		switching ||
		awaitingHandoff ||
		listCheck.checking ||
		(!threads.isFetchedAfterMount && threads.isFetching) ||
		listFailed;
	const draft = awaitingHandoff ? handoff.text : staleDraft || checkingRestore ? null : (edit?.text ?? null);
	const [accepted, setAccepted] = useState<typeof requests | null>(null);
	const canSave =
		provider &&
		!blocked &&
		!starting &&
		!staleDraft &&
		threads.data &&
		!providers.isLoading &&
		!(threads.isFetching && edit?.owner && edit.owner !== current);
	if (canSave && provider && requests.length && requests !== accepted && !threads.isFetching) {
		let held = previousDrafts;
		let text = draft ?? "";
		for (const request of requests) {
			// A Job match question was intended for the previous destination. If it
			// cannot be confirmed, keep it separately for review, never as a send.
			const { destination } = request;
			const changed =
				request.question &&
				(!destination ||
					destination.owner !== current ||
					destination.providerId !== provider.id ||
					destination.posting !== (postingId ?? null));
			if (text || changed) held = keepDraft(held, destination?.owner ?? document.id, request.text);
			else text = request.text;
		}
		if (held !== previousDrafts) setPreviousDrafts(held);
		if (text !== (draft ?? "")) setEdit({ owner: current, text, handoff: null });
		setAccepted(requests);
	}
	useLayoutEffect(() => {
		if (!canSave || !provider) return;
		save({
			owner: current,
			providerId: provider.id,
			context,
			text: draft ?? "",
			posting: postingId ?? null,
			previousDrafts,
		});
		if (requests.length && requests === accepted) consume();
	}, [canSave, provider, current, context, draft, postingId, previousDrafts, requests, accepted, save, consume]);
	const editText: ChangeDraft = (text, pasted) => {
		if (pasted) {
			// An upload may complete after a new draft, a clear or a thread change.
			setEdit((previous) =>
				previous?.text === pasted.text &&
				previous.handoff === edit?.handoff &&
				(previous === edit || previous.owner === pasted.threadId)
					? { ...previous, text }
					: previous,
			);
		} else setEdit({ handoff: handoff ?? edit?.handoff ?? null, text, owner: current });
	};
	useEffect(() => {
		// Consume only the request the composer took. A late completion must leave a newer handoff alone.
		if (handoff && edit?.handoff === handoff && useEditorStore.getState().assistantDraft === handoff)
			useEditorStore.setState({ assistantDraft: null });
	}, [handoff, edit?.handoff]);
	if (staleQuestion) setQuestionOwner(null);
	if (staleDraft) setEdit(null);

	// Once the list confirms a start, its absence is authoritative too, including after Delete's Undo expires.
	if (firstMessage && firstMessage.id !== current) {
		setFirstMessage(null);
		setContext(DEFAULT_CONTEXT);
	}
	if (draftId && (draftId !== current || (confirmedStart && !uploading))) {
		setDraftId(null);
		setComposerKey(composerKey + 1);
	}
	const forget = useCallback(
		(id: string) => {
			setStarted((previous) => (previous?.id === id ? null : previous));
			queryClient.setQueryData<ThreadSummary[]>(orpc.agent.threads.list.queryKey(), (list) =>
				list?.filter((item) => item.id !== id),
			);
			void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		},
		[queryClient],
	);

	const providerLabel = provider?.label ?? summary?.providerLabel ?? t`your provider`;
	const menuLabel = stranded ? t`Choose a connection` : providerLabel;
	// The resume this conversation started on, once it moved to a copy (its first accepted edit).
	const original =
		document.kind === "resume" &&
		summary?.workingResumeId === document.id &&
		summary.sourceResumeId &&
		summary.sourceResumeId !== document.id
			? summary.sourceResumeId
			: null;

	const ensureThread = async () => {
		if (draftId) return draftId;
		if (creatingThread.current) return creatingThread.current;
		const input = {
			...(document.kind === "letter" ? { coverLetterId: document.id } : { resumeId: document.id }),
			...(provider ? { aiProviderId: provider.id } : {}),
		};
		// Find-or-create: a document has one live conversation, so a second message on its way gets the same one.
		const creating = client.agent.threads.start(input).then((created) => {
			if (generation !== getAccountGeneration() || !liveConversationOfDocument([created], ref))
				throw new Error("This conversation is unavailable");
			if (creatingThread.current === creating) {
				setStarted(created);
				setDraftId(created.id);
			}
			return created.id;
		});
		creatingThread.current = creating;
		try {
			return await creating;
		} finally {
			if (creatingThread.current === creating) creatingThread.current = null;
		}
	};

	const cancelStart = () => {
		if (!startingRequest.current) return;
		startingRequest.current = null;
		// A retry must not join the cancelled promise, even if both find the same thread.
		creatingThread.current = null;
		setStarting(false);
	};

	const start = async (text: string, submission?: { attachments: ChatAttachment[] }) => {
		if (startingRequest.current || firstMessage || blocked || uploading || !provider) return;
		const request: QueuedSend = {
			automatic: !submission,
			text,
			attachments: submission?.attachments ?? [],
			providerId: provider.id,
			context: sharing,
		};
		startingRequest.current = request;
		setStarting(true);
		try {
			const id = await ensureThread();
			if (generation !== getAccountGeneration() || startingRequest.current !== request) return;
			// Only composer submissions own the draft. Job match and suggestions leave
			// both its text and its files for the user, as does typing a newer draft.
			if (submission) setEdit((previous) => (previous === edit ? null : previous));
			setFirstMessage({ ...request, id });
			setDraftId(null);
			void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		} catch (error) {
			if (generation !== getAccountGeneration() || startingRequest.current !== request) return;
			setEdit((previous) => previous ?? { text, handoff: null, owner: null });
			toastError(error, t`Couldn't start the conversation. Try again.`);
		} finally {
			if (startingRequest.current === request) {
				startingRequest.current = null;
				setStarting(false);
			}
		}
	};

	// Claim the question at startup. A cancelled start cannot requeue it on reopen,
	// and completing the request must not clear a later question.
	const canStartQuestion =
		!blocked &&
		!threadId &&
		!starting &&
		!firstMessage &&
		!uploading &&
		!threads.isPending &&
		!threads.isFetching &&
		!!provider &&
		providers.hasUsableProvider;
	const startQuestion = useEffectEvent((text: string) => {
		setQuestionOwner(null);
		void start(text);
	});
	useEffect(() => {
		if (!prompt || !canStartQuestion || startingRequest.current) return;
		startQuestion(prompt);
	}, [prompt, canStartQuestion]);

	const holdQuestion = (owner: string, text: string) =>
		setPreviousDrafts((previous) => keepDraft(previous, owner, text));
	const holdQueued = () => {
		if (request) {
			holdQuestion(request.id ?? document.id, request.text);
			setQuestionOwner(null);
		}
		if (!pending) return;
		setFirstMessage(null);
		if (pending.automatic) holdQuestion(pending.id, pending.text);
		else setRejected({ owner: pending.id, text: pending.text });
	};
	const chooseProvider = async (id: string) => {
		if (switching || provider?.id === id) return;
		// Selection withdraws the queued send immediately, even if the update fails.
		if (startingRequest.current?.automatic) holdQuestion(current ?? document.id, startingRequest.current.text);
		cancelStart();
		holdQueued();
		if (!threadId) setProviderId(id);
		const targetThreadId = threadId ?? draftId;
		if (!targetThreadId) return;
		setSwitching(true);
		try {
			await client.agent.threads.update({ id: targetThreadId, aiProviderId: id });
			await queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		} catch (error) {
			toastError(error, t`Couldn't switch models. Try again.`);
		} finally {
			setSwitching(false);
		}
	};

	const notSetUp = threads.error instanceof ORPCError && threads.error.code === "PRECONDITION_FAILED";

	return (
		<>
			{(providers.providers.length > 0 || summary) &&
				modelSlot &&
				createPortal(
					<ModelMenu
						variant="chip"
						size="sm"
						open={modelMenuOpen}
						onOpenChange={setModelMenuOpen}
						providers={providers.providers}
						current={provider}
						label={menuLabel}
						onChoose={(id) => void chooseProvider(id)}
						onConnect={() => setUp.open()}
					/>,
					modelSlot,
				)}
			{setUp.dialog}

			{providers.hasUsableProvider && (
				<p className="mx-4 flex items-center gap-2.5 border-b border-line pt-[13px] pb-3 text-[13px]/[18px] text-ink-2 sm:mx-6">
					<Icon
						name={document.kind === "resume" ? "copy" : "clock-counter-clockwise"}
						size={16}
						className="mt-px shrink-0 self-start text-ink-3"
					/>
					{document.kind === "letter" ? (
						<Trans>Accepted edits change this letter; history keeps each version.</Trans>
					) : original ? (
						<CopyLine original={original} company={document.posting?.company} />
					) : document.madeFor && document.posting ? (
						<Trans>Working on a copy made for {document.posting.company}: the resume it came from is unchanged.</Trans>
					) : (
						<Trans>Edits go to a copy, never to this resume.</Trans>
					)}
				</p>
			)}
			{translating && document.kind === "resume" && (
				<TranslateResume resumeId={document.id} onClose={() => setTranslating(false)} />
			)}
			{previousDrafts.length > 0 && (
				<details className="mx-4 max-h-28 overflow-auto rounded-lg bg-sunken px-3 py-2 text-sm">
					<summary className="cursor-pointer">
						<Trans>Draft</Trans>
					</summary>
					{previousDrafts.map(({ owner, text }) => (
						<p key={JSON.stringify([owner, text])} className="mt-2 wrap-anywhere whitespace-pre-wrap select-text">
							{text}
						</p>
					))}
				</details>
			)}
			{listFailed && !threadId && !notSetUp && <RetryCheck retry={listCheck.check} />}
			{notSetUp ? (
				<Notice>
					<Trans>
						{ASSISTANT_NAME} isn't set up on this server. Whoever runs it needs to set ENCRYPTION_SECRET. Everything
						else works without it.
					</Trans>
				</Notice>
			) : providers.error && !threadId ? (
				<AiProviderLoadState
					state={{
						...providers,
						retry: () => {
							providers.retry();
							void threads.refetch();
						},
					}}
				/>
			) : (providers.isLoading && !threadId) || threads.isPending ? (
				<div className="grid flex-1 place-items-center">
					<Spinner />
				</div>
			) : !providers.hasUsableProvider && !threadId ? (
				<WithoutAi document={document} onSetUp={setUp.open} onClose={onClose} />
			) : threadId ? (
				<ConversationLoader
					key={JSON.stringify([threadId, composerKey])}
					threadId={threadId}
					document={document}
					providerLabel={providerLabel}
					liveOnly
					checkingList={blocked}
					handoff={handoff}
					onHandoffReady={awaitingHandoff && checkedList && !starting ? acceptDraft : undefined}
					refreshOwner={listCheck.check}
					listFailed={listFailed}
					onTextChange={editText}
					onMissing={forget}
					queuedSend={queuedSend}
					onContextChange={setContext}
					onQueueFailed={holdQueued}
					unread={summary?.unread}
					expectedProviderId={summary?.aiProviderId ?? undefined}
					onDestinationConflict={(text) => {
						// The server declined before saving. Re-read the transcript and unlinked files,
						// dropping the SDK's optimistic message and any automatic continuation.
						if (queuedSend?.automatic) holdQuestion(threadId, text);
						else setRejected({ owner: threadId, text });
						setComposerKey((key) => key + 1);
						listCheck.check();
					}}
					sharing={sharing}
					draft={draft}
					onDraftUsed={() => setEdit(null)}
					initialContext={context}
					onPromptSent={() => {
						if (!pending) setQuestionOwner(null);
						useEditorStore.setState({ assistantSuggestions: null });
						setFirstMessage(null);
					}}
					onSwitchModel={() => setModelMenuOpen(true)}
					destinationUnavailable={!provider}
					{...(stranded
						? {
								notice: (
									<ConnectionNotice
										label={summary?.providerLabel ?? null}
										fallback={usable[0]}
										onUse={(id) => void chooseProvider(id)}
										onChoose={() => setModelMenuOpen(true)}
									/>
								),
							}
						: {})}
				/>
			) : (
				<>
					{(handoff || edit?.handoff) && !staleDraft ? (
						<div className="min-h-0 flex-1" />
					) : (
						<EmptyState
							document={document}
							disabled={starting || blocked || uploading}
							onPick={(text) => void start(text)}
							onTranslate={() => setTranslating(true)}
						/>
					)}

					<Composer
						notice={document.locked ? <LockedNotice document={document} /> : undefined}
						// A draft arriving while the box is open replaces the text in it; attached files stay.
						initialText={draft ?? undefined}
						document={document}
						context={context}
						onContextChange={(next) => {
							cancelStart();
							setContext(next);
						}}
						streaming={starting}
						disabled={blocked || !provider}
						threadId={null}
						key={composerKey}
						ensureThread={ensureThread}
						onFileActivity={setUploading}
						onTextChange={editText}
						onSend={(text, attachments) => void start(text, { attachments })}
						onStop={cancelStart}
					/>
				</>
			)}
		</>
	);
}

type EarlierConversationProps = { thread: ThreadSummary; document: AssistantDocument; headStart: ReactNode };

/**
 * One of this document's conversations other than its live one, under Conversations: an archived one, read-only until
 * it is unarchived (then it is This resume again), or a Prepare review.
 */
function EarlierConversation({ thread, document, headStart }: EarlierConversationProps) {
	const providers = useHasUsableAiProvider();
	const actions = useConversationActions();
	const archived = !isLive(thread);
	const saved = providers.usableProviders.find((item) => item.id === thread.aiProviderId);
	// Prepare reviews have a reply box of their own. The fresh thread detail owns
	// its unsent uploads. Never hand a queued send or a file to another thread.
	const [input, save] = useWindowDraft<{
		owner: string;
		providerId: string;
		context: MessageContext;
		text: string;
	}>(JSON.stringify(["review", document.kind, document.id, thread.id]), true);
	const [text, setText] = useState(input?.text ?? "");
	const [context, setContext] = useState(input?.context ?? DEFAULT_CONTEXT);
	const review = useWindowReview(input, thread.id, saved?.id);
	useLayoutEffect(() => {
		if (thread.review && !archived && saved && !review) save({ owner: thread.id, providerId: saved.id, context, text });
	}, [thread, archived, saved, review, save, context, text]);
	return (
		<>
			<header className="flex min-h-[52px] shrink-0 items-center gap-1.5 border-b border-line py-1.5 ps-1.5 pe-2.5">
				{headStart}
				<div className="grid min-w-0 flex-1">
					<h3 title={thread.title} className="truncate text-[15px]/[22px] font-semibold">
						{thread.title}
					</h3>
					<p className="truncate text-xs text-ink-3">
						{archived ? <Trans>Archived. Unarchive it to continue.</Trans> : thread.providerLabel}
					</p>
				</div>
				{archived && (
					<Button variant="secondary" size="sm" onClick={() => void actions.unarchive(thread)}>
						<Trans>Unarchive</Trans>
					</Button>
				)}
			</header>
			<ConversationLoader
				threadId={thread.id}
				document={document}
				unread={thread.unread}
				expectedProviderId={thread.aiProviderId ?? undefined}
				providerLabel={saved?.label ?? thread.providerLabel ?? t`your provider`}
				initialContext={context}
				onContextChange={setContext}
				onTextChange={(value, pasted) =>
					setText((previous) =>
						!pasted || (pasted.threadId === thread.id && pasted.text === previous) ? value : previous,
					)
				}
				draft={text}
				onDraftUsed={() => setText("")}
				notice={review}
				onPromptSent={() => undefined}
				onSwitchModel={() => undefined}
				destinationUnavailable={archived || !saved || !!review}
			/>
		</>
	);
}

const NO_ATTACHMENTS: ChatAttachment[] = [];

type ConversationLoaderProps = {
	unread?: boolean | undefined;
	liveOnly?: boolean;
	checkingList?: boolean;
	handoff?: AssistantDraft | null;
	onHandoffReady?: ((request: AssistantDraft, owner: string) => void) | undefined;
	refreshOwner?: () => void;
	listFailed?: boolean;
	onTextChange?: ChangeDraft;
	onMissing?: (id: string) => void;
	queuedSend?: QueuedSend | null;
	expectedProviderId?: string | undefined;
	onDestinationConflict?: (text: string) => void;
	onContextChange?: (context: MessageContext) => void;
	onQueueFailed?: () => void;
	threadId: string;
	document: AssistantDocument;
	providerLabel: string;
	sharing?: MessageContext;
	initialContext: MessageContext;
	onPromptSent: () => void;
	onSwitchModel: () => void;
	/** Nothing can be sent: no connection, or an archived conversation. */
	destinationUnavailable: boolean;
	/** Text waiting in the reply box (a link's `?ask=`, ⌘K, a chat's hand-off), sent only on Send. */
	draft?: string | null;
	onDraftUsed?: () => void;
	notice?: ReactNode;
};

/** Reads the conversation fresh each time it opens: the chat takes its messages once, when it mounts. */
function ConversationLoader({
	threadId,
	document,
	destinationUnavailable,
	liveOnly = false,
	checkingList = false,
	handoff,
	onHandoffReady,
	refreshOwner,
	listFailed = false,
	onMissing,
	queuedSend,
	onQueueFailed,
	sharing,
	...props
}: ConversationLoaderProps) {
	const queryClient = useQueryClient();
	const tab = useEditorStore((state) => state.assistantTab);
	const navigate = useNavigate();
	// Carry the job into the copy only when it matches the posting used to make it.
	const { applicationId } = useSearch({ strict: false });
	const thread = useQuery({
		...orpc.agent.threads.get.queryOptions({ input: { id: threadId } }),
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
	});
	// Returning from Conversations used to mount a fresh loader. Check again without replacing the composer.
	const [fileActivity, setFileActivity] = useState(false);
	const [streaming, setStreaming] = useState(false);
	const { refetch } = thread;
	const { checking, check, result } = useReturnCheck(
		useCallback(
			async (isCurrent: () => boolean) => {
				const detail = await readCurrent(refetch, isCurrent);
				return detail
					? {
							handoff,
							thread: detail.thread,
							snapshot:
								!streaming && !fileActivity
									? { messages: detail.messages, files: detail.attachments?.filter((file) => !file.messageId) ?? [] }
									: null,
						}
					: null;
			},
			[refetch, streaming, fileActivity, handoff],
		),
		{ handoff, enabled: liveOnly },
	);
	// The read may predate a file upload or removal. Check again when it settles.
	const deferred = useRef(false);
	useEffect(() => {
		if (checking && fileActivity) deferred.current = true;
		if (deferred.current && !fileActivity) {
			deferred.current = false;
			check();
		}
	}, [check, checking, fileActivity]);
	const summary = thread.data?.thread;
	const mismatch =
		(liveOnly || summary?.review === true) &&
		!!summary &&
		thread.isFetchedAfterMount &&
		(summary.aiProviderId ?? undefined) !== props.expectedProviderId;
	const blocked = checkingList || checking || thread.isError || mismatch;
	// A switch can complete in another tab or overtake the detail read. Reconcile
	// both sides once per disagreement, then leave a retry if they still differ.
	const reconciling = useRef(false);
	useEffect(() => {
		if (!mismatch) {
			reconciling.current = false;
			return;
		}
		if (reconciling.current || thread.isFetching) return;
		reconciling.current = true;
		if (refreshOwner) refreshOwner();
		else void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		check();
	}, [mismatch, thread.isFetching, refreshOwner, check, queryClient]);
	const missing = thread.isFetchedAfterMount && thread.error instanceof ORPCError && thread.error.code === "NOT_FOUND";
	useEffect(() => {
		if (missing && !handoff) onMissing?.(threadId);
	}, [missing, handoff, onMissing, threadId]);
	const obsolete =
		liveOnly &&
		thread.isFetchedAfterMount &&
		summary &&
		(!isLive(summary) || summary.review || !aboutDocument(summary, document));
	// Never treat a missing detail as proof the document has no replacement.
	const contradiction = !!obsolete || (missing && !!handoff) || (!!summary && summary.id !== threadId);
	// Never redirect a queued send or replay it when a failed read recovers.
	// A file that another tab removed or sent no longer belongs to this draft.
	const attachments = queuedSend?.attachments ?? NO_ATTACHMENTS;
	const retryDraft =
		queuedSend &&
		(queuedSend.providerId !== props.expectedProviderId ||
			(thread.isFetchedAfterMount &&
				(thread.isError ||
					contradiction ||
					listFailed ||
					destinationUnavailable ||
					thread.data?.isReadOnly ||
					!sharing ||
					!sameSharing(queuedSend.context, sharing) ||
					summary?.aiProviderId !== queuedSend.providerId ||
					attachments.some(
						(sent) => !thread.data?.attachments?.some((file) => file.id === sent.id && !file.messageId),
					))))
			? queuedSend.text
			: null;
	useEffect(() => {
		if (retryDraft) onQueueFailed?.();
	}, [retryDraft, onQueueFailed]);
	useEffect(() => {
		if (!contradiction) return;
		if (refreshOwner) refreshOwner();
		else void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
	}, [contradiction, queryClient, refreshOwner]);
	useEffect(() => {
		if (!handoff || !onHandoffReady || checking || thread.isFetching || thread.isError || contradiction) return;
		if (
			result?.handoff === handoff &&
			result.thread.id === threadId &&
			liveConversationOfDocument([result.thread], document)
		)
			onHandoffReady(handoff, threadId);
	}, [handoff, onHandoffReady, checking, thread.isFetching, thread.isError, contradiction, result, threadId, document]);
	// The first accepted edit on a base resume belongs on a copy.
	const copyFirst =
		document.kind === "resume" &&
		!document.madeFor &&
		summary?.workingResumeId === document.id &&
		summary.sourceResumeId === document.id;
	const working = useMemo<AssistantDocument>(
		() =>
			copyFirst
				? {
						...document,
						accept: (proposals) => {
							void acceptOnCopy({
								threadId,
								resumeId: document.id,
								posting: document.posting,
								explicitApplicationId: applicationId,
								proposals,
								queryClient,
								// The panel opens on This resume there: this conversation once moved, or the copy's own.
								open: (copyId, conversationId) =>
									navigate({
										to: "/builder/$resumeId",
										params: { resumeId: copyId },
										search: {
											assistant: conversationId ?? threadId,
											// A move discovered in another tab may belong to a different job.
											applicationId:
												(conversationId !== threadId || copyId === document.id) &&
												document.posting?.id === applicationId
													? applicationId
													: undefined,
										},
									}),
							});
							// Recorded by the copy's save once it's applied there.
							return { applied: [], stale: [] };
						},
					}
				: document,
		[copyFirst, document, threadId, queryClient, navigate, applicationId],
	);

	// List and detail can fail in one batched request. Offer one retry for both.
	const retry = () => {
		if (handoff || listFailed || mismatch) {
			if (refreshOwner) refreshOwner();
			else void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		}
		check();
	};
	// A moved thread cannot supply this editor's proposals. Keep a failed first
	// message readable even if there is no safe composer to mount yet.
	if ((thread.error && !thread.data) || contradiction || (summary && !aboutDocument(summary, document)))
		return (
			<>
				{thread.error || listFailed || handoff ? (
					<RetryCheck retry={retry} />
				) : (
					<Notice>
						<Trans>This conversation couldn't be opened. Refresh the page to try again.</Trans>
					</Notice>
				)}
				{props.draft && !handoff && (
					<p className="mx-4 overflow-auto text-sm wrap-anywhere whitespace-pre-wrap select-text">{props.draft}</p>
				)}
			</>
		);
	if (!thread.data || !thread.isFetchedAfterMount)
		return (
			// Hidden for the first 150ms, so a quick refetch never flashes a spinner.
			<div className="grid flex-1 place-items-center transition-opacity delay-150 duration-standard ease-enter starting:opacity-0">
				<Spinner />
			</div>
		);

	return (
		<Conversation
			publishProposals={!liveOnly || tab === "document"}
			threadId={threadId}
			initialMessages={thread.data.messages}
			refreshed={result?.snapshot ?? null}
			onFileActivity={setFileActivity}
			onStreaming={setStreaming}
			interrupted={thread.data.interrupted ?? []}
			initialAttachments={(thread.data.attachments ?? []).filter(
				(file) => !file.messageId && (retryDraft || !attachments.some((sent) => sent.id === file.id)),
			)}
			activeRun={Boolean(thread.data.thread.activeRunId)}
			document={working}
			readOnly={blocked || thread.data.isReadOnly || destinationUnavailable || !isLive(thread.data.thread)}
			localEditsLocked={blocked || document.locked || !thread.data.document || !isLive(thread.data.thread)}
			{...props}
			notice={
				thread.isError || listFailed || mismatch ? (
					<>
						<RetryCheck retry={retry} />
						{props.notice}
					</>
				) : (
					props.notice
				)
			}
			prompt={retryDraft || thread.isFetching ? null : (queuedSend?.text ?? null)}
			promptAttachments={attachments}
			queuedRequest={queuedSend}
			draft={props.draft ?? (queuedSend?.automatic ? null : retryDraft)}
			// A locked document still takes questions; the banner says why edits wait, with Unlock.
			banner={document.locked ? <LockedNotice document={document} /> : undefined}
		/>
	);
}

/** "Working on a copy", with the resume it came from one link away. */
function CopyLine({ original, company }: { original: string; company: string | undefined }) {
	// Usually cached: the builder had it open just before the copy.
	const { data } = useQuery(orpc.resume.getById.queryOptions({ input: { id: original } }));
	const name = data?.name;
	return (
		<span className="flex flex-1 flex-wrap items-start justify-between gap-x-3 gap-y-1">
			<span>
				{company && name ? (
					<Trans>
						Working on a copy made for {company}: {name} is unchanged.
					</Trans>
				) : company ? (
					<Trans>Working on a copy made for {company}: the resume it came from is unchanged.</Trans>
				) : name ? (
					<Trans>Working on a copy. {name} is unchanged.</Trans>
				) : (
					<Trans>Working on a copy. The resume it came from is unchanged.</Trans>
				)}
			</span>
			<Link
				// Never from a job: the original is the resume the copy was made from, which the job doesn't own.
				to="/builder/$resumeId"
				params={{ resumeId: original }}
				className="font-medium text-accent-text hover:underline"
			>
				<Trans>Open original</Trans>
			</Link>
		</span>
	);
}

function Notice({ children }: { children: ReactNode }) {
	return <div className="m-4 rounded-xl bg-sunken p-4 text-sm text-ink-2">{children}</div>;
}

/** `prompt` is what's sent when it differs from the label (the measured overflow goes with Tighten). */
/** `edits: false` for tasks that answer or draft rather than edit, which a locked document still takes. */
type Suggestion = { icon: IconName; label: string; hint: string; prompt?: string; edits?: false };

/** The page's overflow as last drawn; undefined before the page has been drawn. */
type Overflow = ReturnType<typeof measureOverflow> | undefined;

/** Tighten asks with the page's real overflow, so the reply can say honestly whether text edits close it. */
function tightenPrompt(overflow: Overflow, pages: number) {
	const ask = pages === 1 ? t`Tighten to one page` : t`Tighten to ${pages} pages`;
	if (overflow === undefined) return ask;
	if (!overflow) return t`${ask}. It fits within the planned pages, so only cut what's weak.`;
	const first = overflow.spills[0];
	if (first && first.pages.length === 1 && first.lines) {
		const page = first.authoredPage;
		const lines = first.lines;
		return t`${ask}. Page ${ph({ page: i18n.number(page) })} runs over by about ${ph({ lines: i18n.number(lines) })} lines.`;
	}
	const count = overflow.pageCount;
	return t`${ask}. It currently runs to ${ph({ count: i18n.number(count) })} pages.`;
}

function suggestionsFor(
	document: AssistantDocument,
	prepare: boolean,
	pages: number,
	overflow?: Overflow,
): Suggestion[] {
	const tailor: Suggestion[] = document.posting
		? [
				{
					icon: "briefcase",
					label: t`Tailor to the ${document.posting.company} posting`,
					hint: t`Uses the linked application`,
				},
			]
		: [];

	// Prepare for next step: the application's fit, a follow-up and the interview (what the copilot did).
	if (prepare && document.posting)
		return [
			{
				icon: "briefcase",
				label: t`How well do I fit this role?`,
				hint: t`Compares your resume with the posting`,
				edits: false,
			},
			{
				icon: "envelope-simple",
				label: t`Draft a follow-up email`,
				hint: t`Short and polite, for the recruiter`,
				edits: false,
			},
			{
				icon: "chat-text",
				label: t`Prepare me for the interview`,
				hint: t`Likely questions, from the posting and your resume`,
				edits: false,
			},
			...tailor,
		];

	if (document.kind === "letter")
		return [
			...tailor,
			// After a draft was accepted, the one way back to a fresh draft: proposals for the whole letter.
			...(document.posting
				? [
						{
							icon: "sparkle" as const,
							label: t`Redraft from the posting`,
							hint: t`A new version of the whole letter, as edits to accept`,
						},
					]
				: []),
			{ icon: "lightning", label: t`Make the opening stronger`, hint: t`Leads with why you fit` },
			{ icon: "arrows-in-line-vertical", label: t`Make it shorter`, hint: t`Keeps the most specific parts` },
			{ icon: "text-align-left", label: t`Make it more specific`, hint: t`Uses facts from your resume` },
		];

	return [
		...tailor,
		{ icon: "scissors", label: t`Find weak bullets`, hint: t`Checks every bullet for action and result`, edits: false },
		{
			icon: "arrows-in-line-vertical",
			label: pages === 1 ? t`Tighten to one page` : t`Tighten to ${pages} pages`,
			hint: t`Suggests cuts, never deletes on its own`,
			prompt: tightenPrompt(overflow, pages),
		},
		{ icon: "text-align-left", label: t`Draft a summary`, hint: t`From your experience entries` },
	];
}

type EmptyStateProps = {
	document: AssistantDocument;
	disabled: boolean;
	onPick: (text: string) => void;
	onTranslate: () => void;
};

/** Above the composer on a locked document: questions still work, edits wait for Unlock. */
function LockedNotice({ document }: { document: AssistantDocument }) {
	return (
		<p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-info-soft px-3 py-2 text-xs text-info-text">
			<Icon name="lock" size={16} className="shrink-0" />
			<span className="flex-1">
				<Trans>Locked. I can answer questions; unlock to get edits.</Trans>
			</span>
			{document.kind === "resume" && <UnlockButton />}
		</p>
	);
}

function UnlockButton() {
	const { unlock, isPending } = useUnlockResume();
	return (
		<Button size="sm" variant="secondary" loading={isPending} onClick={unlock} aria-label={t`Unlock editing`}>
			<Trans>Unlock</Trans>
		</Button>
	);
}

function EmptyState({ document, disabled, onPick, onTranslate }: EmptyStateProps) {
	const kind = document.kind === "letter" ? t`letter` : t`resume`;
	const prepare = useEditorStore((state) => state.assistantSuggestions === "prepare");
	const pages = useEffectiveResumePages();
	const rendered = useEditorStore((state) => state.fitRendered);
	const data = useResumeStore((state) => state.resume?.data);
	const overflow =
		document.kind === "resume" && data && rendered.pageCount > 0 ? measureOverflow(data, rendered, pages) : undefined;

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-4">
			{document.kind === "resume" && document.madeFor && !prepare && (
				<LeftOpen applicationId={document.madeFor} resumeId={document.id} />
			)}
			<ChatWelcome
				description={
					<>
						{prepare && document.posting ? (
							// These tasks answer and draft; none of them edits the document.
							<Trans>
								I can see this {kind} and the {document.posting.company} posting. Ask how you fit, or get a follow-up
								email or interview prep.
							</Trans>
						) : document.posting ? (
							<Trans>
								I can see this {kind} and the {document.posting.company} posting. Suggestions come back as edits you can
								review before accepting.
							</Trans>
						) : (
							<Trans>I can see this {kind}. Suggestions come back as edits you can review before accepting.</Trans>
						)}
					</>
				}
				starters={suggestionsFor(document, prepare, pages, overflow).map((suggestion) => ({
					...suggestion,
					disabled: disabled || (document.locked && suggestion.edits !== false),
					onPick: () => onPick(suggestion.prompt ?? suggestion.label),
				}))}
			/>
			{document.kind === "resume" && (
				<button
					type="button"
					onClick={onTranslate}
					className="mt-3 text-[13px]/[18px] font-medium text-accent-text hover:underline"
				>
					<Trans>Translate into another language…</Trans>
				</button>
			)}
		</div>
	);
}

type WithoutAiProps = { document: AssistantDocument; onSetUp: () => void; onClose: () => void };

/** N1: no connection. The Set up AI line, then what works on this document without AI, one click away. */
function WithoutAi({ document, onSetUp, onClose }: WithoutAiProps) {
	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-6 pt-[11px] pb-6">
			<SetUpAiLine lead={<Trans>{ASSISTANT_NAME} needs AI.</Trans>} onSetUp={onSetUp}>
				<Trans>Everything below works without it.</Trans>
			</SetUpAiLine>
			{document.kind === "resume" ? (
				<ResumeWithoutAi resumeId={document.id} onClose={onClose} />
			) : (
				<p className="pt-6 text-[13px]/[18px] text-ink-3">
					<Trans>
						With a connection, {ASSISTANT_NAME} proposes edits to this letter. You accept or reject each one, and
						nothing changes until you do.
					</Trans>
				</p>
			)}
		</div>
	);
}

/** Resume editor only: it switches the editor's mode. */
function ResumeWithoutAi({ resumeId, onClose }: { resumeId: string; onClose: () => void }) {
	const data = useResumeStore((state) => (state.resume?.id === resumeId ? state.resume.data : undefined));
	const check = useMemo(() => {
		if (!data) return null;
		const report = lintResumeForAts(data);
		return { report, count: buildIssues(report, data).length };
	}, [data]);
	const applications = useQuery(applicationsListQueryOptions());
	const job = applications.data?.find((application) => application.status === "saved" && !application.resumeId);
	const checkHint = check
		? plural(check.count, {
				one: `# thing to review · ${i18n.number(check.report.passedRules)} of ${i18n.number(check.report.totalRules)} checks pass`,
				other: `# things to review · ${i18n.number(check.report.passedRules)} of ${i18n.number(check.report.totalRules)} checks pass`,
			})
		: t`Spelling, length and what's missing`;

	const navigate = useNavigate();
	const openDialog = useDialogStore((state) => state.openDialog);
	const go = (mode: "write" | "check", checkTab?: "issues" | "match") => {
		if (checkTab) useEditorStore.setState({ checkTab });
		// A phone keeps its last view otherwise, which may be the page rather than Write.
		if (mode === "write") useEditorStore.setState({ mobileView: "write" });
		onClose();
		void navigate({
			to: "/builder/$resumeId",
			params: { resumeId },
			search: (previous: Record<string, unknown>) => ({
				...previous,
				mode: mode === "write" ? undefined : mode,
				assistant: undefined,
			}),
		});
	};
	const caret = <Icon name="caret-right" size={18} className="text-ink-3" />;
	const tile = (icon: IconName) => (
		<span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-sunken text-ink-2">
			<Icon name={icon} />
		</span>
	);

	return (
		<>
			<h3 className="pt-8 pb-1 t-section-title">
				<Trans>On this resume, without AI</Trans>
			</h3>
			<div className="flex flex-col">
				<ListRow
					render={<button type="button" onClick={() => go("check", "issues")} />}
					leading={tile("seal-check")}
					title={<Trans>Check it</Trans>}
					subtitle={checkHint}
					trailing={caret}
				/>
				<ListRow
					render={<button type="button" onClick={() => go("check", "match")} />}
					leading={tile("target")}
					title={<Trans>Match it against a job</Trans>}
					subtitle={<Trans>Which terms from a posting appear in it</Trans>}
					trailing={caret}
				/>
				<ListRow
					render={
						<button
							type="button"
							onClick={() => openDialog("document.new", { step: "copy", sourceResumeId: resumeId })}
						/>
					}
					leading={tile("copy")}
					title={<Trans>Copy it for a job</Trans>}
					subtitle={job ? t`${job.company} is saved and has no resume yet` : t`A tailored copy, linked to the job`}
					trailing={caret}
				/>
				<ListRow
					render={<button type="button" onClick={() => go("write")} />}
					leading={tile("pencil-simple")}
					title={<Trans>Edit a section</Trans>}
					subtitle={<Trans>Every section and entry, in Write</Trans>}
					trailing={caret}
				/>
			</div>
			<p className="pt-6 text-[13px]/[18px] text-ink-3">
				<Trans>
					With a connection, {ASSISTANT_NAME} proposes numbered edits. You accept or reject each one, and nothing
					changes until you do.
				</Trans>
			</p>
		</>
	);
}
