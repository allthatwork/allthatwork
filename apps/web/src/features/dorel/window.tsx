import type { Conversation } from "./conversations";
import type { WindowMessage, WindowState } from "./window-channel";
import type { DocumentRef } from "@/features/assistant/subject";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import { useEffectEvent, useLayoutEffect, useState } from "react";
import { useMediaQuery } from "usehooks-ts";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { useConversationActions } from "./actions";
import { ConversationList } from "./conversation-list";
import { useConversationPages } from "./conversation-pages";
import { liveConversationOf, NEW_CHAT } from "./conversations";
import { HEARTBEAT_MS, FOLLOW_READ_MS } from "./limits";
import { DorelPanel, LIST } from "./panel";
import { useDorelPanel } from "./store";
import { channelName, follow, sameSubject } from "./window-channel";
import { WindowLetter, WindowResume } from "./window-document";
import { WindowFrameContext } from "./window-frame";
import { leaveRequest } from "./window-requests";
import { useWindowSave } from "./window-save";
import {
	useWindowStatus,
	leaseFor,
	mirror,
	ownerKey,
	snapshot,
	snapshotKey,
	windowKey,
	windowLock,
	holdWindowLock,
} from "./window-state";
import { takeAssistantHandoff } from "@/features/assistant/handoff";
import { liveConversationOfDocument } from "@/features/assistant/subject";
import { useCommandPaletteStore } from "@/features/command-palette/store";
import { useLetterEditorStore } from "@/features/letters/store";
import { WindowResumeId, useResumeStore } from "@/features/resume/builder/draft";
import { useEditorStore } from "@/features/resume/editor/store";
import { getAccountGeneration, getAccountId, subscribeAccountChange } from "@/libs/auth/account-scope";
import { client, orpc } from "@/libs/orpc/client";

type FollowedNameProps = { document: DocumentRef };

// Use the same query cache as the editor, without loading the followed
// document into the selected document's store (also after a popup reload).
function FollowedName({ document }: FollowedNameProps) {
	const input = { id: document.id };
	const resume = useQuery({ ...orpc.resume.getById.queryOptions({ input }), enabled: document.kind === "resume" });
	const letter = useQuery({
		...orpc.coverLetters.getById.queryOptions({ input }),
		enabled: document.kind === "letter",
	});
	return (document.kind === "resume" ? resume : letter).data?.name ?? t`the main window`;
}

type WindowProps = { user: string };
function select(state: WindowState) {
	useDorelPanel.setState({
		tab: state.tab === "application" ? "application" : "conversations",
		conversation: state.conversation,
		offers: state.offers,
	});
	useEditorStore.setState({
		assistantOpen: true,
		assistantTab: state.tab === "document" ? "document" : "conversations",
		assistantPrompt: null,
		assistantDraft: null,
	});
}

export function AssistantWindow({ user }: WindowProps) {
	const [token] = useState(() => sessionStorage.getItem(ownerKey(user)));
	const [initial] = useState(() => snapshot(user));
	const [state, setState] = useState(initial);
	const ready = useWindowStatus((s) => s.initialized);
	const navigate = useNavigate();
	const wide = useMediaQuery("(min-width: 900px)");
	const [earlier, setEarlier] = useState(false);
	const pages = useConversationPages();
	const threads = pages.threads.data ?? [];
	const actions = useConversationActions({
		onDeleted: (thread) => {
			if (thread.id === conversation) choose(LIST);
		},
	});
	const subject = state?.subject;
	const doc = subject?.document;
	const [generation] = useState(getAccountGeneration);
	// The selected document owns the editor, saves and docking. The main
	// window still owns the banner and the contextual tab while following.
	const context = state?.following ? state.main : subject;
	const manual = state?.following && !sameSubject(state.subject, state.main);
	const id = context?.applicationId;
	const currentAccount = user === getAccountId() && generation === getAccountGeneration();
	// A newly created application may not be in this window's list cache.
	const application = useQuery({
		queryKey: ["window-application", user, generation, id],
		enabled: !!id && currentAccount,
		queryFn: ({ signal }) => {
			if (!id || user !== getAccountId() || generation !== getAccountGeneration()) throw Error();
			return client.applications.getById(
				{ id },
				{
					context: { accountId: user },
					signal: AbortSignal.any([signal, AbortSignal.timeout(FOLLOW_READ_MS)]),
				},
			);
		},
		staleTime: 0,
		retry: false,
		networkMode: "always",
		refetchOnWindowFocus: false,
	});
	const followed = {
		application:
			currentAccount && application.isFetchedAfterMount && application.isSuccess && application.data?.id === id
				? application.data
				: undefined,
		loading: application.isFetching,
		retry: () => void application.refetch(),
	};
	const company = followed.application?.company;
	const mainDoc = context?.document;
	const resume = useResumeStore((s) => (s.resume?.id === doc?.id ? s.resume?.name : null));
	const letter = useLetterEditorStore((s) => (s.letter?.id === doc?.id ? s.letter?.name : null));
	const selectedName = doc?.kind === "letter" ? letter : resume;
	const label = mainDoc ? (
		manual ? (
			<FollowedName document={mainDoc} />
		) : (
			selectedName
		)
	) : company ? (
		t`${company} application`
	) : null;
	const tab = useDorelPanel((s) => s.tab);
	const editorTab = useEditorStore((s) => s.assistantTab);
	const conversation = useDorelPanel((s) => s.conversation);
	const activeTab = doc ? editorTab : tab;
	const current =
		activeTab === "document" && doc
			? liveConversationOfDocument(threads, doc)?.id
			: activeTab === "application" && subject?.applicationId
				? liveConversationOf(threads, subject.applicationId)?.id
				: conversation;

	const change = (next: WindowState) => {
		select(next);
		setState(next);
	};
	const { save, busy, notice } = useWindowSave(user, token, subject);
	const dock = () => void save(close);
	const close = () => {
		if (!token) return;
		if (!window.opener || window.opener.closed) {
			localStorage.removeItem(windowKey(user));
			window.name = "";
			void navigate({
				to: "/dashboard/dorel/{-$conversationId}",
				params: { conversationId: conversation === LIST ? undefined : (conversation ?? undefined) },
			});
			return;
		}
		const channel = new BroadcastChannel(channelName(user));
		channel.postMessage({ type: "dock", token } satisfies WindowMessage);
		channel.close();
		window.close();
	};
	const receive = useEffectEvent((data: WindowMessage) => {
		if (!state || data.token !== token) return;
		if (data.type === "return") dock();
		if (data.type === "context") {
			const next = follow(state, data.subject);
			if (state.following && !sameSubject(state.main, data.subject)) change(next);
			else if (JSON.stringify(next) !== JSON.stringify(state)) setState(next);
		}
	});
	useLayoutEffect(() => {
		if (!initial || !token || token !== leaseFor(user)?.token) {
			window.close();
			return;
		}
		select(initial);
		useWindowStatus.setState({ initialized: true });
		const channel = new BroadcastChannel(channelName(user));
		const beat = () => {
			if (user !== getAccountId() || leaseFor(user)?.token !== token) {
				window.close();
				return;
			}
			localStorage.setItem(windowKey(user), JSON.stringify({ token, at: Date.now() }));
			channel.postMessage({
				token,
				type: "heartbeat",
				visible: document.visibilityState === "visible",
			} satisfies WindowMessage);
		};
		channel.onmessage = ({ data }: MessageEvent<WindowMessage>) => {
			if (data.token !== token) return;
			if (data.type === "focus") {
				window.focus();
				beat();
			} else {
				// Acknowledge Dock back even when saving fails or takes longer than the reply timeout.
				if (data.type === "return") beat();
				receive(data);
			}
		};
		const unsubscribe = subscribeAccountChange(() => window.close());
		const release = holdWindowLock(windowLock(user, token));
		const goodbye = () => {
			// Without locks, only a real page departure can confirm a missing writer.
			// Give a reload a full heartbeat timeout to reclaim this lease.
			if (user === getAccountId() && leaseFor(user)?.token === token)
				localStorage.setItem(windowKey(user), JSON.stringify({ token, at: Date.now(), departed: true }));
			channel.postMessage({ token, type: "goodbye" } satisfies WindowMessage);
		};
		window.addEventListener("pagehide", goodbye);
		window.addEventListener("pageshow", beat);
		const timer = setInterval(beat, HEARTBEAT_MS);
		beat();
		return () => {
			unsubscribe();
			clearInterval(timer);
			window.removeEventListener("pagehide", goodbye);
			window.removeEventListener("pageshow", beat);
			release();
			channel.close();
		};
	}, [initial, token, user]);
	useLayoutEffect(() => {
		if (!ready || !state) return;
		mirror(snapshotKey(user), { ...state, tab: activeTab, conversation });
	}, [activeTab, conversation, ready, state, user]);
	useLayoutEffect(() => {
		if (!ready || !state) return;
		if (state.subject.posting !== new URLSearchParams(location.search).get("applicationId")?.toString())
			void navigate({
				to: "/dorel/{-$conversationId}",
				params: { conversationId: undefined },
				search: { applicationId: state.subject.posting },
				replace: true,
			});
	}, [navigate, ready, state]);

	// The command palette and links in answers use the app router. Keep chats here,
	// and show other destinations in the main tab without replacing the popup.
	useBlocker({
		enableBeforeUnload: false,
		shouldBlockFn: ({ next }) => {
			if (!window.opener || window.opener.closed || next.pathname.startsWith("/dorel")) return false;
			if (next.pathname.startsWith("/dashboard/dorel") || next.pathname.startsWith("/agent/")) {
				const id = next.pathname.split("/").at(-1);
				const thread = pages.rows.find((item) => item.id === id);
				if (thread?.scope === "document") openDocument(thread);
				// One the list doesn't have is looked up where it opens; one that is gone shows the list.
				else choose(!id || id === "dorel" ? LIST : id);
				return true;
			}
			if (next.pathname.startsWith("/dashboard") || next.pathname.startsWith("/builder")) {
				if (!token || user !== getAccountId() || token !== leaseFor(user)?.token) return true;
				const search: Record<string, string> = {};
				for (const [name, value] of Object.entries(next.search))
					if (typeof value === "string" && name !== "ask") search[name] = value;
				const resumeId = "resumeId" in next.params ? next.params.resumeId : undefined;
				const text = resumeId && takeAssistantHandoff(user, resumeId);
				if (state && resumeId && text) {
					const target = { kind: "resume" as const, id: resumeId };
					leaveRequest(user, target, text);
					change({
						...state,
						subject: {
							document: target,
							posting: search.applicationId,
							applicationId: null,
							tab: undefined,
							onDorelPage: false,
						},
						tab: "document",
						conversation: LIST,
						offers: [],
					});
				}
				const channel = new BroadcastChannel(channelName(user));
				channel.postMessage({ type: "navigate", token, path: next.pathname, search } satisfies WindowMessage);
				channel.close();
				return true;
			}
			return false;
		},
	});
	if (!ready || !state || !subject) return null;
	function recover() {
		if (!state) return;
		void save(() => {
			mirror(snapshotKey(user), {
				...state,
				subject: { document: null, applicationId: null, onDorelPage: false },
				tab: "conversations",
				conversation: LIST,
				offers: [],
				unavailable: true,
			});
			close();
		});
	}
	function choose(id: string) {
		if (!state) return;
		change({ ...state, tab: "conversations", conversation: id, offers: [] });
	}
	function openDocument(thread: Conversation) {
		if (!state) return;
		const id = thread.coverLetterId ?? thread.workingResumeId;
		if (!id) return;
		const document = { kind: thread.coverLetterId ? ("letter" as const) : ("resume" as const), id };
		const live = liveConversationOfDocument(threads, document)?.id === thread.id;
		const matching = [state.subject, state.main].find(
			(item) => item.document?.kind === document.kind && item.document.id === id,
		);
		change({
			...state,
			subject: matching ?? { applicationId: null, tab: undefined, onDorelPage: false, document },
			tab: live ? "document" : "conversations",
			conversation: live ? LIST : thread.id,
			offers: [],
		});
	}
	const frame = {
		actions: (
			<>
				{wide && (
					<IconButton
						icon="magnifying-glass"
						label={t`Search or jump to…`}
						onClick={() => useCommandPaletteStore.getState().setOpen(true)}
					/>
				)}
				<Button variant="secondary" size="sm" disabled={busy} onClick={dock}>
					<Icon name="arrow-square-in" />
					<Trans>Dock back</Trans>
				</Button>
			</>
		),
		banner: (
			<>
				{notice}
				<div className="mt-2 flex shrink-0 items-center gap-2 border-y border-line bg-bg px-4 py-2 text-[13px] text-ink-2 sm:px-6">
					<Icon className="shrink-0" name={state.following ? "eye" : "eye-slash"} />
					<span className="min-w-0 flex-1 wrap-anywhere">
						{state.following ? (
							<>
								<b>
									<Trans>Following:</Trans>
								</b>{" "}
								{label ?? t`the main window`}
							</>
						) : (
							<Trans>
								<b>Not following the main window.</b> It stays on the conversation you pick.
							</Trans>
						)}
					</span>
					<button
						type="button"
						className="font-medium text-accent-text hover:underline"
						onClick={() =>
							state.following ? setState({ ...state, following: false }) : change(follow(state, state.main, true))
						}
					>
						{state.following ? <Trans>Stop following</Trans> : <Trans>Follow</Trans>}
					</button>
				</div>
			</>
		),
		list: wide ? (
			<div className="p-3">
				<ConversationList
					threads={pages.rows}
					older={pages.older}
					currentId={current ?? null}
					earlier={earlier}
					onEarlierChange={setEarlier}
					actions={actions}
					onNew={() => choose(NEW_CHAT)}
					rowLink={(thread) => (
						<button
							type="button"
							onClick={() => (thread.scope === "document" ? openDocument(thread) : choose(thread.id))}
						/>
					)}
				/>
			</div>
		) : null,
		manual: manual
			? {
					selectedName,
					label: mainDoc ? (
						mainDoc.kind === "letter" ? (
							<Trans>This letter</Trans>
						) : (
							<Trans>This resume</Trans>
						)
					) : id ? (
						<Trans>This application</Trans>
					) : null,
					open: () => change(follow(state, state.main, true)),
					back: activeTab === "document" ? () => choose(LIST) : null,
				}
			: undefined,
		choose,
		openDocument,
	};
	return (
		<main className="h-dvh bg-surface">
			<WindowFrameContext value={frame}>
				{doc?.kind === "resume" ? (
					<WindowResumeId value={doc.id}>
						<WindowResume key={doc.id} id={doc.id} dock={dock} recover={recover} />
					</WindowResumeId>
				) : doc ? (
					<WindowLetter key={doc.id} id={doc.id} dock={dock} recover={recover} />
				) : (
					<DorelPanel context={subject} followed={followed} />
				)}
			</WindowFrameContext>
		</main>
	);
}
