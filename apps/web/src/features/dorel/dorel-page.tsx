import type { Conversation } from "./conversations";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouteContext } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { RUN_POLL_MS } from "../runs/limits";
import { useConversationActions } from "./actions";
import { WaitingLine } from "./attention";
import { ConversationList } from "./conversation-list";
import {
	isLive,
	NEW_CHAT,
	openingConversation,
	opensHere,
	readLastConversation,
	writeLastConversation,
} from "./conversations";
import { DorelConversation } from "./dorel-conversation";
import { OpenWindow } from "./window-controls";
import { Page, PageBody } from "@/components/calm/page";
import { SplitFrame } from "@/components/calm/split-frame";
import { PhoneHeaderActions } from "@/components/layout/phone-header-actions";
import { SetUpAi } from "@/features/ai/set-up-ai";
import { orpc } from "@/libs/orpc/client";

type DorelPageProps = {
	/** The conversation in the address; `new` for a new chat; none opens on the conversation you were last in. */
	conversationId: string | undefined;
	/** Saved offers to plan for (Offers → Plan what to ask); they always start a new chat. */
	offerIds: string[];
};

/**
 * Dorel's page: every conversation on the left, the open one on the right with its own reply box. Below 1024px the
 * page opens on the list, and a row opens its conversation full screen with Back.
 */
export function DorelPage({ conversationId, offerIds }: DorelPageProps) {
	const navigate = useNavigate();
	const { session } = useRouteContext({ from: "/dashboard" });
	const userId = session.user.id;
	const breakpoint = useBreakpoint();
	const wide = breakpoint === "desktop" || breakpoint === "wide";
	const threads = useQuery({ ...orpc.agent.threads.list.queryOptions(), refetchInterval: RUN_POLL_MS });
	const [earlier, setEarlier] = useState(false);

	const isNew = conversationId === NEW_CHAT || (conversationId === undefined && offerIds.length > 0);
	const requested = isNew ? null : (conversationId ?? null);
	const toLanding = () =>
		void navigate({ to: "/dashboard/dorel/{-$conversationId}", params: { conversationId: undefined }, replace: true });

	// What the page's own address opened on a wide screen, kept while you stay there: archiving it leaves it open,
	// read-only, as it would at its own address. Undefined until the list has loaded.
	const [pinned, setPinned] = useState<string | null | undefined>(undefined);
	const actions = useConversationActions({
		onDeleted: (thread) => {
			if (thread.id === requested) toLanding();
			if (thread.id === pinned) setPinned(undefined);
		},
	});
	const all = (threads.data ?? []).filter((thread) => !actions.hidden.has(thread.id));
	const opening = threads.data ? openingConversation(all, readLastConversation(userId)) : null;
	// What shows beside the list: the address's conversation, a new chat, or (from the page's own address on a wide
	// screen) the one you were last in. A phone shows the list there instead.
	const landing = conversationId === undefined && !isNew && wide;
	if (!landing && pinned !== undefined) setPinned(undefined);
	if (landing && threads.data && pinned === undefined) setPinned(opening);
	const shownId = isNew ? null : (requested ?? (wide ? (pinned !== undefined ? pinned : opening) : undefined));
	const summary = shownId ? all.find((thread) => thread.id === shownId) : undefined;
	// A conversation that is already archived when it opens (a reload, a link) shows with its row, under Earlier
	// conversations. One archived while open stays where the list was.
	const [seen, setSeen] = useState<string | null>(null);
	if (summary && seen !== summary.id) {
		setSeen(summary.id);
		if (!isLive(summary)) setEarlier(true);
	}

	// A conversation that opens elsewhere goes there; one deleted or never there opens the page again.
	// The list may be older than the address (a search result, ⌘K, another tab's new chat): read it again once before
	// calling a conversation gone.
	const found = requested !== null && all.some((thread) => thread.id === requested);
	const [checked, setChecked] = useState<string | null>(null);
	const [reread, setReread] = useState<string | null>(null);
	const loaded = threads.isSuccess && !threads.isFetching;
	if (requested !== null && loaded && !found && checked !== requested) setChecked(requested);
	const missing = requested !== null && loaded && !found && reread === requested;
	const { refetch } = threads;
	useEffect(() => {
		if (checked === null) return;
		let current = true;
		void refetch().then(() => {
			if (current) setReread(checked);
		});
		return () => {
			current = false;
		};
	}, [checked, refetch]);
	const elsewhere = summary !== undefined && !opensHere(summary);
	useEffect(() => {
		if (elsewhere && summary)
			void navigate({ to: "/agent/$threadId", params: { threadId: summary.id }, replace: true });
		else if (missing) toLanding();
	});

	// The page reopens on the conversation you were last in.
	const openedHere = summary && opensHere(summary) ? summary.id : null;
	useEffect(() => {
		if (openedHere) writeLastConversation(userId, openedHere);
	}, [openedHere, userId]);

	const open = (thread: Conversation) =>
		opensHere(thread) ? (
			<Link to="/dashboard/dorel/{-$conversationId}" params={{ conversationId: thread.id }} />
		) : (
			<Link to="/agent/$threadId" params={{ threadId: thread.id }} />
		);
	const onNew = () =>
		void navigate({ to: "/dashboard/dorel/{-$conversationId}", params: { conversationId: NEW_CHAT } });
	const onCreated = (id: string) =>
		void navigate({
			to: "/dashboard/dorel/{-$conversationId}",
			params: { conversationId: id },
			search: offerIds.length > 0 ? { offers: offerIds } : {},
			replace: true,
		});

	const setUpAi = (
		<SetUpAi
			className="mt-3 lg:mx-3"
			needs={<Trans>{ASSISTANT_NAME} needs AI.</Trans>}
			works={<Trans>Today, Knowledge, offers and schedules work without it.</Trans>}
		/>
	);
	const list = (
		<ConversationList
			loading={threads.isPending}
			failed={threads.isError}
			threads={threads.data ?? []}
			// On a phone the list marks the conversation you were last in.
			currentId={shownId ?? (wide ? null : opening)}
			earlier={earlier}
			onEarlierChange={setEarlier}
			onNew={onNew}
			rowLink={open}
			actions={actions}
			notice={setUpAi}
		/>
	);
	const conversation = (back?: ReactNode) => (
		<DorelConversation
			threadId={shownId ?? null}
			summary={summary}
			threads={{
				isPending: threads.isPending,
				isError: threads.isError,
				error: threads.error,
				hasData: threads.data !== undefined,
				empty: threads.data?.length === 0,
				refetch: () => void threads.refetch(),
			}}
			offerIds={offerIds}
			actions={actions}
			onCreated={onCreated}
			variant="page"
			{...(back ? { back } : {})}
		/>
	);

	// A phone, or a window under 1024px, with a conversation open: it fills the screen, with Back to the list.
	if (!wide && shownId !== undefined)
		return (
			<FullHeight>
				<WaitingLine />
				{conversation(
					<div className="flex min-h-12 shrink-0 items-center justify-between gap-2 ps-1.5 pe-4">
						<Button
							variant="ghost"
							size="sm"
							nativeButton={false}
							render={<Link to="/dashboard/dorel/{-$conversationId}" params={{ conversationId: undefined }} />}
							aria-label={t`Back to ${ASSISTANT_NAME}'s conversations`}
						>
							<Icon name="caret-left" />
							{ASSISTANT_NAME}
						</Button>
						<PhoneHeaderActions />
					</div>,
				)}
			</FullHeight>
		);

	return (
		<Page className="min-h-0">
			<PageBody className="flex min-h-0 max-w-none flex-1 flex-col pb-0 max-lg:pb-6">
				<DorelHeader conversation={shownId ?? NEW_CHAT} offers={offerIds} />
				{wide ? (
					<SplitFrame
						wide
						storageKey={`split:${userId}:dorel`}
						listLabel={t`Conversations`}
						detailLabel={t`Conversation with ${ASSISTANT_NAME}`}
						list={list}
						detail={
							<div className="flex h-full min-h-0 flex-col">
								<WaitingLine />
								<div className="min-h-0 flex-1">{conversation()}</div>
							</div>
						}
						detailOpen
						detailKey={shownId ?? NEW_CHAT}
						scrollIds={{ list: "dorel-list", detail: "dorel-conversation" }}
						className="mt-4"
					/>
				) : (
					<div className="mt-3">
						<WaitingLine />
						{list}
					</div>
				)}
			</PageBody>
		</Page>
	);
}

/** The title, what Dorel does and doesn't do, and the one memory every conversation shares. */
type HeaderProps = { conversation: string; offers: string[] };
function DorelHeader(page: HeaderProps) {
	return (
		<header className="grid gap-1">
			<div className="flex min-h-11 items-center justify-between gap-4">
				<h1 className="flex min-w-0 items-center gap-2.5 t-root-title">
					<Icon name="sparkle" size={24} className="text-accent-text" />
					{ASSISTANT_NAME}
				</h1>
				<OpenWindow page={page} />
				<PhoneHeaderActions />
			</div>
			<p className="max-w-[880px] text-sm text-ink-2">
				<Trans>Builds on its own, then reports here. It never sends a message or submits an application.</Trans>{" "}
				<Link to="/dashboard/career/schedules" className="font-medium text-accent-text hover:underline">
					<Trans>Schedules</Trans>
				</Link>
			</p>
			<p className="flex items-start gap-1.5 text-[13px]/[18px] text-ink-3">
				<Icon name="books" size={16} className="mt-px shrink-0" />
				<span>
					<Trans>
						One memory in every conversation: your{" "}
						<Link to="/dashboard/career/knowledge/facts" className="text-accent-text hover:underline">
							Knowledge
						</Link>
						, your{" "}
						<Link to="/dashboard/career/knowledge/preferences" className="text-accent-text hover:underline">
							Preferences
						</Link>{" "}
						and the history of {ASSISTANT_NAME}’s runs.
					</Trans>
				</span>
			</p>
		</header>
	);
}

type FullHeightProps = { children: ReactNode };

/**
 * Fills the window below what the shell puts above the page (a guest's banner) and above the phone's tab bar, so the
 * conversation scrolls inside and its reply box stays on screen.
 */
function FullHeight({ children }: FullHeightProps) {
	const ref = useRef<HTMLDivElement>(null);
	const [top, setTop] = useState(0);
	useLayoutEffect(() => {
		// From the top of the document, so a scroll left over from the list doesn't count.
		const element = ref.current;
		if (element) setTop(Math.max(0, element.getBoundingClientRect().top + window.scrollY));
	}, []);
	return (
		<div
			ref={ref}
			className="flex min-h-0 flex-col"
			style={{ height: `max(360px, calc(100dvh - var(--app-tabbar, 0px) - ${top}px))` }}
		>
			{children}
		</div>
	);
}
