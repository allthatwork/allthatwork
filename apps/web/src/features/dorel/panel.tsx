import type { DorelContext } from "./context";
import type { Conversation } from "./conversations";
import type { DorelTab } from "./store";
import type { KeyboardEvent, ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { use, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { Tabs, TabsList, TabsTrigger } from "@reactive-resume/ui/components/tabs";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { useConversationActions } from "./actions";
import { ApplicationConversation } from "./application-conversation";
import { ReportAttention, WaitingLine } from "./attention";
import { ConversationList } from "./conversation-list";
import { useConversationPages, useOpenConversation } from "./conversation-pages";
import { NEW_CHAT, openingConversation, opensHere, readLastConversation, writeLastConversation } from "./conversations";
import { DorelConversation } from "./dorel-conversation";
import { closeDorelPanel, useDorelPanel } from "./store";
import { OpenWindow } from "./window-controls";
import { WindowFrameContext } from "./window-frame";
import { SplitFrame } from "@/components/calm/split-frame";
import { SetUpAi } from "@/features/ai/set-up-ai";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";

/** In the store: the Conversations tab shows the list. */
export const LIST = "list";

type DorelPanelProps = {
	context: DorelContext;
	followed?: {
		application: React.ComponentProps<typeof ApplicationConversation>["application"] | undefined;
		loading: boolean;
		retry: () => void;
	};
};

/**
 * Dorel beside any dashboard page: the name, the open conversation's connection and Close, then This application (only
 * on a page about one) and Conversations. Esc with focus inside closes it, as the button and ⌘J do.
 */
export function DorelPanel({ context, followed }: DorelPanelProps) {
	const storedTab = useDorelPanel((state) => state.tab);
	const applications = useQuery({
		...applicationsListQueryOptions(),
		enabled: !followed && context.applicationId !== null,
	});
	const application = followed
		? followed.application
		: applications.data?.find((item) => item.id === context.applicationId);
	const tab: DorelTab = context.applicationId ? storedTab : "conversations";

	return (
		<DorelPanelFrame
			tabs={[
				...(context.applicationId ? [{ value: "application", label: <Trans>This application</Trans> }] : []),
				{ value: "conversations", label: <Trans>Conversations</Trans> },
			]}
			tab={tab}
			onTabChange={(value) => useDorelPanel.setState({ tab: value as DorelTab })}
			onClose={() => closeDorelPanel()}
			takeFocus={() => {
				if (!useDorelPanel.getState().focus) return false;
				useDorelPanel.setState({ focus: false });
				return true;
			}}
		>
			{(modelSlot) =>
				tab === "application" ? (
					application ? (
						<ApplicationConversation
							key={JSON.stringify([getAccountGeneration(), application.id])}
							application={application}
							followed={!!followed}
							tab={context.tab}
							modelSlot={modelSlot}
						/>
					) : (
						<div className="grid flex-1 place-items-center">
							{(followed ? followed.loading : applications.isFetching) ? (
								<Spinner />
							) : (
								<div role="alert" className="grid justify-items-center gap-2 text-sm">
									<Trans>This conversation couldn't be opened.</Trans>
									<Button onClick={followed ? followed.retry : () => void applications.refetch()}>
										<Trans>Retry</Trans>
									</Button>
								</div>
							)}
						</div>
					)
				) : (
					<PanelConversations modelSlot={modelSlot} />
				)
			}
		</DorelPanelFrame>
	);
}

type DorelPanelFrameProps = {
	tabs: { value: string; label: ReactNode }[];
	tab: string;
	onTabChange: (tab: string) => void;
	onClose: () => void;
	/** Whether it was opened just now (not restored by a reload), so focus moves into it; clears the mark. */
	takeFocus: () => boolean;
	className?: string;
	/** The open tab's content, given the header's slot for the open conversation's connection. */
	children: (modelSlot: HTMLElement | null) => ReactNode;
};

/**
 * The panel around Dorel's tabs, beside a dashboard page and in the editor alike: the name, the connection's slot and
 * Close, then the tabs. Esc with focus inside closes it.
 */
export function DorelPanelFrame({
	tabs,
	tab,
	onTabChange,
	onClose,
	takeFocus,
	className,
	children,
}: DorelPanelFrameProps) {
	const frame = use(WindowFrameContext);
	const manual = frame?.manual;
	const [modelSlot, setModelSlot] = useState<HTMLElement | null>(null);
	const ref = useRef<HTMLElement>(null);
	const breakpoint = useBreakpoint();
	const waiting = (
		<WaitingLine
			short={!frame?.list}
			// Beside the page the panel stays open. On a phone it covers the whole page, so Build would open unseen.
			onBuild={() => {
				if (!frame && breakpoint === "mobile") useDorelPanel.setState({ open: false });
			}}
			onOpen={(id) => {
				if (frame) frame.choose(id);
				else {
					onTabChange("conversations");
					useDorelPanel.setState({ conversation: id, offers: [] });
				}
			}}
		/>
	);

	// Opening moves focus into the panel, so the keyboard and screen readers follow; a reload leaves focus be.
	useLayoutEffect(() => {
		if (takeFocus()) ref.current?.focus({ preventScroll: true });
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- once, as the panel opens
	}, []);

	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		// A menu, a rename or a dialog in the panel takes Esc first; one opened from it is outside it.
		if (event.key !== "Escape" || event.defaultPrevented) return;
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
		event.preventDefault();
		onClose();
	};

	return (
		<ReportAttention>
			<section
				ref={ref}
				tabIndex={-1}
				aria-label={ASSISTANT_NAME}
				data-dorel-panel=""
				onKeyDown={onKeyDown}
				className={cn("flex h-full min-h-0 flex-col outline-none", className)}
			>
				<header className="flex shrink-0 items-center gap-2 ps-4 pe-2.5 pt-3 sm:ps-6">
					<Icon name="sparkle" size={24} className="shrink-0 text-accent-text" />
					<h2 className="font-display text-[28px]/[34px]">{ASSISTANT_NAME}</h2>
					<div ref={setModelSlot} className="flex min-w-0 flex-1 [&_button]:max-w-full" />
					{frame ? (
						frame.actions
					) : (
						<>
							<OpenWindow />
							<IconButton icon="x" label={t`Close`} iconSize={20} className="text-ink-2" onClick={onClose} />
						</>
					)}
				</header>
				{!frame?.list && frame?.banner}
				{!frame?.list && (
					<Tabs
						value={manual ? "conversations" : tab}
						onValueChange={(value: string) => (manual ? manual.open() : onTabChange(value))}
					>
						<TabsList variant="line" className="w-full justify-start px-4 sm:px-6">
							{manual?.label && <TabsTrigger value="main">{manual.label}</TabsTrigger>}
							{tabs
								.filter((item) => !manual || item.value === "conversations")
								.map((item) => (
									<TabsTrigger key={item.value} value={item.value}>
										{item.label}
									</TabsTrigger>
								))}
						</TabsList>
					</Tabs>
				)}
				{!frame?.list && manual?.back && (
					<div className="flex shrink-0 items-center gap-1 px-2 text-sm text-ink-2">
						<IconButton icon="caret-left" label={t`Back to Conversations`} onClick={manual.back} />
						<span className="truncate">{manual.selectedName}</span>
					</div>
				)}
				{frame ? (
					<SplitFrame
						wide={!!frame.list}
						storageKey={`split:${getAccountId()}:dorel-window`}
						listLabel={t`Conversations`}
						detailLabel={t`Conversation with ${ASSISTANT_NAME}`}
						list={frame.list}
						detailOpen
						className="min-h-0 flex-1 rounded-none border-0 [&>section:last-child]:min-h-0 [&>section:last-child]:flex-1"
						detail={
							<div className="flex h-full min-h-0 flex-col">
								{frame.list && frame.banner}
								{waiting}
								{children(modelSlot)}
							</div>
						}
					/>
				) : (
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						{waiting}
						{children(modelSlot)}
					</div>
				)}
			</section>
		</ReportAttention>
	);
}

/**
 * In the editor: the conversations about its own document. Its live one is This resume (This letter); an earlier one,
 * or a Prepare review, opens here (read-only once archived).
 */
export type DocumentConversations = {
	owns: (thread: Conversation) => boolean;
	isLive: (thread: Conversation) => boolean;
	/** Shows the live one, on This resume (This letter). */
	onOpenLive: () => void;
	render: (thread: Conversation, headStart: ReactNode) => ReactNode;
};

type PanelConversationsProps = {
	modelSlot: HTMLElement | null;
	/** In the editor: its own document's conversations. Elsewhere a resume or letter conversation opens its editor. */
	document?: DocumentConversations;
};

/**
 * Conversations: the list from Dorel's page. It opens on the conversation you were last in, with Back to the list,
 * where that row is marked. A resume or letter conversation opens in its editor (in the editor, its own document's
 * open here, or on This resume).
 */
export function PanelConversations({ modelSlot, document }: PanelConversationsProps) {
	const frame = use(WindowFrameContext);
	const offers = useDorelPanel((s) => s.offers);
	const navigate = useNavigate();
	// Beside a dashboard page and in the editor alike: both have a signed-in session.
	const { session } = useRouteContext({ strict: false });
	const userId = session?.user.id ?? "";
	const conversation = useDorelPanel((state) => state.conversation);
	const setConversation = (next: string | null) => useDorelPanel.setState({ conversation: next, offers: [] });
	const pages = useConversationPages();
	const { threads } = pages;
	const [earlier, setEarlier] = useState(false);
	const actions = useConversationActions({
		onDeleted: (thread) => {
			if (thread.id === shownId) setConversation(LIST);
		},
	});
	const all = (threads.data ?? []).filter((thread) => !actions.hidden.has(thread.id));
	const opening = threads.data ? openingConversation(all, readLastConversation(userId)) : null;
	// What shows: the list, a new chat, a conversation, or (as it opens) the one you were last in, else a new chat.
	const shownId = conversation === LIST ? undefined : conversation === NEW_CHAT ? null : (conversation ?? opening);
	const row = useOpenConversation(shownId, pages, actions.hidden);
	const { summary, missing } = row;

	// Opened here (Dorel's page opens on it next time too); one gone since shows the list.
	useEffect(() => {
		if (frame && conversation === null && threads.data) useDorelPanel.setState({ conversation: opening ?? NEW_CHAT });
	}, [frame, conversation, threads.data, opening]);
	const openedHere = summary && opensHere(summary) ? summary.id : null;
	useEffect(() => {
		if (openedHere) writeLastConversation(userId, openedHere);
	}, [openedHere, userId]);
	// A resume or letter conversation shows here only in its own document's editor; its live one only on This resume.
	const own = summary && !opensHere(summary) && document?.owns(summary) ? summary : undefined;
	const live = own !== undefined && document?.isLive(own) === true;
	const foreign = summary !== undefined && !opensHere(summary) && !own;
	// A link followed in the separate window can name another document's conversation: it opens with its document.
	const elsewhere = foreign && row.lookedUp && frame && (summary.coverLetterId ?? summary.workingResumeId);
	const openDocument = useEffectEvent((thread: Conversation) => frame?.openDocument(thread));
	useEffect(() => {
		if (elsewhere) openDocument(summary);
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- once per conversation, not per refresh of its row
	}, [elsewhere, summary?.id]);
	const gone = missing || (foreign && !elsewhere && threads.isSuccess && !threads.isFetching);
	useEffect(() => {
		if (gone) setConversation(LIST);
	}, [gone]);
	const onOpenLive = document?.onOpenLive;
	useEffect(() => {
		if (!live) return;
		setConversation(LIST);
		onOpenLive?.();
	}, [live, onOpenLive]);

	const open = (thread: Conversation) => {
		if (opensHere(thread)) setConversation(thread.id);
		else if (document?.owns(thread)) {
			if (document.isLive(thread)) document.onOpenLive();
			else setConversation(thread.id);
		} else if (frame) frame.openDocument(thread);
		else void navigate({ to: "/agent/$threadId", params: { threadId: thread.id } });
	};

	if (missing || (threads.isPending && conversation !== NEW_CHAT))
		return (
			<div className="grid flex-1 place-items-center">
				<Spinner />
			</div>
		);

	if (shownId === undefined && frame?.list) return null;
	if (shownId === undefined)
		return (
			<div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 sm:px-6 lg:px-3 lg:pt-0">
				<ConversationList
					loading={threads.isPending}
					failed={threads.isError}
					compact
					threads={pages.rows}
					older={pages.older}
					// The conversation you were last in.
					currentId={opening}
					earlier={earlier}
					onEarlierChange={setEarlier}
					onNew={() => setConversation(NEW_CHAT)}
					rowLink={(thread) => <button type="button" onClick={() => open(thread)} />}
					actions={actions}
					notice={
						<SetUpAi
							className="mt-3 lg:mx-3"
							needs={<Trans>{ASSISTANT_NAME} needs AI.</Trans>}
							works={<Trans>Today, Knowledge, offers and schedules work without it.</Trans>}
						/>
					}
				/>
			</div>
		);

	const back = frame?.list ? null : (
		<IconButton
			icon="caret-left"
			label={t`Back to Conversations`}
			className="text-ink-2"
			onClick={() => setConversation(LIST)}
		/>
	);
	if (own && !live && document) return <div className="flex min-h-0 flex-1 flex-col">{document.render(own, back)}</div>;
	// Not shown here (another document's, or this one's live one, on its way to This resume).
	if (summary && !opensHere(summary))
		return (
			<div className="grid flex-1 place-items-center">
				<Spinner />
			</div>
		);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<DorelConversation
				threadId={shownId}
				summary={summary}
				threads={{
					isPending: threads.isPending,
					isError: threads.isError,
					error: threads.error,
					hasData: threads.data !== undefined,
					empty: threads.data?.length === 0,
					refetch: () => void threads.refetch(),
				}}
				lookup={row}
				offerIds={offers ?? []}
				actions={actions}
				onCreated={setConversation}
				// The wide separate window is Dorel's page; the docked panel and the narrow window are the panel.
				variant={frame?.list ? "page" : "sheet"}
				modelSlot={modelSlot}
				headStart={back}
			/>
		</div>
	);
}
