import type { RuleItem, RuleList } from "./changes";
import type { RuleEditorHandle } from "./rule-editor";
import type { ResumeRulesStore } from "./use-resume-rules";
import type { ReactNode, RefObject } from "react";
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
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
import { addRule, arrangeRules, removeRule, replaceRule, restoreRule } from "./changes";
import { List, ListRow, rowLinkClassName } from "@/components/calm/list-row";
import { dndContextProps } from "@/libs/dnd";

/** How a row reads: its own words, a quiet line under them, and whether the words are a pattern. */
export type RuleRow = { title: string; subtitle?: string; code?: boolean; strong?: boolean };

export type EditorProps<T> = {
	/** The rule being edited, or null for a new one. */
	item: T | null;
	onDone: (item: T) => void;
	onCancel: () => void;
	handle: RefObject<RuleEditorHandle | null>;
};

type RuleSheetProps<K extends RuleList> = {
	list: K;
	store: ResumeRulesStore;
	items: RuleItem<K>[];
	open: boolean;
	onClose: () => void;
	onClosed: (open: boolean) => void;
	title: string;
	description: string;
	addLabel: string;
	/** Why nothing can be added; null while there is room. */
	full: string | null;
	/** What the Undo toast says. */
	removed: string;
	/** The order counts: rows get a grip, and a menu to move them. */
	ordered?: boolean;
	row: (item: RuleItem<K>) => RuleRow;
	editor: (props: EditorProps<RuleItem<K>>) => ReactNode;
};

type Editing<T> = { item: T; key: string; index: number } | "new" | null;

/** Rules have no ids: a row is known by its content, and by its count among rows that say the same. */
const withKeys = <T,>(items: T[]) => {
	const seen = new Map<string, number>();
	return items.map((item) => {
		const content = JSON.stringify(item);
		const count = seen.get(content) ?? 0;
		seen.set(content, count + 1);
		return { item, key: `${content}#${count}` };
	});
};

/** One list of rules: a compact row each, added and edited in place, removed with Undo. Every change saves at once. */
export function RuleSheet<K extends RuleList>({
	list,
	store,
	items,
	open,
	onClose,
	onClosed,
	title,
	description,
	addLabel,
	full,
	removed,
	ordered = false,
	row,
	editor,
}: RuleSheetProps<K>) {
	const [editing, setEditing] = useState<Editing<RuleItem<K>>>(null);
	const [announcement, setAnnouncement] = useState("");
	const handle = useRef<RuleEditorHandle>(null);
	const body = useRef<HTMLDivElement>(null);
	const addButton = useRef<HTMLButtonElement>(null);
	// Where focus goes once the row that held it has changed: a row's place in the list, or Add.
	const focusNext = useRef<number | "add" | HTMLElement | null>(null);
	const phone = useBreakpoint() === "mobile";
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
	const rows = withKeys(items);
	// A row that changed elsewhere while it was open is edited at the end of the list.
	const editingKey = editing && editing !== "new" && rows.some(({ key }) => key === editing.key) ? editing.key : null;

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

	const remove = (item: RuleItem<K>, index: number) => {
		store.change(removeRule(list, item, index));
		focusNext.current = index;
		toast.add({
			description: removed,
			actionProps: {
				children: t`Undo`,
				onClick: () => store.change(restoreRule(list, item, index)),
			},
		});
	};
	const move = (from: number, to: number) => {
		const moving = items[from];
		if (!moving || from === to || to < 0 || to >= items.length) return;
		const label = row(moving).title;
		const position = to + 1;
		const total = items.length;
		if (document.activeElement instanceof HTMLElement && body.current?.contains(document.activeElement))
			focusNext.current = document.activeElement;
		store.change(arrangeRules(list, arrayMove(items, from, to)));
		setAnnouncement(t`${label} moved to position ${position} of ${total}`);
	};

	/** Closes the open row, saving what was done in it. */
	const settle = (current: Exclude<Editing<RuleItem<K>>, null>, next?: RuleItem<K>) => {
		if (next !== undefined)
			store.change(current === "new" ? addRule(list, next) : replaceRule(list, current.item, current.index, next));
		focusNext.current = current === "new" ? "add" : current.index;
		setEditing(null);
	};
	const openRow = editing && (
		<OpenRow
			editor={editor}
			item={editing === "new" ? null : editing.item}
			handle={handle}
			onDone={(next) => settle(editing, next)}
			onCancel={() => settle(editing)}
		/>
	);

	const listed = rows.map(({ item, key }, index) => {
		if (editingKey === key) return <div key={key}>{openRow}</div>;
		const shown = row(item);
		const props: RuleListRowProps = {
			...shown,
			onEdit: () => {
				// Opening another row is leaving the open one: it saves, or stays open with what's wrong.
				if (handle.current && !handle.current.done()) return;
				setEditing({ item, key, index });
			},
			onRemove: () => remove(item, index),
		};
		return ordered ? (
			<SortableRuleRow key={key} id={key} index={index} total={items.length} onMove={move} {...props} />
		) : (
			<RuleListRow key={key} {...props} />
		);
	});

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
					{listed.length > 0 && (
						<List tight role="list" aria-label={title}>
							{ordered ? (
								<DndContext
									{...dndContextProps(false)}
									sensors={sensors}
									collisionDetection={closestCenter}
									onDragEnd={({ active, over }) => {
										if (!over) return;
										const place = (id: string | number) => rows.findIndex(({ key }) => key === id);
										move(place(active.id), place(over.id));
									}}
								>
									<SortableContext items={rows.map(({ key }) => key)} strategy={verticalListSortingStrategy}>
										{listed}
									</SortableContext>
								</DndContext>
							) : (
								listed
							)}
						</List>
					)}
					{editingKey === null && openRow}
					{listed.length === 0 && !editing && (
						<p className="t-small text-ink-3">
							<Trans>None yet.</Trans>
						</p>
					)}
				</div>
				<SheetFooter className="flex-row items-center justify-between gap-3 px-5 sm:flex-nowrap sm:justify-between sm:px-6">
					{editing ? (
						<span className="h-9 pointer-coarse:h-11" />
					) : (
						<SaveStatus state={store.saveState} onRetry={store.retry} />
					)}
					{!editing &&
						(full ? (
							<p role="status" className="min-w-0 text-end t-small text-ink-2">
								{full}
							</p>
						) : (
							<Button ref={addButton} onClick={() => setEditing("new")}>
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
	index: number;
	total: number;
	onMove: (from: number, to: number) => void;
};

/** A row whose place counts: drag its grip, press the arrow keys on it, or use the row's menu. */
function SortableRuleRow({ id, index, total, onMove, onRemove, ...words }: SortableRuleRowProps) {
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
						onMove(index, index + (event.key === "ArrowUp" ? -1 : 1));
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
						<DropdownMenuItem disabled={index === 0} onClick={() => onMove(index, index - 1)}>
							<Icon name="arrow-up" />
							<Trans>Move up</Trans>
						</DropdownMenuItem>
						<DropdownMenuItem disabled={index === total - 1} onClick={() => onMove(index, index + 1)}>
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
