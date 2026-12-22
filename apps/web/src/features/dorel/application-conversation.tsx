import type { Conversation } from "./conversations";
import type { ApplicationSummary } from "@/features/applications/types";
import type { MessageContext } from "@/features/assistant/chat";
import type { WorkspaceTab } from "@reactive-resume/schema/career";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { use, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { RUN_POLL_MS } from "../runs/limits";
import { liveConversationOf } from "./conversations";
import { useWindowDraft } from "./window-draft";
import { WindowFrameContext } from "./window-frame";
import { useWindowReview } from "./window-review";
import { SetUpAi as SetUpAiFor } from "@/features/ai/set-up-ai";
import { ChatWelcome, ModelMenu } from "@/features/assistant/chat-chrome";
import { ConnectionNotice } from "@/features/assistant/connection-notice";
import {
	CoachThread,
	connectionName,
	useCoachKnowledge,
	useWebSearch,
	WebResearchChip,
} from "@/features/career/coach-thread";
import { ContextChip, PrivacyLine, tabLabel } from "@/features/career/shared";
import { coachStarters } from "@/features/career/workspace/coach-starters";
import { WebAccessAttention } from "@/features/settings/ai/web-access";
import { AiProviderLoadState } from "@/features/settings/integrations/ai-provider-load-state";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

type ApplicationConversationProps = {
	followed?: boolean;
	application: Pick<ApplicationSummary, "id" | "company" | "role" | "status">;
	/** The workspace tab the page is on, which answers take into account. */
	tab: WorkspaceTab | undefined;
	/** Where the panel's head holds the connection menu. */
	modelSlot: HTMLElement | null;
};

/**
 * This application: the application's own conversation, started by the first message. Answers read the posting, the
 * notes and what was sent, and know the workspace tab; the unsent draft stays with its application.
 */
export function ApplicationConversation({ application, tab, modelSlot, followed }: ApplicationConversationProps) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const providers = useHasUsableAiProvider();
	const threads = useQuery({
		...orpc.agent.threads.list.queryOptions(),
		refetchInterval: RUN_POLL_MS,
		...(followed && { refetchOnMount: "always" as const }),
	});
	const [switching, setSwitching] = useState(false);
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [input, save] = useWindowDraft<{
		owner: string | null;
		providerId: string | null;
		chips: { memory: boolean; web: boolean };
	}>(`application:${application.id}`);
	const [providerId, setProviderId] = useState<string | null>(input?.providerId ?? null);
	// As on Dorel's page: Knowledge on, Web research off until the user turns it on.
	const [chips, setChips] = useState(input?.chips ?? { memory: true, web: false });

	const summary = liveConversationOf(threads.data ?? [], application.id);
	const threadId = summary?.id ?? null;
	const usable = providers.usableProviders;
	// A conversation runs on its own connection; one switched off or removed is replaced only by the user's choice.
	const saved = summary ? usable.find((item) => item.id === summary.aiProviderId) : undefined;
	const stranded = summary !== undefined && saved === undefined && !providers.isLoading;
	const provider = summary ? saved : providerId ? usable.find((item) => item.id === providerId) : usable[0];
	const review = useWindowReview(input, threadId, provider?.id);
	useLayoutEffect(() => {
		if (!review && provider && threads.isSuccess && (!followed || threads.isFetchedAfterMount))
			save({ owner: threadId, providerId: provider.id, chips });
	}, [chips, provider, threadId, save, review, followed, threads.isFetchedAfterMount, threads.isSuccess]);
	const blocked = !provider || !!review || switching || !threads.isSuccess || threads.isPaused;
	const label = provider?.label ?? summary?.providerLabel ?? t`Your AI`;
	const web = useWebSearch(provider);
	const knowledge = useCoachKnowledge(application.id);
	// The wide separate window is Dorel's page: beside its list, a conversation looks as it does there. The page look has
	// no gutters of its own.
	const compact = !use(WindowFrameContext)?.list;
	const chipTone = compact ? "on" : "ctx";
	const frameClass = compact ? "contents" : "flex min-h-0 flex-1 flex-col px-4 lg:px-7";
	const starters = coachStarters(application.status);
	const { company, role } = application;
	const tabName = tab ? tabLabel(tab) : "";

	const context: MessageContext = {
		document: true,
		posting: true,
		application: true,
		memory: chips.memory,
		web: chips.web && web.canSearch,
		...(tab ? { tab } : {}),
	};

	const chooseProvider = async (id: string) => {
		if (switching) return;
		setProviderId(id);
		if (!summary) return;
		setSwitching(true);
		try {
			await client.agent.threads.update({ id: summary.id, aiProviderId: id });
		} catch (error) {
			toastError(error, t`Couldn't switch connections. Try again.`);
		}
		await queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
		setSwitching(false);
	};

	// Find-or-create: the application's live conversation when it has one, else a new one.
	const started = useRef<Conversation | null>(null);
	const createThread = async () => {
		const thread = await client.agent.threads.start({
			scope: "application",
			applicationId: application.id,
			...(provider ? { aiProviderId: provider.id } : {}),
		});
		started.current = thread;
		return thread.id;
	};
	// Switching composers before the first upload finishes would read the thread with no files.
	const revealThread = (id: string) => {
		const thread = started.current;
		if (!thread || thread.id !== id) return;
		started.current = null;
		queryClient.setQueryData(orpc.agent.threads.list.queryKey(), (old: Conversation[] | undefined) =>
			old ? [thread, ...old.filter((item) => item.id !== thread.id)] : old,
		);
	};

	const about = (
		<p
			className={cn(
				"flex shrink-0 items-start gap-2.5 border-b border-line py-3 text-[13px]/[18px] text-ink-2",
				compact && "mx-4 sm:mx-6",
			)}
		>
			<Icon name="briefcase" size={16} className="mt-px shrink-0 text-ink-3" />
			<span>
				<Trans>
					{company}, {role}. I read the posting, your notes and what you sent.
				</Trans>
			</span>
		</p>
	);
	const menu =
		modelSlot &&
		(usable.length > 0 || summary) &&
		createPortal(
			<ModelMenu
				open={modelMenuOpen}
				onOpenChange={setModelMenuOpen}
				onConnect={() => void navigate({ to: "/dashboard/settings/ai" })}
				providers={usable}
				current={provider}
				label={label}
				onChoose={(id) => void chooseProvider(id)}
			/>,
			modelSlot,
		);

	if (threads.isError && !threads.data)
		return (
			<div role="alert" className="grid justify-items-center gap-2 p-4 text-sm">
				<Trans>This conversation couldn't be opened.</Trans>
				<Button onClick={() => void threads.refetch()}>
					<Trans>Retry</Trans>
				</Button>
			</div>
		);
	if (providers.error && !threadId)
		return (
			<AiProviderLoadState
				state={{
					...providers,
					retry: () => {
						providers.retry();
						void threads.refetch();
					},
				}}
			/>
		);
	if (
		(providers.isLoading && !threadId) ||
		threads.isPending ||
		(followed && !threads.isFetchedAfterMount && threads.isFetching)
	)
		return (
			<div className="grid flex-1 place-items-center">
				<Spinner />
			</div>
		);
	if (!providers.hasUsableProvider && !threadId)
		return (
			<div className={frameClass}>
				{about}
				<WebAccessAttention />
				<div className="min-h-0 flex-1 overflow-y-auto p-4">
					<SetUpAiFor
						needs={<Trans>{ASSISTANT_NAME} needs AI.</Trans>}
						works={<Trans>Today, Knowledge, offers and schedules work without it.</Trans>}
					/>
				</div>
			</div>
		);

	return (
		<div className={frameClass}>
			{menu}
			{threads.isError && (
				<div role="alert" className="flex shrink-0 items-center gap-2 bg-danger-soft p-3 text-sm text-danger-text">
					<Trans>Couldn't refresh this conversation. Retry to check the connection before sending.</Trans>
					<Button size="sm" variant="secondary" disabled={threads.isFetching} onClick={() => void threads.refetch()}>
						<Trans>Retry</Trans>
					</Button>
				</div>
			)}
			{review}
			{about}
			<WebAccessAttention />
			{providers.error && <AiProviderLoadState state={providers} />}
			<CoachThread
				listAt={summary?.lastMessageAt.getTime()}
				unread={summary?.unread}
				// Another application is another conversation, with its own draft.
				key={application.id}
				threadId={threadId}
				createThread={createThread}
				onThreadCreated={revealThread}
				onAttached={revealThread}
				applicationId={application.id}
				company={company}
				context={context}
				connection={connectionName(label)}
				onChangeConnection={() => setModelMenuOpen(true)}
				header={() => null}
				empty={(send) => (
					<ChatWelcome
						description={
							tab ? (
								<Trans>
									Ask anything about this job. {ASSISTANT_NAME} reads the posting, your notes and what you sent, and can
									see you're on the {tabName} tab.
								</Trans>
							) : (
								<Trans>
									Ask anything about this job. {ASSISTANT_NAME} reads the posting, your notes and what you sent.
								</Trans>
							)
						}
						starters={starters.map((starter) => ({
							icon: "chat-text",
							label: starter,
							disabled: blocked,
							onPick: () => send(starter),
						}))}
					/>
				)}
				chips={
					<>
						<ContextChip
							tone={chipTone}
							icon="books"
							pressed={chips.memory}
							onPressedChange={(memory) => setChips({ ...chips, memory })}
							label={
								compact
									? t`Knowledge`
									: plural(knowledge.kept, { one: "Knowledge · # fact", other: "Knowledge · # facts" })
							}
							tooltip={
								chips.memory
									? t`Facts, stories and preferences that are switched on in Knowledge`
									: t`Knowledge is off for this message: ${ASSISTANT_NAME} doesn't read it or remember anything you say`
							}
						/>
						<WebResearchChip
							tone={chipTone}
							status={web.status}
							fallbackLabel={web.fallbackLabel}
							pressed={chips.web}
							onPressedChange={(on) => setChips({ ...chips, web: on })}
						/>
					</>
				}
				notice={
					stranded && (
						<ConnectionNotice
							label={summary?.providerLabel ?? null}
							fallback={usable[0]}
							onUse={(id) => void chooseProvider(id)}
							onChoose={() => setModelMenuOpen(true)}
						/>
					)
				}
				privacy={() =>
					stranded && (
						<PrivacyLine>{t`Nothing is sent until you choose a connection for this conversation.`}</PrivacyLine>
					)
				}
				placeholder={t`Ask about this application…`}
				draftKey={`application:${application.id}`}
				disabled={blocked}
				suggestions={blocked ? [] : starters}
				variant={compact ? "sheet" : "page"}
			/>
		</div>
	);
}
