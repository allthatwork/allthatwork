import type { EditorProps, RuleEditorHandle } from "./rule-editor";
import type { Row, RuleItem, RuleList } from "./rules-store";
import type { ResumeRules } from "./use-resume-rules";
import type { ReactNode } from "react";
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
} from "@reactive-resume/ui/components/sheet";
import { toast } from "@reactive-resume/ui/components/toast";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { cn } from "@reactive-resume/utils/style";
import { SaveStatus } from "../save-status";
import { useOnLeave } from "./field";
import { List, ListRow, rowLinkClassName } from "@/components/calm/list-row";
import { dndContextProps } from "@/libs/dnd";
import { getReadableErrorMessage } from "@/libs/error-message";

/** How a row reads: its own words, a quiet line under them, and whether the words are a pattern. */
export type RuleRow = { title: string; subtitle?: string; code?: boolean; strong?: boolean };

type RuleSheetProps<K extends RuleList> = {
	list: K;
	rules: ResumeRules;
	rows: Row<RuleItem<K>>[];
	open: boolean;
	onClose: () => void;
	onClosed: (open: boolean) => void;
	title: string;
	description: string;
	addLabel: string;
	/** Why nothing can be added; null while there is room. */
	full: string | null;
	/** What to say to an addition or an Undo that no longer fits. */
	atLimit: string;
	/** What the Undo toast says. */
	removed: string;
	/** The order counts: rows get a grip, and a menu to move them. */
	ordered?: boolean;
	row: (item: RuleItem<K>) => RuleRow;
	editor: (props: EditorProps<RuleItem<K>>) => ReactNode;
};

/** The open row: `id` is null for a new one. `opening` tells one opening from the next. */
type Editing<T> = { id: string | null; value: T | null; index: number | "add"; opening: number };

/** One list of rules: a compact row each, added and edited in place, removed with Undo. Every change saves at once. */
export function RuleSheet<K extends RuleList>({
	list,
	rules,
	rows,
	open,
	onClose,
	onClosed,
	title,
	description,
	addLabel,
	full,
	atLimit,
	removed,
	ordered = false,
	row,
	editor,
}: RuleSheetProps<K>) {
	const { store } = rules;
	const reason = rules.blocked.get(list);
	const refusal = reason ? getReadableErrorMessage(reason, t`The server didn't take this list.`) : null;
	const [editing, setEditing] = useState<Editing<RuleItem<K>> | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const handle = useRef<RuleEditorHandle>(null);
	const body = useRef<HTMLDivElement>(null);
	const openings = useRef(0);
	const addButton = useRef<HTMLButtonElement>(null);
	// Where focus goes once the row that held it has changed: a row's place in the list, or Add.
	const focusNext = useRef<number | "add" | HTMLElement | null>(null);
	const phone = useBreakpoint() === "mobile";
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
	// A reloaded list has new rows: one that was open moves to the end, with what was typed.
	const isListed = rows.some((entry) => entry.id === editing?.id);
	useOnLeave(() => handle.current?.done());

	useLayoutEffect(() => {
		const target = focusNext.current;
		if (target === null) return;
		focusNext.current = null;
		if (target instanceof HTMLElement) return target.focus();
		const edits = body.current?.querySelectorAll<HTMLElement>("[data-rule-edit]");
		const next = target === "add" ? null : edits?.[Math.min(target, edits.length - 1)];
		(next ?? addButton.current ?? edits?.[edits.length - 1])?.focus();
	});
	// Toasts sit bottom centre, where a phone's sheet has its footer: lift them above it, so Undo never hides Add.
	useEffect(() => {
		if (!phone) return;
		const root = document.documentElement;
		root.style.setProperty("--toast-bottom", "calc(5.75rem + env(safe-area-inset-bottom))");
		return () => {
			root.style.removeProperty("--toast-bottom");
		};
	}, [phone]);

	const openRow = (id: string | null, value: RuleItem<K> | null, index: number | "add") => {
		// Opening another row is leaving the open one: it saves, or stays open with what's wrong.
		if (handle.current && !handle.current.done()) return;
		openings.current += 1;
		setEditing({ id, value, index, opening: openings.current });
	};
	const closeRow = (current: Editing<RuleItem<K>>) => {
		focusNext.current = current.index;
		setEditing(null);
	};
	const remove = (id: string, index: number) => {
		store.remove(list, id);
		focusNext.current = index;
		toast.add({
			description: removed,
			actionProps: {
				children: t`Undo`,
				onClick: () => {
					const result = store.restore(list, id);
					if (result === "restored") return;
					toast.add({
						type: "error",
						description:
							result === "full" ? atLimit : t`This list changed somewhere else, so the removal can't be undone.`,
					});
				},
			},
		});
	};
	const move = (id: string, to: string | undefined) => {
		const moving = rows.find((entry) => entry.id === id);
		if (!moving || !to || id === to) return;
		const label = row(moving.value).title;
		const position = rows.findIndex((entry) => entry.id === to) + 1;
		const total = rows.length;
		if (document.activeElement instanceof HTMLElement && body.current?.contains(document.activeElement))
			focusNext.current = document.activeElement;
		store.move(list, id, to);
		setAnnouncement(t`${label} moved to position ${position} of ${total}`);
	};

	const listed = rows.map(({ id, value }, index) => {
		if (editing?.id === id) return null;
		const props: RuleListRowProps = {
			...row(value),
			onEdit: () => openRow(id, value, index),
			onRemove: () => remove(id, index),
		};
		return ordered ? (
			<SortableRuleRow
				key={id}
				id={id}
				before={rows[index - 1]?.id}
				after={rows[index + 1]?.id}
				onMove={(to) => move(id, to)}
				{...props}
			/>
		) : (
			<RuleListRow key={id} {...props} />
		);
	});
	// Among the rows under a key of its own, so it keeps what was typed when it moves.
	if (editing)
		listed.splice(
			isListed ? rows.findIndex((entry) => entry.id === editing.id) : rows.length,
			isListed ? 1 : 0,
			<div key={`open-${editing.opening}`} role="listitem">
				<OpenRow
					editor={editor}
					item={editing.value}
					detached={editing.id !== null && !isListed}
					handle={handle}
					onDone={(next) => {
						if (editing.id !== null && isListed) store.replace(list, editing.id, next);
						else if (!store.add(list, next)) return atLimit;
						closeRow(editing);
						return null;
					}}
					onCancel={() => closeRow(editing)}
				/>
			</div>,
		);
	const listRows = (
		<List tight role="list" aria-label={title}>
			{listed}
		</List>
	);

	return (
		<Sheet
			open={open}
			onOpenChange={(next, details) => {
				if (next) return;
				// Escape puts the open row back; it doesn't close the sheet.
				if (handle.current && details.reason === "escape-key") return handle.current.cancel();
				if (handle.current && !handle.current.done()) return;
				onClose();
			}}
			onOpenChangeComplete={onClosed}
		>
			<SheetContent closeLabel={t`Close`} side="right">
				<p className="sr-only" aria-live="polite" aria-atomic="true">
					{announcement}
				</p>
				<SheetHeader className="max-sm:ps-5 max-sm:pt-2">
					<SheetTitle>{title}</SheetTitle>
					<SheetDescription>{description}</SheetDescription>
				</SheetHeader>
				<div ref={body} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pb-4 sm:px-6">
					{rules.blocked.has(list) && (
						<div
							role="alert"
							className="mb-3 grid justify-items-start gap-2 rounded-lg bg-sunken p-3 t-small text-ink-2"
						>
							<p>
								{refusal ? (
									<Trans>What you changed here isn't saved. {refusal} Change it, or load the saved list.</Trans>
								) : (
									<Trans>
										This list changed somewhere else, so what you changed here isn't saved. It stays on screen until you
										load the saved list.
									</Trans>
								)}
							</p>
							<Button
								variant="secondary"
								size="sm"
								onClick={() => {
									focusNext.current = "add";
									store.discard(list);
								}}
							>
								<Trans>Load the saved list</Trans>
							</Button>
						</div>
					)}
					{listed.length > 0 &&
						(ordered ? (
							// Around the list, not in it: drag and drop adds elements of its own after the rows.
							<DndContext
								{...dndContextProps(false)}
								sensors={sensors}
								collisionDetection={closestCenter}
								onDragEnd={({ active, over }) => move(String(active.id), over ? String(over.id) : undefined)}
							>
								<SortableContext items={rows.map(({ id }) => id)} strategy={verticalListSortingStrategy}>
									{listRows}
								</SortableContext>
							</DndContext>
						) : (
							listRows
						))}
					{listed.length === 0 && (
						<p className="t-small text-ink-3">
							<Trans>None yet.</Trans>
						</p>
					)}
				</div>
				<SheetFooter className="flex-row items-center justify-between gap-3 px-5 sm:flex-nowrap sm:justify-between sm:px-6">
					{editing ? (
						<span className="h-9 pointer-coarse:h-11" />
					) : (
						<SaveStatus state={rules.saveState} onRetry={() => void store.save()} />
					)}
					{!editing &&
						(full ? (
							<p role="status" className="min-w-0 text-end t-small text-ink-2">
								{full}
							</p>
						) : (
							<Button ref={addButton} onClick={() => openRow(null, null, "add")}>
								<Icon name="plus" />
								{addLabel}
							</Button>
						))}
				</SheetFooter>
			</SheetContent>
		</Sheet>
	);
}

type OpenRowProps<T> = EditorProps<T> & { editor: (props: EditorProps<T>) => ReactNode };

function OpenRow<T>({ editor, ...props }: OpenRowProps<T>) {
	return editor(props);
}

type RuleListRowProps = RuleRow & { onEdit: () => void; onRemove: () => void };

/** The row's words, which open it for editing from anywhere on the row. */
function RuleWords({ title, subtitle, code = false, strong = false, onEdit }: Omit<RuleListRowProps, "onRemove">) {
	return (
		<span className="flex min-w-0 flex-1 flex-col gap-px">
			<button
				type="button"
				data-rule-edit
				aria-label={t`Edit ${title}`}
				onClick={onEdit}
				className={cn(
					rowLinkClassName,
					"cursor-pointer text-start text-sm/5 [overflow-wrap:anywhere] whitespace-pre-line text-ink",
					code && "font-mono text-[13px]",
					strong && "font-medium",
				)}
			>
				{title}
			</button>
			{subtitle && <span className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-3">{subtitle}</span>}
		</span>
	);
}

const endClassName = "relative z-10 flex shrink-0 items-center gap-1 pointer-coarse:gap-4";

function RuleListRow({ onRemove, ...words }: RuleListRowProps) {
	const { title } = words;
	return (
		<ListRow role="listitem" interactive>
			<RuleWords {...words} />
			<span className={endClassName}>
				<Icon name="pencil-simple" size={16} className="pointer-events-none text-ink-3" />
				<IconButton icon="trash" size="icon-sm" label={t`Remove ${title}`} onClick={onRemove} className="-me-1" />
			</span>
		</ListRow>
	);
}

type SortableRuleRowProps = RuleListRowProps & {
	id: string;
	/** The rows it can trade places with. */
	before: string | undefined;
	after: string | undefined;
	onMove: (to: string | undefined) => void;
};

/** A row whose place counts: drag its grip, press the arrow keys on it, or use the row's menu. */
function SortableRuleRow({ id, before, after, onMove, onRemove, ...words }: SortableRuleRowProps) {
	const { title } = words;
	const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
		id,
		data: { label: title },
	});
	return (
		<ListRow
			role="listitem"
			interactive
			render={
				<div
					ref={setNodeRef}
					style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.5 : undefined }}
				/>
			}
			leading={
				<button
					{...attributes}
					{...listeners}
					ref={setActivatorNodeRef}
					type="button"
					aria-label={t`Reorder ${title}`}
					aria-keyshortcuts="ArrowUp ArrowDown"
					onKeyDown={(event) => {
						if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
						event.preventDefault();
						event.stopPropagation();
						onMove(event.key === "ArrowUp" ? before : after);
					}}
					className="touch-target relative z-10 cursor-grab touch-none text-ink-3 before:absolute before:-inset-1 active:cursor-grabbing"
				>
					<Icon name="dots-six-vertical" size={16} />
				</button>
			}
		>
			<RuleWords {...words} />
			<span className={endClassName}>
				<Icon name="pencil-simple" size={16} className="pointer-events-none text-ink-3" />
				<DropdownMenu>
					<DropdownMenuTrigger
						render={<IconButton icon="dots-three" size="icon-sm" label={t`More for ${title}`} className="-me-1" />}
					/>
					<DropdownMenuContent align="end" className="w-[200px]">
						<DropdownMenuItem disabled={!before} onClick={() => onMove(before)}>
							<Icon name="arrow-up" />
							<Trans>Move up</Trans>
						</DropdownMenuItem>
						<DropdownMenuItem disabled={!after} onClick={() => onMove(after)}>
							<Icon name="arrow-down" />
							<Trans>Move down</Trans>
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive" onClick={onRemove}>
							<Icon name="trash" />
							<Trans>Remove</Trans>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</span>
		</ListRow>
	);
}
