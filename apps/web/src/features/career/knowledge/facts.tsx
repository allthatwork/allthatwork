import type { Fact, Story } from "../hooks";
import type { CareerFactCorrection, FactCategory, MemoryMode } from "@reactive-resume/schema/career";
import type { KeyboardEvent } from "react";
import { plural, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useHotkey } from "@tanstack/react-hotkeys";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useDeferredValue, useId, useRef, useState } from "react";
import { factCategorySchema } from "@reactive-resume/schema/career";
import { Button } from "@reactive-resume/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@reactive-resume/ui/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Input } from "@reactive-resume/ui/components/input";
import { Label } from "@reactive-resume/ui/components/label";
import { NativeSelect } from "@reactive-resume/ui/components/native-select";
import { SegmentedControl, SegmentedControlItem } from "@reactive-resume/ui/components/segmented-control";
import { Textarea } from "@reactive-resume/ui/components/textarea";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { groupAncestors, inGroup } from "@reactive-resume/utils/knowledge";
import { generateId } from "@reactive-resume/utils/string";
import { cn } from "@reactive-resume/utils/style";
import { CareerLoadError, CareerLoading } from "../load-state";
import { useCareerTime, withQueryUndo, withUndo } from "../shared";
import { CATEGORIES, categoryLabel } from "./fact-categories";
import { factHistory, groupFacts } from "./fact-list";
import { FactsSplit, ROW_INSET } from "./facts-split";
import { KnowledgeFrame } from "./frame";
import { useProfile } from "./preferences";
import { ResumeFacts } from "./resume-facts";
import { Chip, FilterBar, FilterField } from "@/components/calm/filter-bar";
import { List, ListRow } from "@/components/calm/list-row";
import { Columns } from "@/components/calm/page";
import { SectionHeading } from "@/components/calm/section-heading";
import { useMarkSplitScreen } from "@/components/layout/navigation";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { useShortcutSettings } from "@/features/keyboard-shortcuts/settings";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { toastError } from "@/libs/error-message";
import { client, orpc, prepareRpc } from "@/libs/orpc/client";

/** Older rows may carry a retired category; they read as experience. */
const categoryOf = (fact: Fact): FactCategory => factCategorySchema.catch("experience").parse(fact.category);

const FACTS_INPUT = { applicationId: null, all: true };

type GroupFilter = { kind: "all" } | { kind: "none" } | { kind: "group"; path: string };
const filterValue = (filter: GroupFilter) =>
	filter.kind === "group" ? `group:${filter.path}` : filter.kind === "none" ? "none" : "all";
const parseFilter = (value: string): GroupFilter =>
	value.startsWith("group:")
		? { kind: "group", path: value.slice(6) }
		: value === "none"
			? { kind: "none" }
			: { kind: "all" };

const groupPaths = (facts: readonly Fact[]) =>
	[...new Set(facts.flatMap((fact) => (fact.group ? groupAncestors(fact.group) : [])))].sort((a, b) =>
		a.localeCompare(b),
	);

/** A text action at the end of a row or heading ("Change", "Show"). */
const textAction = "relative z-10 rounded-xs text-sm/5 font-medium text-accent-text hover:underline";

const isResume = (fact: Fact) => fact.source.kind === "resume" || fact.source.kind === "resume-version";

type FactsPageProps = { highlight: string | undefined };

/**
 * C2 and C9: facts in groups beside the selected one's details, with one tick each; adding is one line above them. A
 * link's highlight selects its fact when it is listed.
 */
export function FactsPage({ highlight }: FactsPageProps) {
	const { i18n } = useLingui();
	const queryClient = useQueryClient();
	const context = useRouteContext({ strict: false });
	const accountId = context.session?.user.id ?? "anonymous";
	const queryKey = orpc.career.facts.queryKey({ input: FACTS_INPUT });
	const factQuery = useQuery(orpc.career.facts.queryOptions({ input: FACTS_INPUT }));
	const stories = useQuery(orpc.career.stories.queryOptions({ input: { applicationId: null } }));
	const documents = useQuery(orpc.documents.list.queryOptions({ input: { trashed: false } }));
	const facts = factQuery.data;
	const [search, setSearch] = useState("");
	const [type, setType] = useState<FactCategory | null>(null);
	const [group, setGroup] = useState<GroupFilter>({ kind: "all" });
	const [archived, setArchived] = useState(false);
	const [hidden, setHidden] = useState<string[]>([]);
	const [adding, setAdding] = useState(false);
	// Facts whose group editor is open: their details stay mounted, typing and all, while another fact shows.
	const [grouping, setGrouping] = useState<string[]>([]);
	const [correcting, setCorrecting] = useState<Fact | null>(null);
	const filterRef = useRef<HTMLInputElement>(null);

	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	useHotkey(
		"/",
		(event) => {
			if (isEditableElementFocused()) return;
			event.preventDefault();
			filterRef.current?.focus();
		},
		{ enabled: characterShortcuts, meta: { name: t`Filter facts` } },
	);

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: orpc.career.facts.key() });
		void queryClient.invalidateQueries({ queryKey: orpc.career.stories.key() });
		void queryClient.invalidateQueries({ queryKey: orpc.career.factGroups.key() });
	};
	const patch = (id: string, values: Partial<Fact>) =>
		queryClient.setQueryData<Fact[]>(queryKey, (list) =>
			list?.map((fact) => (fact.id === id ? { ...fact, ...values } : fact)),
		);
	// Only the stable `mutate`: the result object is new each render.
	const { mutate: updateFact } = useMutation({
		...orpc.career.updateFact.mutationOptions(),
		onError: (error) => toastError(error, t`Couldn't save that change. Try again.`),
		onSettled: refresh,
	});
	const { mutateAsync: correctFact } = useMutation({
		...orpc.career.correctFact.mutationOptions(),
		onError: (error) => toastError(error, t`Couldn't save that change. Try again.`, { allowServerMessage: true }),
		onSettled: refresh,
	});

	const present = (facts ?? []).filter((fact) => fact.status !== "forgotten" && !hidden.includes(fact.id));
	const shown = present.filter((fact) => (fact.status === "archived") === archived);
	// The input updates at once; the list filters in a deferred render that typing can interrupt.
	const query = useDeferredValue(search).trim().toLocaleLowerCase();
	const groups = groupPaths(facts ?? []);
	// The chosen group stays a choice after its last fact leaves (moved, archived, forgotten), so the selector keeps
	// saying what the list is filtered by.
	const groupOptions =
		group.kind === "group" && !groups.includes(group.path)
			? [...groups, group.path].toSorted((a, b) => a.localeCompare(b))
			: groups;
	const visible = shown.filter(
		(fact) =>
			(type === null || categoryOf(fact) === type) &&
			(group.kind === "all" || (group.kind === "none" ? !fact.group : inGroup(fact.group, group.path))) &&
			(!query || `${fact.text} ${sourceLabel(fact)}`.toLocaleLowerCase().includes(query)),
	);
	const types = CATEGORIES.filter((category) => shown.some((fact) => categoryOf(fact) === category));
	// The split shows once there is a fact to list or an archive to look through; the first-use block stays as it was.
	const split = facts !== undefined && (shown.length > 0 || archived);
	useMarkSplitScreen(split);

	// The source is said once above the list when every fact shares it; otherwise each row names its own.
	const [first] = shown;
	const oneSource =
		first !== undefined &&
		shown.every(
			(fact) => fact.source.kind === first.source.kind && (!isResume(first) || fact.source.id === first.source.id),
		);
	const resumeName =
		first && isResume(first) ? documents.data?.find((row) => row.id === first.source.id)?.name : undefined;
	const count = plural(shown.length, { one: "# fact", other: "# facts" });
	const summary =
		!first || !oneSource
			? count
			: resumeName
				? t`${count} · all from your ${resumeName} resume`
				: `${count} · ${t`all`} ${sourceLabel(first).toLocaleLowerCase()}`;

	const setStatus = (fact: Fact, status: "active" | "excluded") => {
		patch(fact.id, { status });
		updateFact({ id: fact.id, status });
	};
	const share = (fact: Fact) => {
		patch(fact.id, { applicationId: null, company: null });
		updateFact({ id: fact.id, share: true });
	};
	const moveToGroup = (fact: Fact, next: string | null) => {
		patch(fact.id, { group: next });
		updateFact({ id: fact.id, group: next });
	};
	const closeGrouping = (id: string) => setGrouping((current) => current.filter((open) => open !== id));

	const forget = (fact: Fact) => {
		withQueryUndo({
			queryClient,
			queryKey: orpc.career.facts.key(),
			description: t`Fact forgotten`,
			errorMessage: t`Couldn't forget that fact. Try again.`,
			prepare: () => prepareRpc(client.career.forgetFact, { id: fact.id }),
			hide: () => setHidden((current) => [...current, fact.id]),
			restore: () => {
				setHidden((current) => current.filter((id) => id !== fact.id));
				void queryClient.invalidateQueries({ queryKey: orpc.career.forgottenFacts.key() });
			},
		});
	};

	const archive = (fact: Fact) => {
		setHidden((current) => [...current, fact.id]);
		withUndo({
			description: t`Fact archived`,
			onUndo: () => setHidden((current) => current.filter((id) => id !== fact.id)),
			commit: () =>
				client.career
					.updateFact({ id: fact.id, status: "archived" })
					.then(() => {
						patch(fact.id, { status: "archived" });
						setHidden((current) => current.filter((id) => id !== fact.id));
					})
					.catch((error: unknown) => {
						setHidden((current) => current.filter((id) => id !== fact.id));
						toastError(error, t`Couldn't archive that fact. Try again.`);
					})
					.finally(refresh),
		});
	};
	const archivedCount = (facts ?? []).filter((fact) => fact.status === "archived").length;

	const added = (fact: Fact) => {
		queryClient.setQueryData<Fact[]>(queryKey, (list) => [fact, ...(list ?? [])]);
		// The new fact shows even when the current search or type wouldn't match it; it went into the chosen group.
		setSearch("");
		setType(null);
		setArchived(false);
		refresh();
	};

	const noMatches = (
		<EmptyState
			variant="compact"
			title={t`No facts match`}
			description={archived ? t`No archived facts match.` : t`Try another word or type.`}
			action={
				type !== null || group.kind !== "all" ? (
					<div className="flex flex-wrap justify-center gap-1">
						{type !== null && (
							<Button variant="link" size="sm" onClick={() => setType(null)}>
								<Trans>Show all types</Trans>
							</Button>
						)}
						{group.kind !== "all" && (
							<Button variant="link" size="sm" onClick={() => setGroup({ kind: "all" })}>
								<Trans>Show all groups</Trans>
							</Button>
						)}
					</div>
				) : undefined
			}
		/>
	);

	return (
		<KnowledgeFrame
			current="facts"
			wide={split}
			wrapActions
			actions={
				<>
					<ResumeFacts />
					{/* With no facts yet, the empty block holds the one Add a fact. */}
					{(shown.length > 0 || adding) && (
						<Button
							variant={adding ? "secondary" : "primary"}
							aria-expanded={adding}
							className={adding ? "bg-sunken" : undefined}
							onClick={() => setAdding((open) => !open)}
						>
							<Icon name="plus" />
							<Trans>Add a fact</Trans>
						</Button>
					)}
				</>
			}
		>
			{adding ? (
				<AddFact group={group.kind === "group" ? group.path : null} onAdded={added} />
			) : (
				<FilterBar>
					<FilterField
						ref={filterRef}
						label={t`Filter facts`}
						shortcut="/"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
						className="me-2"
					/>
					{types.length > 1 && (
						<>
							<Chip pressed={type === null} onClick={() => setType(null)}>
								<Trans>All</Trans>
							</Chip>
							{types.map((category) => (
								<Chip key={category} pressed={type === category} onClick={() => setType(category)}>
									{categoryLabel(category)}
								</Chip>
							))}
						</>
					)}
					{(groupOptions.length > 0 || group.kind !== "all") && (
						// The select fills its box: a box of its own keeps it, and its caret, beside the chips.
						<div className="w-60 max-w-full">
							<NativeSelect
								aria-label={t`Group`}
								value={filterValue(group)}
								onChange={(event) => setGroup(parseFilter(event.target.value))}
								className="h-7 text-[13px] font-medium"
							>
								<option value="all">{t`All groups`}</option>
								<option value="none">{t`No group`}</option>
								{groupOptions.map((path) => (
									<option key={path} value={filterValue({ kind: "group", path })}>
										{path}
									</option>
								))}
							</NativeSelect>
						</div>
					)}
					{(archivedCount > 0 || archived) && (
						<Chip pressed={archived} onClick={() => setArchived((current) => !current)}>
							<Icon name="archive" size={14} />
							{t`Archived ${archivedCount}`}
						</Chip>
					)}
				</FilterBar>
			)}

			{!facts && (factQuery.isError ? <CareerLoadError onRetry={() => void factQuery.refetch()} /> : <CareerLoading />)}

			{facts && !split && (
				<Columns className="xl:@min-[840px]:grid-cols-[minmax(0,1fr)_320px]" aside={<FactsAside />}>
					<EmptyState
						title={t`No facts yet`}
						description={t`Add things you've done, with numbers when you have them, such as “Cut checkout errors by 30% in 2025”.`}
						action={
							!adding && (
								<Button onClick={() => setAdding(true)}>
									<Trans>Add a fact</Trans>
								</Button>
							)
						}
					/>
				</Columns>
			)}

			{split && (
				<FactsSplit
					accountId={accountId}
					sections={groupFacts(visible, i18n.locale)}
					highlight={highlight}
					all={new Map(present.map((fact) => [fact.id, fact]))}
					keep={grouping}
					subtitle={rowSubtitle}
					onStatus={setStatus}
					summary={
						shown.length > 0 && (
							<div
								className={cn(
									"flex items-center gap-2 border-b border-line pt-3.5 pb-2 text-[13px]/[18px] text-ink-3",
									ROW_INSET,
								)}
							>
								<span className="min-w-0 flex-1">{summary}</span>
								<span className="w-[104px] flex-none text-center max-sm:w-auto">
									{archived ? <Trans>Never sent</Trans> : <Trans>Used in coaching</Trans>}
								</span>
							</div>
						)
					}
					noMatches={noMatches}
					aside={<FactsAside />}
					renderDetail={(fact) => (
						<FactDetail
							fact={fact}
							stories={stories.data?.filter((story) => story.data.factIds.includes(fact.id))}
							resumeName={isResume(fact) ? documents.data?.find((row) => row.id === fact.source.id)?.name : undefined}
							grouping={grouping.includes(fact.id)}
							onGroupingChange={(open) =>
								open
									? setGrouping((current) => (current.includes(fact.id) ? current : [...current, fact.id]))
									: closeGrouping(fact.id)
							}
							onCorrect={setCorrecting}
							onShare={share}
							onStatus={setStatus}
							onForget={(target) => {
								closeGrouping(target.id);
								forget(target);
							}}
							onArchive={(target) => {
								closeGrouping(target.id);
								archive(target);
							}}
							groups={groups}
							onGroup={moveToGroup}
						/>
					)}
				/>
			)}

			<Dialog open={correcting !== null} onOpenChange={(open) => !open && setCorrecting(null)}>
				<DialogContent closeLabel={t`Close`}>
					{correcting && (
						<Correction
							key={correcting.id}
							fact={correcting}
							onCancel={() => setCorrecting(null)}
							onSave={async (input) => {
								await correctFact(input);
								setCorrecting(null);
							}}
						/>
					)}
				</DialogContent>
			</Dialog>
		</KnowledgeFrame>
	);
}

/** A row's second line: its type, then that it was corrected or else where it came from, its scope and use. */
function rowSubtitle(fact: Fact) {
	const company = fact.company;
	return [
		categoryLabel(categoryOf(fact)),
		fact.revisions.length > 0 ? t`Corrected` : sourceLabel(fact),
		company !== null ? t`${company} only` : null,
		fact.status === "archived" ? t`archived, never sent` : fact.status === "active" ? null : t`not used in coaching`,
	]
		.filter(Boolean)
		.join(" · ");
}

// ---- Beside the list: what gets sent, remembering, forgotten facts ----

function FactsAside() {
	const [showForgotten, setShowForgotten] = useState(false);
	const forgotten = useQuery({ ...orpc.career.forgottenFacts.queryOptions({ input: {} }), retry: false });
	const total = forgotten.data?.reduce((sum, row) => sum + row.count, 0);

	return (
		<>
			<SectionHeading className="pt-5">
				<Trans>How it's used</Trans>
			</SectionHeading>
			<p className="pb-2 t-ui text-ink-2">
				<Trans>
					Ticked facts can be sent to your AI connection when you use {ASSISTANT_NAME}, a fit check or interview prep.
					The rest stay here and are never sent.
				</Trans>
			</p>
			<List>
				<MemoryRow />
				<ListRow
					title={<Trans>Forgotten facts</Trans>}
					subtitle={
						total === undefined ? undefined : total === 0 ? (
							<Trans>No forgotten facts</Trans>
						) : (
							<Trans>{total} · gone for good</Trans>
						)
					}
					trailing={
						total !== 0 && (
							<button
								type="button"
								aria-expanded={showForgotten}
								onClick={() => setShowForgotten((open) => !open)}
								className={textAction}
							>
								{showForgotten ? <Trans>Hide</Trans> : <Trans>Show</Trans>}
							</button>
						)
					}
				/>
			</List>
			{showForgotten && <ForgottenFacts />}
		</>
	);
}

/** Forgotten facts are a record, not a bin: only when and how many is kept, so there is nothing to restore. */
function ForgottenFacts() {
	const history = useQuery({ ...orpc.career.forgottenFacts.queryOptions({ input: {} }), retry: false });
	const { when } = useCareerTime();
	if (history.isError) return <CareerLoadError onRetry={() => void history.refetch()} />;
	if (!history.data) return <CareerLoading />;
	return (
		<div className="flex flex-col gap-2 rounded-lg bg-sunken px-3.5 py-3" aria-live="polite">
			{history.data.length === 0 && (
				<p className="t-small text-ink-3">
					<Trans>No forgotten facts</Trans>
				</p>
			)}
			{history.data.map(({ count, at }) => (
				<p key={at.toISOString()} className="flex items-center gap-2 t-small">
					<Icon name="eye-slash" size={16} className="text-ink-3" />
					<span className="min-w-0 flex-1">
						{plural(count, { one: "# fact forgotten", other: "# facts forgotten" })}
					</span>
					<span className="text-ink-3">{when(at)}</span>
				</p>
			))}
			<p className="pt-0.5 text-xs/4 text-ink-3">
				<Trans>
					Only when and how many is kept, never the wording. {ASSISTANT_NAME} won't save a forgotten fact again from
					your messages.
				</Trans>
			</p>
		</div>
	);
}

// ---- Memory mode ----

function MemoryRow() {
	const { profile, save, isError, retry } = useProfile();
	const [changing, setChanging] = useState(false);
	const hints: Record<MemoryMode, string> = {
		ask: t`${ASSISTANT_NAME} proposes each fact in the chat. Nothing is saved until you agree.`,
		auto: t`${ASSISTANT_NAME} saves facts you state, and tells you. You can undo.`,
		off: t`${ASSISTANT_NAME} doesn't remember anything from your messages.`,
	};
	const modes: [MemoryMode, string][] = [
		["ask", t`Ask first`],
		["auto", t`Automatically`],
		["off", t`Never`],
	];
	// Never claim a privacy default that wasn't read from the saved setting.
	if (!profile) return isError ? <CareerLoadError onRetry={retry} /> : <CareerLoading />;
	const mode = profile.memoryMode;

	return (
		<>
			<ListRow
				className={cn(changing && "border-b-0")}
				title={t`Remember facts from my messages`}
				subtitle={modes.find(([value]) => value === mode)?.[1]}
				trailing={
					<button
						type="button"
						aria-expanded={changing}
						onClick={() => setChanging((open) => !open)}
						className={textAction}
					>
						{changing ? <Trans>Done</Trans> : <Trans>Change</Trans>}
					</button>
				}
			/>
			{changing && (
				<div className="flex flex-col gap-2 border-b border-line pb-3">
					<SegmentedControl
						aria-label={t`Remember facts from my messages`}
						value={mode}
						onValueChange={(value) => save({ memoryMode: value as MemoryMode })}
						className="flex"
					>
						{modes.map(([value, label]) => (
							<SegmentedControlItem key={value} value={value} className="px-2">
								{label}
							</SegmentedControlItem>
						))}
					</SegmentedControl>
					<p className="text-xs/4 text-ink-3">{hints[mode]}</p>
				</div>
			)}
		</>
	);
}

// ---- Add ----

type AddFactProps = { group: string | null; onAdded: (fact: Fact) => void };

/** One line above the list. Enter adds, and the field stays open for the next fact. */
function AddFact({ group, onAdded }: AddFactProps) {
	const id = useId();
	const [text, setText] = useState("");
	const [category, setCategory] = useState<FactCategory>("accomplishment");
	const save = useMutation({
		...orpc.career.saveFact.mutationOptions(),
		onSuccess: (fact) => {
			setText("");
			if (fact) onAdded({ ...fact, company: null, usedBy: { stories: 0, savedItems: 0 } });
		},
		onError: (error) => toastError(error, t`Couldn't add that fact. Try again.`),
	});

	const add = () => {
		const value = text.trim();
		if (value.length < 4 || save.isPending) return;
		save.mutate({
			applicationId: null,
			text: value,
			category,
			source: { kind: "manual", id: generateId(), quote: value },
			group,
		});
	};

	return (
		<div className="flex flex-col gap-1.5 pt-[18px] pb-1">
			<Label htmlFor={id} className="justify-between">
				<Trans>New fact</Trans>
				<span className="text-xs/4 font-normal text-ink-3 max-sm:hidden">
					<Trans>One thing you did, with a number if you have one</Trans>
				</span>
			</Label>
			<div className="flex flex-wrap items-center gap-2">
				<Input
					id={id}
					// oxlint-disable-next-line jsx-a11y/no-autofocus -- Add a fact was just chosen; typing goes straight into the fact
					autoFocus
					value={text}
					onChange={(event) => setText(event.target.value)}
					onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
						if (event.key === "Enter" && !event.nativeEvent.isComposing) add();
					}}
					maxLength={2000}
					placeholder={group ? t`Add a fact to ${group}` : t`For example “I mentored two associate PMs in 2025”`}
					className="min-w-0 flex-1 basis-60"
				/>
				<div className="w-40 flex-none max-sm:flex-1">
					<NativeSelect
						aria-label={t`Fact type`}
						value={category}
						onChange={(event) => setCategory(event.target.value as FactCategory)}
					>
						{CATEGORIES.map((option) => (
							<option key={option} value={option}>
								{categoryLabel(option)}
							</option>
						))}
					</NativeSelect>
				</div>
				<Button onClick={add} loading={save.isPending} aria-disabled={text.trim().length < 4}>
					<Trans>Add</Trans>
				</Button>
			</div>
		</div>
	);
}

// ---- Row ----

/** Where a fact came from, in words: "Added by you", "From your resume". */
function sourceLabel(fact: Fact) {
	switch (fact.source.kind) {
		case "manual":
			return t`Added by you`;
		case "import":
			return t`From an imported file`;
		case "user-message":
			return t`From your message`;
		case "resume":
		case "resume-version":
			return t`From your resume`;
		case "letter":
		case "letter-version":
			return t`From your cover letter`;
		case "attachment":
			return t`From a document you attached`;
		case "debrief":
			return t`From a debrief`;
	}
}

type FactDetailProps = {
	fact: Fact;
	/** Stories this fact backs. */
	stories: Story[] | undefined;
	resumeName: string | undefined;
	grouping: boolean;
	onGroupingChange: (open: boolean) => void;
	onStatus: (fact: Fact, status: "active" | "excluded") => void;
	onCorrect: (fact: Fact) => void;
	onShare: (fact: Fact) => void;
	onForget: (fact: Fact) => void;
	onArchive: (fact: Fact) => void;
	groups: string[];
	onGroup: (fact: Fact, group: string | null) => void;
};

/**
 * The selected fact: its whole current wording and group, where it came from (with the original wording) and, once
 * corrected, each later wording with the date it came in, newest first. Correct and Group sit up top; Archive or
 * Restore and Forget are under More.
 */
function FactDetail({
	fact,
	stories,
	resumeName,
	grouping,
	onGroupingChange,
	onStatus,
	onCorrect,
	onShare,
	onForget,
	onArchive,
	groups,
	onGroup,
}: FactDetailProps) {
	const { date } = useCareerTime();
	const isArchived = fact.status === "archived";
	const company = fact.company;
	const source = sourceLabel(fact);
	const { original, versions } = factHistory(fact);
	const quote = fact.source.quote.trim();
	// The source keeps the original wording: its quote when that is the wording, else the first wording as well.
	const originalWording = versions.length > 0 && original.trim() !== quote ? original : null;
	const use = [
		categoryLabel(categoryOf(fact)),
		company !== null ? t`${company} only` : t`all applications`,
		isArchived ? t`archived, never sent` : fact.status === "active" ? null : t`not used in coaching`,
	]
		.filter(Boolean)
		.join(" · ");
	const story = stories?.length === 1 ? stories[0] : undefined;

	return (
		<div className="grid content-start gap-2 px-5 pt-5 pb-6 sm:px-8 sm:pt-7">
			<header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line pb-4">
				<h2
					tabIndex={-1}
					data-detail-heading
					// Enter on a row brings focus here: a keyboard user sees the ring; a tap or click doesn't draw one. No `outline-none`:
					// in Tailwind 4 it sets the outline style to none, and the ring then never draws.
					className="focus-visible:outline-focus min-w-0 flex-[1_1_auto] rounded-xs t-page-title focus-visible:outline-2 focus-visible:outline-offset-4"
				>
					<Trans>Fact details</Trans>
				</h2>
				<div className="flex flex-wrap items-center gap-1.5">
					<Button size="sm" onClick={() => onCorrect(fact)}>
						<Icon name="pencil-simple" />
						<Trans>Correct</Trans>
					</Button>
					<Button size="sm" variant="secondary" aria-expanded={grouping} onClick={() => onGroupingChange(!grouping)}>
						<Icon name="folder-simple" />
						<Trans>Group</Trans>
					</Button>
					{company !== null && (
						<Button size="sm" variant="ghost" onClick={() => onShare(fact)}>
							<Icon name="share-network" />
							<Trans>Use for all applications</Trans>
						</Button>
					)}
					<DropdownMenu>
						<DropdownMenuTrigger
							render={<Button size="icon-sm" variant="ghost" aria-label={t`More`} className="text-ink-2" />}
						>
							<Icon name="dots-three" size={20} />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{isArchived ? (
								<DropdownMenuItem onClick={() => onStatus(fact, "active")}>
									<Icon name="arrow-counter-clockwise" size={18} />
									<Trans>Restore</Trans>
								</DropdownMenuItem>
							) : (
								<DropdownMenuItem onClick={() => onArchive(fact)}>
									<Icon name="archive" size={18} />
									<Trans>Archive</Trans>
								</DropdownMenuItem>
							)}
							<DropdownMenuItem onClick={() => onForget(fact)}>
								<Icon name="eye-slash" size={18} />
								<Trans>Forget</Trans>
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</header>
			{grouping && (
				<div className="pt-2">
					<GroupEditor
						group={fact.group}
						groups={groups}
						onCancel={() => onGroupingChange(false)}
						onSave={(next) => {
							onGroupingChange(false);
							if (next !== fact.group) onGroup(fact, next);
						}}
					/>
				</div>
			)}
			<p className="pt-3 text-[17px]/[26px] [overflow-wrap:anywhere] whitespace-pre-wrap text-ink">{fact.text}</p>
			<p className="text-sm [overflow-wrap:anywhere] text-ink-2">{fact.group ?? <Trans>No group</Trans>}</p>
			<p className="text-[13px]/[18px] text-ink-3">{use}</p>
			<p className="text-[13px]/[18px] text-ink-3">
				<Trans>Used by</Trans>
				{" · "}
				{fact.usedBy.stories + fact.usedBy.savedItems === 0
					? t`Not used in a story or saved item yet`
					: [
							plural(fact.usedBy.stories, { one: "# story", other: "# stories" }) +
								(story ? `, “${story.data.title}”` : ""),
							plural(fact.usedBy.savedItems, { one: "# saved item", other: "# saved items" }),
						].join(" · ")}
			</p>

			<h3 className="pt-5 t-section-title">
				<Trans>Source</Trans>
			</h3>
			<p className="text-sm text-ink-2">
				{resumeName ? `${source}, ${resumeName}` : source} · {date(fact.createdAt)}
			</p>
			{quote && <p className="text-sm [overflow-wrap:anywhere] whitespace-pre-wrap text-ink">“{quote}”</p>}
			{originalWording && (
				<p className="text-sm text-ink-2">
					<span className="block text-[13px]/[18px] text-ink-3">
						<Trans>Original wording</Trans>
					</span>
					<span className="[overflow-wrap:anywhere] whitespace-pre-wrap">{originalWording}</span>
				</p>
			)}

			{versions.length > 0 && (
				<>
					<h3 className="pt-5 t-section-title">
						<Trans>Correction history</Trans>
					</h3>
					<ol>
						{versions.map((version, index) => {
							const when = date(version.at);
							return (
								<li
									// A correction can keep the wording (a new type or scope), so the position tells versions apart.
									key={`${version.at}-${index}`}
									className="flex items-start gap-3 border-b border-line py-3 last:border-b-0"
								>
									<Icon
										name={version.current ? "check-circle" : "clock-counter-clockwise"}
										size={18}
										className="mt-0.5 shrink-0 text-ink-3"
									/>
									<span className="grid min-w-0 gap-0.5">
										<span className="text-[15px]/[22px] font-semibold [overflow-wrap:anywhere] whitespace-pre-wrap text-ink">
											{version.text}
										</span>
										<span className="text-[13px]/[18px] text-ink-3">
											{version.current ? t`${when} · Current` : when}
										</span>
									</span>
								</li>
							);
						})}
					</ol>
				</>
			)}
		</div>
	);
}

type GroupEditorProps = {
	group: string | null;
	groups: string[];
	onSave: (group: string | null) => void;
	onCancel: () => void;
};

function GroupEditor({ group, groups, onSave, onCancel }: GroupEditorProps) {
	const listId = useId();
	const [draft, setDraft] = useState(group ?? "");
	const normalized = draft
		.split("/")
		.map((part) => part.trim())
		.filter(Boolean)
		.join("/");
	const save = () => onSave(normalized || null);

	return (
		<div className="flex flex-wrap items-center gap-1.5">
			<input
				// oxlint-disable-next-line jsx-a11y/no-autofocus -- Group was just chosen; typing goes straight into the path
				autoFocus
				list={listId}
				value={draft}
				maxLength={200}
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
					if (event.key === "Escape") onCancel();
				}}
				placeholder={t`Group, for example experience/acme`}
				aria-label={t`Group for this fact`}
				className="h-[30px] min-w-0 flex-1 basis-48 rounded-md border border-line-2 bg-raised px-2.5 text-[13px] outline-none focus:border-accent"
			/>
			<datalist id={listId}>
				{groups.map((path) => (
					<option key={path} value={path} />
				))}
			</datalist>
			<Button variant="secondary" size="sm" className="h-[30px] px-3" onClick={save}>
				<Trans>Save group</Trans>
			</Button>
			{group && (
				<Button variant="ghost" size="sm" className="h-[30px] text-ink-2" onClick={() => onSave(null)}>
					<Trans>Remove from group</Trans>
				</Button>
			)}
			<Button variant="ghost" size="sm" className="h-[30px] text-ink-2" onClick={onCancel}>
				<Trans>Cancel</Trans>
			</Button>
		</div>
	);
}

type CorrectionProps = { fact: Fact; onSave: (input: CareerFactCorrection) => Promise<unknown>; onCancel: () => void };

/** C10: the app's three fields. "Used for" moves a fact between all applications and one of them. */
function Correction({ fact, onSave, onCancel }: CorrectionProps) {
	const id = useId();
	const [before] = useState(() => ({ text: fact.text, category: fact.category, applicationId: fact.applicationId }));
	const [draft, setDraft] = useState(before.text);
	const [category, setCategory] = useState(before.category);
	const [applicationId, setApplicationId] = useState(before.applicationId ?? "");
	const [pending, setPending] = useState(false);
	const applications = useQuery(applicationsListQueryOptions());
	const changed =
		draft.trim() !== before.text || category !== before.category || (applicationId || null) !== before.applicationId;
	const save = async () => {
		if (!draft.trim() || !changed || pending) return;
		setPending(true);
		try {
			await onSave({
				id: fact.id,
				before,
				...(draft.trim() !== before.text ? { text: draft.trim() } : {}),
				...(category !== before.category ? { category: factCategorySchema.parse(category) } : {}),
				...((applicationId || null) !== before.applicationId ? { applicationId: applicationId || null } : {}),
			});
		} catch {
			// Mutation reports the error; keep the authored correction open.
		} finally {
			setPending(false);
		}
	};

	return (
		<>
			<DialogHeader>
				<DialogTitle>
					<Trans>Correct this fact</Trans>
				</DialogTitle>
				<DialogDescription>
					<Trans>The original stays in the fact's history. Stories that use it are marked to review.</Trans>
				</DialogDescription>
			</DialogHeader>
			<div className="grid gap-1.5">
				<Label htmlFor={`${id}-text`}>
					<Trans>Fact</Trans>
				</Label>
				<Textarea
					id={`${id}-text`}
					rows={3}
					maxLength={2000}
					disabled={pending}
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
					className="min-h-16"
				/>
			</div>
			<div className="grid gap-3 sm:grid-cols-2">
				<div className="grid gap-1.5">
					<Label htmlFor={`${id}-type`}>
						<Trans>Type</Trans>
					</Label>
					<NativeSelect
						id={`${id}-type`}
						value={category}
						disabled={pending}
						onChange={(event) => setCategory(event.target.value)}
					>
						{!factCategorySchema.safeParse(before.category).success && (
							<option value={before.category}>{before.category}</option>
						)}
						{CATEGORIES.map((option) => (
							<option key={option} value={option}>
								{categoryLabel(option)}
							</option>
						))}
					</NativeSelect>
				</div>
				<div className="grid gap-1.5">
					<Label htmlFor={`${id}-scope`}>
						<Trans>Used for</Trans>
					</Label>
					<NativeSelect
						id={`${id}-scope`}
						value={applicationId}
						disabled={pending || !applications.data}
						onChange={(event) => setApplicationId(event.target.value)}
					>
						<option value="">{t`All applications`}</option>
						{before.applicationId &&
							!applications.data?.some((application) => application.id === before.applicationId) && (
								<option value={before.applicationId}>{fact.company ?? t`Application`}</option>
							)}
						{applications.data?.map((application) => (
							<option key={application.id} value={application.id}>
								{application.company} · {application.role}
							</option>
						))}
					</NativeSelect>
				</div>
			</div>
			{applications.isError && <CareerLoadError onRetry={() => void applications.refetch()} />}
			<DialogFooter>
				<Button variant="ghost" disabled={pending} onClick={onCancel}>
					<Trans>Cancel</Trans>
				</Button>
				<Button disabled={!draft.trim() || !changed} loading={pending} onClick={() => void save()}>
					<Trans>Save correction</Trans>
				</Button>
			</DialogFooter>
		</>
	);
}
