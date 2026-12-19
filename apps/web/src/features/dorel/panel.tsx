import type { DorelContext } from "./context";
import type { Conversation } from "./conversations";
import type { DorelTab } from "./store";
import type { KeyboardEvent } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { Tabs, TabsList, TabsTrigger } from "@reactive-resume/ui/components/tabs";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { useConversationActions } from "./actions";
import { ApplicationConversation } from "./application-conversation";
import { ConversationList } from "./conversation-list";
import { NEW_CHAT, openingConversation, opensHere, readLastConversation, writeLastConversation } from "./conversations";
import { DorelConversation } from "./dorel-conversation";
import { closeDorelPanel, useDorelPanel } from "./store";
import { SetUpAi } from "@/features/ai/set-up-ai";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { orpc } from "@/libs/orpc/client";

/** In the store: the Conversations tab shows the list. */
export const LIST = "list";

type DorelPanelProps = { context: DorelContext };

/**
 * Dorel beside any dashboard page: the name, the open conversation's connection and Close, then This application (only
 * on a page about one) and Conversations. Esc with focus inside closes it, as the button and ⌘J do.
 */
export function DorelPanel({ context }: DorelPanelProps) {
	const storedTab = useDorelPanel((state) => state.tab);
	const [modelSlot, setModelSlot] = useState<HTMLElement | null>(null);
	const ref = useRef<HTMLElement>(null);
	const applications = useQuery({ ...applicationsListQueryOptions(), enabled: context.applicationId !== null });
	const application = applications.data?.find((item) => item.id === context.applicationId);
	const tab: DorelTab = context.applicationId ? storedTab : "conversations";

	// Opening moves focus into the panel, so the keyboard and screen readers follow; a reload leaves focus be.
	useLayoutEffect(() => {
		if (!useDorelPanel.getState().focus) return;
		useDorelPanel.setState({ focus: false });
		ref.current?.focus({ preventScroll: true });
	}, []);

	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		// A menu, a rename or a dialog in the panel takes Esc first; one opened from it is outside it.
		if (event.key !== "Escape" || event.defaultPrevented) return;
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
		event.preventDefault();
		closeDorelPanel();
	};

	return (
		<section
			ref={ref}
			tabIndex={-1}
			aria-label={ASSISTANT_NAME}
			onKeyDown={onKeyDown}
			className="flex h-full min-h-0 flex-col outline-none"
		>
			<header className="flex shrink-0 items-center gap-2 ps-4 pe-2.5 pt-3 sm:ps-6">
				<Icon name="sparkle" size={24} className="shrink-0 text-accent-text" />
				<h2 className="font-display text-[28px]/[34px]">{ASSISTANT_NAME}</h2>
				<div ref={setModelSlot} className="flex min-w-0 flex-1" />
				<IconButton icon="x" label={t`Close`} iconSize={20} className="text-ink-2" onClick={() => closeDorelPanel()} />
			</header>
			<Tabs value={tab} onValueChange={(value: DorelTab) => useDorelPanel.setState({ tab: value })}>
				<TabsList variant="line" className="w-full justify-start px-4 sm:px-6">
					{context.applicationId && (
						<TabsTrigger value="application">
							<Trans>This application</Trans>
						</TabsTrigger>
					)}
					<TabsTrigger value="conversations">
						<Trans>Conversations</Trans>
					</TabsTrigger>
				</TabsList>
			</Tabs>
			<div className="flex min-h-0 flex-1 flex-col">
				{tab === "application" ? (
					application ? (
						<ApplicationConversation application={application} tab={context.tab} modelSlot={modelSlot} />
					) : (
						<div className="grid flex-1 place-items-center">
							<Spinner />
						</div>
					)
				) : (
					<PanelConversations modelSlot={modelSlot} />
				)}
			</div>
		</section>
	);
}

type PanelConversationsProps = { modelSlot: HTMLElement | null };

/**
 * Conversations: the list from Dorel's page. It opens on the conversation you were last in, with Back to the list,
 * where that row is marked. A resume or letter conversation opens in its editor.
 */
function PanelConversations({ modelSlot }: PanelConversationsProps) {
	const navigate = useNavigate();
	const { session } = useRouteContext({ from: "/dashboard" });
	const userId = session.user.id;
	const conversation = useDorelPanel((state) => state.conversation);
	const setConversation = (next: string | null) => useDorelPanel.setState({ conversation: next });
	const threads = useQuery(orpc.agent.threads.list.queryOptions());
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
	const summary = shownId ? all.find((thread) => thread.id === shownId) : undefined;

	// Opened here (Dorel's page opens on it next time too); one gone since shows the list.
	const openedHere = summary && opensHere(summary) ? summary.id : null;
	useEffect(() => {
		if (openedHere) writeLastConversation(userId, openedHere);
	}, [openedHere, userId]);
	const gone = threads.isSuccess && !threads.isFetching && typeof shownId === "string" && !summary;
	useEffect(() => {
		if (gone) setConversation(LIST);
	}, [gone]);

	const open = (thread: Conversation) => {
		if (opensHere(thread)) setConversation(thread.id);
		else void navigate({ to: "/agent/$threadId", params: { threadId: thread.id } });
	};

	if (threads.isPending && conversation !== NEW_CHAT)
		return (
			<div className="grid flex-1 place-items-center">
				<Spinner />
			</div>
		);

	if (shownId === undefined)
		return (
			<div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 sm:px-6 lg:px-3 lg:pt-0">
				<ConversationList
					compact
					threads={threads.data ?? []}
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
					refetch: () => void threads.refetch(),
				}}
				offerIds={[]}
				actions={actions}
				onCreated={setConversation}
				modelSlot={modelSlot}
				headStart={
					<IconButton
						icon="caret-left"
						label={t`Back to Conversations`}
						className="text-ink-2"
						onClick={() => setConversation(LIST)}
					/>
				}
			/>
		</div>
	);
}
