import type { ConversationActions } from "./actions";
import type { OpenConversation } from "./conversation-pages";
import type { Conversation } from "./conversations";
import type { MessageContext } from "@/features/assistant/chat";
import type { UIMessage } from "ai";
import type { ReactNode } from "react";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@reactive-resume/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { buildConversationTitle } from "@reactive-resume/utils/string";
import { cn } from "@reactive-resume/utils/style";
import { isLive, NEW_CHAT, yesterdayKey } from "./conversations";
import { DorelWelcome } from "./starters";
import { useWindowDraft } from "./window-draft";
import { useWindowReview } from "./window-review";
import { mirror } from "./window-state";
import { SetUpAi as SetUpAiFor } from "@/features/ai/set-up-ai";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { transcriptOf } from "@/features/assistant/chat";
import { ModelMenu } from "@/features/assistant/chat-chrome";
import { ConnectionNotice } from "@/features/assistant/connection-notice";
import { SetUpAi } from "@/features/assistant/provider-setup";
import {
	CoachThread,
	connectionName,
	copyToClipboard,
	titleFor,
	useCoachKnowledge,
	WebResearchChip,
	useWebSearch,
} from "@/features/career/coach-thread";
import { CareerLoadError } from "@/features/career/load-state";
import { PracticeHandoff } from "@/features/career/prepare-now";
import { ContextChip, PrivacyLine, useCareerTime, useNow } from "@/features/career/shared";
import { WebAccessAttention } from "@/features/settings/ai/web-access";
import { AiProviderLoadState } from "@/features/settings/integrations/ai-provider-load-state";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

// ---- Context chips: per conversation, in this browser; new conversations start from the defaults. ----

type Chips = { application: boolean; memory: boolean; web: boolean; offers: boolean };
const DEFAULT_CHIPS: Chips = { application: true, memory: true, web: false, offers: true };
const chipsKey = (id: string) => `career-context:${id}`;

function readChips(id: string | null): Chips {
	if (!id) return DEFAULT_CHIPS;
	try {
		const raw = localStorage.getItem(chipsKey(id));
		return raw ? { ...DEFAULT_CHIPS, ...(JSON.parse(raw) as Partial<Chips>) } : DEFAULT_CHIPS;
	} catch {
		return DEFAULT_CHIPS;
	}
}

function writeChips(id: string, chips: Chips) {
	try {
		localStorage.setItem(chipsKey(id), JSON.stringify(chips));
	} catch {
		// A convenience: without storage the chips reset when the conversation reopens.
	}
}

function readOfferIds(id: string | null): string[] {
	if (!id) return [];
	try {
		const value: unknown = JSON.parse(localStorage.getItem(`career-offers:${id}`) ?? "[]");
		return Array.isArray(value)
			? value.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 2)
			: [];
	} catch {
		return [];
	}
}

function writeOfferIds(id: string, offers: string[]) {
	try {
		localStorage.setItem(`career-offers:${id}`, JSON.stringify(offers));
	} catch {
		/* Storage may be unavailable. The URL still carries this session's selection. */
	}
}

/** "today at 11:26 AM", "yesterday at 9:30 PM", "on December 15 at 9:00 AM", in the account's time zone. */
function useStartedAt() {
	const { format, time } = useCareerTime();
	const now = useNow();
	const dayKey = (value: Date) => format(value, { year: "numeric", month: "2-digit", day: "2-digit" });
	return (value: Date) => {
		const at = time(value);
		if (dayKey(value) === dayKey(now)) return t`today at ${at}`;
		if (dayKey(value) === yesterdayKey(now, dayKey)) return t`yesterday at ${at}`;
		const sameYear = format(value, { year: "numeric" }) === format(now, { year: "numeric" });
		const day = format(value, { month: "long", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
		return t`on ${day} at ${at}`;
	};
}

type DorelConversationProps = {
	/** The conversation to show; null is a new chat. */
	threadId: string | null;
	/** Its row in the list, once loaded. */
	summary: Conversation | undefined;
	threads: {
		isPending: boolean;
		isError: boolean;
		error: unknown;
		hasData: boolean;
		empty?: boolean;
		refetch: () => void;
	};
	/** While its row is looked up by its ID, or when that failed. */
	lookup?: Pick<OpenConversation, "loading" | "failed" | "retry"> | undefined;
	/** Saved offers to plan for (Offers → Plan what to ask). */
	offerIds: string[];
	actions: ConversationActions;
	/** The first message created this conversation: the page names it in the URL. */
	onCreated: (id: string) => void;
	/** On a phone: back to the list. */
	back?: ReactNode;
	/** `sheet` is the compact look of Dorel's panel and narrow window, the same as This application's. */
	variant: "page" | "sheet";
	/** Dorel's panel: Back to the list, at the start of the head. */
	headStart?: ReactNode;
	/** Dorel's panel: its head holds the connection menu, so the conversation's head doesn't. */
	modelSlot?: HTMLElement | null;
};

/**
 * The right side of Dorel's page: the open conversation's head, its messages and its own reply box. Chats and
 * application conversations answer with Coach's context chips; an archived one is read-only until it is unarchived.
 */
export function DorelConversation(props: DorelConversationProps) {
	const shownId = props.threadId;
	// The conversation shown: the page's, or the one just created here while the URL catches up. Arriving at the thread
	// that was just created keeps the chat mounted, so its first answer keeps streaming.
	const [session, setSession] = useState({ key: 0, created: null as string | null, shown: shownId });
	if (session.shown !== shownId) {
		const same = shownId !== null && shownId === session.created;
		setSession({ key: same ? session.key : session.key + 1, created: same ? session.created : null, shown: shownId });
	}
	const threadId = shownId ?? session.created;
	// Reset sharing, connection, attachment targets and review approvals together on a switch.
	return (
		<ConversationSession
			key={JSON.stringify([getAccountGeneration(), session.key])}
			{...props}
			// The chat just started here streams on, whatever a list read from before it says.
			{...(threadId !== null && threadId === session.created ? { lookup: undefined } : {})}
			threadId={threadId}
			onCreated={(id) => {
				setSession((current) => ({ ...current, created: id }));
				props.onCreated(id);
			}}
		/>
	);
}

function ConversationSession({
	threadId,
	summary,
	threads,
	lookup,
	offerIds: routeOfferIds,
	actions,
	onCreated,
	back,
	variant,
	headStart,
	modelSlot,
}: DorelConversationProps) {
	const compact = variant === "sheet";
	const chipTone = compact ? "on" : "ctx";
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const providers = useHasUsableAiProvider();
	const startedAt = useStartedAt();
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [renaming, setRenaming] = useState(false);
	const created = useRef<Conversation | null>(null);

	const [input, save] = useWindowDraft<{ owner: string | null; providerId: string; chips: Chips }>(
		`conversation:${threadId ?? NEW_CHAT}`,
	);
	const [providerId, setProviderId] = useState<string | null>(input?.providerId ?? null);
	const applicationId = summary?.scope === "application" ? summary.applicationId : null;
	const knowledge = useCoachKnowledge(applicationId);
	const applications = useQuery({ ...applicationsListQueryOptions(), enabled: applicationId !== null });
	const company = applications.data?.find((item) => item.id === applicationId)?.company;
	const offerIds = routeOfferIds.length > 0 ? routeOfferIds : readOfferIds(threadId);
	useEffect(() => {
		if (threadId && routeOfferIds.length > 0) writeOfferIds(threadId, routeOfferIds);
	}, [threadId, routeOfferIds]);

	const [chips, setSharing] = useState(() => input?.chips ?? readChips(threadId));
	const setChips = (next: Chips) => {
		setSharing(next);
		if (threadId) writeChips(threadId, next);
	};

	const listKey = orpc.agent.threads.list.queryKey();
	const usable = providers.usableProviders;
	const archived = summary !== undefined && !isLive(summary);

	// A conversation runs on its own connection. One switched off or removed is never swapped silently: the user picks
	// another before the next message goes anywhere. A new conversation starts on the default (listed first).
	const saved = summary ? usable.find((item) => item.id === summary.aiProviderId) : undefined;
	const stranded = summary !== undefined && saved === undefined && !providers.isLoading && !archived;
	const provider = summary ? saved : providerId ? usable.find((item) => item.id === providerId) : usable[0];
	const review = useWindowReview(input, threadId, provider?.id);
	useLayoutEffect(() => {
		if (!review && provider && (!threadId || summary)) save({ owner: threadId, providerId: provider.id, chips });
	}, [threadId, provider, summary, chips, save, review]);
	const label = provider?.label ?? summary?.providerLabel ?? t`Your AI`;
	const connection = connectionName(label);
	const web = useWebSearch(provider);

	// About one application, the application itself always goes (as in its workspace); the chip is the whole search's.
	const context: MessageContext = {
		document: true,
		posting: true,
		application: applicationId ? true : chips.application,
		memory: chips.memory,
		web: chips.web && web.canSearch,
		...(offerIds.length > 0 && chips.offers ? { offerIds } : {}),
	};

	const createThread = async () => {
		const thread = await client.agent.threads.start({
			scope: "career",
			...(provider ? { aiProviderId: provider.id } : {}),
		});
		created.current = thread;
		return thread.id;
	};

	const onThreadCreated = (id: string, text: string) => {
		queryClient.setQueryData(listKey, (old) => {
			const thread = old?.find((item) => item.id === id) ?? (created.current?.id === id ? created.current : undefined);
			if (!old || !thread) return old;
			return [
				{ ...thread, title: buildConversationTitle(text, thread.title, 47), lastMessageAt: new Date() },
				...old.filter((item) => item.id !== id),
			];
		});
		// No longer a draft: the URL names it from here on.
		created.current = null;
		writeChips(id, chips);
		writeOfferIds(id, offerIds);
		onCreated(id);
	};

	const chooseProvider = async (id: string) => {
		setProviderId(id);
		// A draft created for an attachment exists before the URL names it.
		const target = threadId ?? created.current?.id;
		if (!target) return;
		const chosen = usable.find((item) => item.id === id);
		// Every list that has it, the older pages and a lookup included.
		queryClient.setQueriesData<Conversation[]>({ queryKey: orpc.agent.threads.list.key() }, (old) =>
			old?.map((thread) =>
				thread.id === target ? { ...thread, aiProviderId: id, providerLabel: chosen?.label ?? null } : thread,
			),
		);
		try {
			await client.agent.threads.update({ id: target, aiProviderId: id });
		} catch (error) {
			toastError(error, t`Couldn't switch connections. Try again.`);
		}
		void queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
	};

	const blocked = !!review || !provider || archived || (chips.memory && (knowledge.isPending || knowledge.isError));

	// Only states that block or delay sending get a line; what each message shares shows in the chips.
	const privacy = () => {
		const note = stranded
			? t`Nothing is sent until you choose a connection for this conversation.`
			: chips.memory && knowledge.isError
				? t`Knowledge couldn't load. Try again or switch Knowledge off before sending.`
				: chips.memory && knowledge.isPending
					? t`Loading Knowledge before you send…`
					: null;
		return note && <PrivacyLine>{note}</PrivacyLine>;
	};

	const contextChips = (
		<>
			{chips.memory && knowledge.isError && <CareerLoadError onRetry={knowledge.retry} />}
			{!applicationId && (
				<ContextChip
					tone={chipTone}
					icon="briefcase"
					pressed={chips.application}
					onPressedChange={(application) => setChips({ ...chips, application })}
					label={t`Applications`}
					tooltip={t`Summaries of your applications, and the saved postings ${ASSISTANT_NAME} reads to compare them`}
				/>
			)}
			<ContextChip
				tone={chipTone}
				icon="books"
				pressed={chips.memory}
				onPressedChange={(memory) => setChips({ ...chips, memory })}
				label={
					compact ? t`Knowledge` : plural(knowledge.kept, { one: "Knowledge · # fact", other: "Knowledge · # facts" })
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
			{offerIds.length > 0 && (
				<ContextChip
					tone={chipTone}
					pressed={chips.offers}
					onPressedChange={(offers) => setChips({ ...chips, offers })}
					label={plural(offerIds.length, { one: "# saved offer", other: "# saved offers" })}
					tooltip={t`The offers you chose to compare, with their terms`}
				/>
			)}
		</>
	);

	const kind = summary?.scope === "application" ? t`Application` : t`Chat`;
	const started = summary ? startedAt(summary.createdAt) : "";
	const line = summary
		? summary.procedure
			? t`${kind} · ${ASSISTANT_NAME} started it ${started}`
			: summary.scope === "application"
				? // A report opens one by itself, so who started it isn't known here.
					t`${kind} · started ${started}`
				: t`${kind} · you started it ${started}`
		: t`Ask anything. It gets its title from your first message.`;
	const title = summary ? titleFor(summary) : t`New chat`;

	const showModel = (usable.length > 0 || summary !== undefined) && !archived;
	const modelMenu = (variant: "chip" | "ghost") => (
		<ModelMenu
			variant={variant}
			size="sm"
			open={modelMenuOpen}
			onOpenChange={setModelMenuOpen}
			onConnect={() => void navigate({ to: "/dashboard/settings/ai" })}
			providers={providers.providers}
			current={provider}
			label={label}
			onChoose={(id) => void chooseProvider(id)}
		/>
	);

	/** The head: its title (renamed in place), one quiet line, the connection and the same menu as its row. */
	const head = (messages: readonly UIMessage[]) => (
		<header
			className={cn(
				"flex min-h-[52px] shrink-0 items-center gap-1.5 border-b border-line py-1.5 pe-2.5",
				!compact && "-mx-4 lg:-mx-7",
				headStart ? "ps-1.5" : "ps-4 lg:ps-7",
			)}
		>
			{headStart}
			<div className="grid min-w-0 flex-1">
				{renaming && summary ? (
					<input
						// oxlint-disable-next-line jsx-a11y/no-autofocus -- Rename was just chosen; typing goes straight into the name
						autoFocus
						defaultValue={title}
						aria-label={t`Conversation name`}
						maxLength={200}
						onFocus={(event) => event.currentTarget.select()}
						onKeyDown={(event) => {
							if (event.key === "Enter") event.currentTarget.blur();
							if (event.key === "Escape") {
								// Esc cancels the rename only; it doesn't also close the panel around it.
								event.preventDefault();
								event.currentTarget.value = title;
								event.currentTarget.blur();
							}
						}}
						onBlur={(event) => {
							setRenaming(false);
							void actions.rename(summary, event.currentTarget.value);
						}}
						className="h-8 rounded-sm border border-accent bg-raised px-2 text-base font-semibold outline-none md:text-[15px]"
					/>
				) : (
					<h2 title={title} className="truncate text-[15px]/[22px] font-semibold">
						{title}
					</h2>
				)}
				<p className={cn("text-xs text-ink-3", (summary || modelSlot !== undefined) && "truncate")}>{line}</p>
			</div>
			{showModel && modelSlot === undefined && (
				// The trigger caps itself at half its container, which here is only as wide as the trigger. On a phone it
				// stays (Change connection opens it) as its icon alone, named for screen readers, so the title keeps its room.
				<div className="flex min-w-0 shrink-0 sm:shrink max-sm:[&_span[title]]:hidden [&>button]:max-w-[280px]">
					{modelMenu("ghost")}
				</div>
			)}
			{summary && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={<IconButton icon="dots-three" label={t`More for ${title}`} className="text-ink-2" />}
					/>
					<DropdownMenuContent align="end" finalFocus={false}>
						<PracticeHandoff applicationId={applicationId} />
						<DropdownMenuItem
							disabled={messages.length === 0}
							onClick={() =>
								void copyToClipboard(
									transcriptOf(messages, { user: t`You`, assistant: ASSISTANT_NAME, sources: t`Sources` }),
									t`Conversation copied`,
								)
							}
						>
							<Icon name="copy" />
							<Trans>Copy conversation</Trans>
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						{!archived && (
							<DropdownMenuItem onClick={() => setRenaming(true)}>
								<Icon name="pencil-simple" />
								<Trans>Rename</Trans>
							</DropdownMenuItem>
						)}
						{archived ? (
							<DropdownMenuItem onClick={() => void actions.unarchive(summary)}>
								<Icon name="arrow-u-up-left" />
								<Trans>Unarchive</Trans>
							</DropdownMenuItem>
						) : (
							<DropdownMenuItem onClick={() => void actions.archive(summary)}>
								<Icon name="archive" />
								<Trans>Archive</Trans>
							</DropdownMenuItem>
						)}
						<DropdownMenuItem variant="destructive" onClick={() => actions.remove(summary)}>
							<Icon name="trash" />
							<Trans>Delete</Trans>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</header>
	);

	const notSetUp = threads.error instanceof ORPCError && threads.error.code === "PRECONDITION_FAILED";
	const noProvider = !providers.isUnavailable && !providers.hasUsableProvider && !threadId;
	// The sheet look brings its own gutters, as in This application; an error on its own still needs them.
	const frame = (children: ReactNode, gutters = !compact) => (
		<div className="flex h-full min-h-0 flex-col">
			{back}
			<div className={cn("flex min-h-0 flex-1 flex-col", gutters && "px-4 lg:px-7")}>{children}</div>
		</div>
	);

	if (notSetUp)
		return frame(
			<>
				{head([])}
				<WebAccessAttention />
				<p className="m-6 rounded-xl bg-sunken p-4 text-sm text-ink-2">
					<Trans>
						{ASSISTANT_NAME} isn't set up on this server. Whoever runs it needs to set ENCRYPTION_SECRET. Knowledge,
						Offers and your applications work without it.
					</Trans>
				</p>
			</>,
		);
	if (providers.error && !threadId)
		return frame(
			<AiProviderLoadState
				state={{
					...providers,
					retry: () => {
						providers.retry();
						threads.refetch();
						knowledge.retry();
					},
				}}
			/>,
			true,
		);
	if (lookup?.failed)
		return frame(
			<>
				{headStart && <div className="flex min-h-[52px] items-center">{headStart}</div>}
				<div role="alert" className="grid justify-items-start gap-2 py-4 text-sm text-ink-2">
					<p>
						<Trans>Couldn't load conversations. Try again.</Trans>
					</p>
					<Button variant="secondary" size="sm" onClick={lookup.retry}>
						<Trans>Retry</Trans>
					</Button>
				</div>
			</>,
			true,
		);
	if ((providers.isLoading && !threadId) || threads.isPending || lookup?.loading)
		return frame(
			<div className="grid flex-1 place-items-center">
				<Spinner />
			</div>,
		);
	if (threads.isError && !threads.hasData)
		return frame(
			<CareerLoadError
				onRetry={() => {
					threads.refetch();
					providers.retry();
				}}
			/>,
			true,
		);
	if (noProvider)
		return frame(
			<>
				{head([])}
				<div className="min-h-0 flex-1 overflow-y-auto">
					<div className="mx-auto max-w-[560px] px-4 py-6">
						<SetUpAiFor
							needs={<Trans>{ASSISTANT_NAME} needs AI.</Trans>}
							works={<Trans>Today, Knowledge, offers and schedules work without it.</Trans>}
						/>
					</div>
				</div>
			</>,
		);

	return frame(
		<>
			{review}
			{showModel && modelSlot && createPortal(modelMenu("chip"), modelSlot)}
			<WebAccessAttention />
			{/* With another connection to use, the notice above the reply box says it instead. */}
			{!provider && !archived && !(stranded && usable.length > 0) && (
				<div role="status" className="grid justify-items-start gap-2 bg-warn-soft p-3 text-sm text-warn-text">
					<Trans>
						This conversation's AI connection is unavailable. Its history stays here. Fix the saved connection or choose
						a model before sending again.
					</Trans>
					<SetUpAi />
				</div>
			)}
			<CoachThread
				listAt={summary?.lastMessageAt.getTime()}
				unread={summary?.unread}
				draftKey={`career-coach:${threadId ?? "new"}`}
				onAttached={(id, text) => {
					const account = getAccountId();
					if (!account || created.current?.id !== id) return;
					mirror(`career-draft:${account}:coach:career-coach:${id}`, text);
					mirror(`career-draft:${account}:coach:career-coach:new`, "");
					onThreadCreated(id, "");
				}}
				threadId={threadId}
				createThread={createThread}
				onThreadCreated={onThreadCreated}
				applicationId={applicationId}
				{...(company ? { company } : {})}
				context={context}
				connection={connection}
				onChangeConnection={() => setModelMenuOpen(true)}
				header={head}
				empty={(send) => (
					<DorelWelcome
						fresh={!!threads.empty}
						disabled={blocked}
						offers={context.offerIds?.length ?? 0}
						onPick={send}
					/>
				)}
				chips={contextChips}
				notice={
					stranded && usable.length > 0 ? (
						<ConnectionNotice
							label={summary?.providerLabel ?? null}
							fallback={usable[0]}
							onUse={(id) => void chooseProvider(id)}
							onChoose={() => setModelMenuOpen(true)}
						/>
					) : null
				}
				privacy={privacy}
				placeholder={t`Message ${ASSISTANT_NAME}`}
				disabled={blocked}
				variant={variant}
				closed={
					archived && summary ? (
						<div
							role="status"
							className="flex flex-wrap items-center gap-3 rounded-lg bg-sunken py-2.5 ps-3.5 pe-2.5 text-[13px]/[18px] text-ink-2"
						>
							<Icon name="archive" size={18} className="text-ink-3" />
							<p className="min-w-0 flex-1">
								<Trans>Archived. Unarchive it to continue.</Trans>
							</p>
							<Button variant="secondary" size="sm" onClick={() => void actions.unarchive(summary)}>
								<Trans>Unarchive</Trans>
							</Button>
						</div>
					) : undefined
				}
			/>
		</>,
	);
}
