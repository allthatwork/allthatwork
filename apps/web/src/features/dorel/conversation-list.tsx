import type { ConversationActions } from "./actions";
import type { ConversationPages } from "./conversation-pages";
import type { Conversation } from "./conversations";
import type { IconName } from "@reactive-resume/ui/components/icon";
import type { ReactElement, ReactNode } from "react";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { cloneElement, useRef, useState } from "react";
import { useDebounceValue } from "usehooks-ts";
import { Button } from "@reactive-resume/ui/components/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "@reactive-resume/ui/components/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { Icon } from "@reactive-resume/ui/components/icon";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@reactive-resume/ui/components/input-group";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { RUN_POLL_MS } from "../runs/limits";
import { needsYou, RunStatus } from "./attention";
import { groupByDay, isLive, yesterdayKey } from "./conversations";
import { List, ListRow, rowLinkClassName } from "@/components/calm/list-row";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { titleFor } from "@/features/career/coach-thread";
import { useCareerTime, useNow } from "@/features/career/shared";
import { orpc } from "@/libs/orpc/client";

/** Typing settles this long before the server is asked. */
const SEARCH_PAUSE = 300;

type ConversationListProps = {
	/** The loaded conversations, archived ones included, as `threads.list` returns them. */
	threads: readonly Conversation[];
	/** The way to the ones past them; null when there are no more. */
	older?: ConversationPages["older"];
	loading?: boolean;
	failed?: boolean;
	/** The conversation shown beside the list (or, on a phone, the one you were last in): its row is marked. */
	currentId: string | null;
	/** Earlier conversations: the archived ones, with a way back to the list. */
	earlier: boolean;
	onEarlierChange: (earlier: boolean) => void;
	onNew: () => void;
	/** The link a row opens: Dorel's page for a chat or an application, the editor for a resume or a letter. */
	rowLink: (thread: Conversation) => ReactElement;
	actions: ConversationActions;
	/** Above the rows: the Set up AI line when there is no usable connection. */
	notice?: ReactNode;
	/** Dorel's panel: New chat is a quiet button, as the page's one accent action isn't the panel's. */
	compact?: boolean;
};

/**
 * Every conversation with Dorel, newest first under day headings, with search, New chat and Earlier conversations.
 * Rows rename in place and archive with Undo, from their ⋯ menu or a right-click.
 */
export function ConversationList({
	threads,
	older,
	currentId,
	earlier,
	onEarlierChange,
	onNew,
	rowLink,
	actions,
	notice,
	compact = false,
	loading,
	failed,
}: ConversationListProps) {
	const [search, setSearch] = useState("");
	const [query] = useDebounceValue(search.trim(), SEARCH_PAUSE);
	const searching = query !== "";
	const found = useQuery({
		...orpc.agent.threads.list.queryOptions({ input: { query } }),
		enabled: searching,
		refetchInterval: RUN_POLL_MS,
		placeholderData: (previous) => previous,
	});
	const source = searching ? (found.data ?? []) : threads;
	const [filter, setFilter] = useState<"all" | "needs" | "chats" | "builds">("all");
	const available = source.filter((thread) => isLive(thread) !== earlier && !actions.hidden.has(thread.id));
	const shown = available.filter(
		(thread) =>
			earlier ||
			filter === "all" ||
			(filter === "chats"
				? thread.scope === "career"
				: filter === "builds"
					? thread.scope === "application" && !!thread.run
					: needsYou(thread.run)),
	);
	const days = useDayHeadings(shown);
	const more = searching || (!earlier && filter !== "all") ? null : older;
	const [renaming, setRenaming] = useState<string | null>(null);

	const empty = (searching ? found.isError : failed) ? (
		<Trans>Couldn't load conversations. Try again.</Trans>
	) : !searching && loading ? (
		<Spinner className="mx-auto my-6" />
	) : !earlier && available.length ? (
		<Trans>No conversations match this filter.</Trans>
	) : searching ? (
		found.isPending ? (
			<Spinner className="mx-auto my-6" />
		) : (
			<Trans>No conversations match “{query}”.</Trans>
		)
	) : earlier ? (
		<Trans>No earlier conversations.</Trans>
	) : (
		<Trans>No conversations yet. What {ASSISTANT_NAME} builds, and what you ask, appear here.</Trans>
	);

	return (
		<nav aria-label={earlier ? t`Earlier conversations` : t`Conversations`} className="grid content-start">
			<div className="flex gap-2 lg:px-3 lg:pt-3">
				<InputGroup className="h-9 min-w-0 flex-1 border-line bg-surface shadow-none">
					<InputGroupAddon>
						<Icon name="magnifying-glass" />
					</InputGroupAddon>
					<InputGroupInput
						type="search"
						aria-label={t`Search conversations`}
						placeholder={t`Search conversations`}
						value={search}
						maxLength={500}
						onChange={(event) => setSearch(event.target.value)}
					/>
				</InputGroup>
				<Button variant={compact ? "secondary" : "primary"} onClick={onNew}>
					<Icon name="plus" />
					<Trans>New chat</Trans>
				</Button>
			</div>
			{!earlier && threads.some(isLive) && (
				<div role="group" aria-label={t`Show`} className="flex flex-wrap gap-1.5 pt-3 lg:px-3">
					{(
						[
							["all", t`All`],
							["needs", t`Needs you`],
							["chats", t`Chats`],
							["builds", t`Builds`],
						] as const
					).map(([key, label]) => (
						<button
							key={key}
							type="button"
							aria-pressed={filter === key}
							onClick={() => setFilter(key)}
							className="h-9 rounded-md border border-line-2 bg-surface px-[9px] text-[13px] font-medium text-ink-2 hover:bg-hover aria-pressed:border-transparent aria-pressed:bg-accent-soft aria-pressed:text-accent-text lg:h-7"
						>
							{label}{" "}
							{key === "needs" && (
								<span className="ms-1 text-warn-text">{available.filter((thread) => needsYou(thread.run)).length}</span>
							)}
						</button>
					))}
				</div>
			)}
			{notice}
			{earlier && (
				<div className="flex items-center gap-1 pt-3 lg:px-2">
					<Button variant="ghost" size="sm" onClick={() => onEarlierChange(false)}>
						<Icon name="caret-left" />
						<Trans>Conversations</Trans>
					</Button>
					<h2 className="text-[13px]/[18px] font-semibold text-ink-2">
						<Trans>Earlier conversations</Trans>
					</h2>
				</div>
			)}
			{shown.length === 0
				? // With more to load, an empty list isn't known to be empty.
					!more && (
						<p role="status" className="py-4 text-[13px]/[18px] text-ink-3 lg:px-[18px]">
							{empty}
						</p>
					)
				: days.map(({ day, label, threads: rows }) => (
						<section key={day}>
							<h2 className="pt-4 pb-1 text-[13px]/[18px] font-semibold text-ink-2 lg:px-[18px] lg:pt-3.5">{label}</h2>
							<List className="lg:px-5">
								{rows.map((thread) => (
									<ConversationRow
										key={thread.id}
										thread={thread}
										current={thread.id === currentId}
										renaming={renaming === thread.id}
										onRenamingChange={(on) => setRenaming(on ? thread.id : null)}
										link={rowLink(thread)}
										actions={actions}
									/>
								))}
							</List>
						</section>
					))}
			{more && (
				<p className="flex flex-wrap gap-x-2 pt-3 text-[13px]/[18px] text-ink-3 lg:px-[18px]">
					<button
						type="button"
						className="font-medium text-accent-text hover:underline disabled:opacity-50"
						disabled={more.loading}
						onClick={more.load}
					>
						<Trans>Show older conversations</Trans>
					</button>
					{more.failed && (
						<span role="alert">
							<Trans>Couldn't load conversations. Try again.</Trans>
						</span>
					)}
				</p>
			)}
			{!earlier && (
				<div className="mt-3 grid justify-items-start gap-1 border-line pt-3 pb-3 text-[13px]/[18px] text-ink-3 lg:mx-[18px] lg:border-t">
					<p>
						<Trans>
							Archived conversations, and the Coach and Assistant conversations from before {ASSISTANT_NAME}, are kept
							to read.
						</Trans>
					</p>
					<button
						type="button"
						className="font-medium text-accent-text hover:underline"
						onClick={() => onEarlierChange(true)}
					>
						<Trans>Earlier conversations</Trans>
					</button>
				</div>
			)}
		</nav>
	);
}

/** "Today", "Yesterday", then "Tuesday, December 15" (with the year when it isn't this one), in the account's zone. */
function useDayHeadings(threads: readonly Conversation[]) {
	const { format } = useCareerTime();
	const now = useNow();
	const dayKey = (value: Date) => format(value, { year: "numeric", month: "2-digit", day: "2-digit" });
	const today = dayKey(now);
	const yesterday = yesterdayKey(now, dayKey);
	const year = format(now, { year: "numeric" });
	const label = (value: Date) => {
		const key = dayKey(value);
		if (key === today) return t`Today`;
		if (key === yesterday) return t`Yesterday`;
		return format(value, {
			weekday: "long",
			month: "long",
			day: "numeric",
			...(format(value, { year: "numeric" }) === year ? {} : { year: "numeric" }),
		});
	};
	return groupByDay(threads, dayKey).map((group) => ({
		...group,
		label: label(group.threads[0]?.lastMessageAt ?? now),
	}));
}

const KIND_ICON: Record<Conversation["scope"], IconName> = {
	career: "chat-circle",
	application: "briefcase",
	document: "pencil-simple",
};

/** The quiet line under a row's title: what it is and how far it got. */
function useConversationNote() {
	const applications = useQuery(applicationsListQueryOptions());
	return (thread: Conversation) => {
		if (thread.scope === "career")
			return plural(thread.messageCount ?? 0, { one: "Chat · # message", other: "Chat · # messages" });
		if (thread.scope === "application") {
			const application = applications.data?.find((item) => item.id === thread.applicationId);
			return application ? `${application.company} · ${application.role}` : t`Application`;
		}
		const edits =
			thread.editsProposed === 0 ? t`no edits` : t`${thread.editsAccepted} of ${thread.editsProposed} edits accepted`;
		return t`In the editor · ${edits}`;
	};
}

type ConversationRowProps = {
	thread: Conversation;
	current: boolean;
	renaming: boolean;
	onRenamingChange: (renaming: boolean) => void;
	link: ReactElement;
	actions: ConversationActions;
};

function ConversationRow({ thread, current, renaming, onRenamingChange, link, actions }: ConversationRowProps) {
	const { time } = useCareerTime();
	const note = useConversationNote();
	const cancelled = useRef(false);
	const title = titleFor(thread);
	const archived = !isLive(thread);
	const divider = thread.run ? title.indexOf(" · ") : -1;

	const items = (Item: typeof DropdownMenuItem | typeof ContextMenuItem) => (
		<>
			{!archived && (
				<Item onClick={() => onRenamingChange(true)}>
					<Icon name="pencil-simple" size={18} />
					<Trans>Rename</Trans>
				</Item>
			)}
			{archived ? (
				<Item onClick={() => void actions.unarchive(thread)}>
					<Icon name="arrow-u-up-left" size={18} />
					<Trans>Unarchive</Trans>
				</Item>
			) : (
				<Item onClick={() => void actions.archive(thread)}>
					<Icon name="archive" size={18} />
					<Trans>Archive</Trans>
				</Item>
			)}
			<Item variant="destructive" onClick={() => actions.remove(thread)}>
				<Icon name="trash" size={18} />
				<Trans>Delete</Trans>
			</Item>
		</>
	);

	if (renaming)
		return (
			<div className="py-1.5 max-lg:border-b max-lg:border-line">
				<input
					// oxlint-disable-next-line jsx-a11y/no-autofocus -- Rename was just chosen; typing goes straight into the name
					autoFocus
					defaultValue={title}
					aria-label={t`Conversation name`}
					maxLength={200}
					onFocus={(event) => event.currentTarget.select()}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							event.currentTarget.blur();
						}
						if (event.key === "Escape") {
							event.preventDefault();
							cancelled.current = true;
							event.currentTarget.blur();
						}
					}}
					onBlur={(event) => {
						if (!cancelled.current) void actions.rename(thread, event.currentTarget.value);
						cancelled.current = false;
						onRenamingChange(false);
					}}
					className="-mx-3 h-[52px] w-[calc(100%+24px)] rounded-md border border-accent bg-raised px-3 text-base font-medium outline-none md:text-[15px]"
				/>
			</div>
		);

	const menu = (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<button
						type="button"
						aria-label={t`More for ${title}`}
						className="grid size-7 place-items-center rounded-sm text-ink-2 transition-colors duration-quick hover:bg-hover hover:text-ink"
					/>
				}
			>
				<Icon name="dots-three" size={18} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" finalFocus={false}>
				{items(DropdownMenuItem)}
			</DropdownMenuContent>
		</DropdownMenu>
	);

	return (
		<ContextMenu>
			<ContextMenuTrigger
				render={<div data-conversation={thread.id} className="group/row max-lg:border-b max-lg:border-line" />}
			>
				<ListRow
					selected={current}
					className={cn(
						"border-b-0 before:rounded-xl lg:min-h-14 lg:py-2",
						// The right-click menu opens from the wrapper around the row.
						!current && "group-data-popup-open/row:before:bg-hover",
					)}
					leading={
						<Icon
							name={thread.run && thread.scope === "application" ? "package" : KIND_ICON[thread.scope]}
							size={20}
							className={cn("self-start pt-0.5", current ? "text-accent-text" : "text-ink-3")}
						/>
					}
					title={
						<span className="flex items-baseline gap-2">
							{/* The row's link: its overlay makes the whole row the target. */}
							{cloneElement(
								link as ReactElement<{
									className?: string;
									"aria-current"?: "page" | undefined;
									title?: string;
									children?: ReactNode;
								}>,
								{
									"aria-current": current ? "page" : undefined,
									// The whole title on hover, where the row cuts it short.
									title,
									className: cn(
										rowLinkClassName,
										// A row opened in the panel is a button, which centres its text unless told otherwise.
										"min-w-0 flex-1 text-start font-semibold",
										thread.run ? "[overflow-wrap:anywhere] whitespace-normal" : "truncate",
										current && "text-accent-text",
									),
									children:
										divider < 0 ? (
											title
										) : (
											<>
												{title.slice(0, divider)}
												<span className="font-normal text-ink-2">{title.slice(divider)}</span>
											</>
										),
								},
							)}
							<time dateTime={thread.lastMessageAt.toISOString()} className="shrink-0 text-xs text-ink-3 tabular-nums">
								{thread.unread && (
									<span
										role="img"
										aria-label={t`New since you read it`}
										title={t`New since you read it`}
										className="me-1.5 inline-block size-2 rounded-full bg-accent"
									/>
								)}
								{time(thread.lastMessageAt)}
							</time>
						</span>
					}
					subtitle={thread.run ? <RunStatus run={thread.run} /> : note(thread)}
					{...(current ? { trailing: menu } : { actions: menu })}
				/>
			</ContextMenuTrigger>
			<ContextMenuContent finalFocus={false}>{items(ContextMenuItem)}</ContextMenuContent>
		</ContextMenu>
	);
}
