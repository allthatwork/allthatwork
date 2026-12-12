import type { DragEndEvent } from "@dnd-kit/core";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import type { ReactNode } from "react";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import {
	arrayMove,
	SortableContext,
	sortableKeyboardCoordinates,
	useSortable,
	verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { APPLICATION_VIEW_NAME_MAX, APPLICATION_VIEWS_MAX } from "@reactive-resume/schema/applications/views";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Input } from "@reactive-resume/ui/components/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@reactive-resume/ui/components/sheet";
import { cn } from "@reactive-resume/utils/style";

type ManageViewsSheetProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	phone: boolean;
	views: readonly ApplicationView[];
	countOf: (view: ApplicationView) => number;
	onReorder: (ids: string[]) => void;
	onRename: (view: ApplicationView, name: string) => Promise<boolean>;
	onToggleDefault: (view: ApplicationView) => void;
	onDelete: (view: ApplicationView) => void;
	pinned: readonly string[];
	pinsUnsaved: boolean;
	onTogglePin: (view: ApplicationView) => void;
};

export function ManageViewsSheet({
	open,
	onOpenChange,
	phone,
	views,
	countOf,
	onReorder,
	pinned,
	pinsUnsaved,
	...row
}: ManageViewsSheetProps) {
	const [renaming, setRenaming] = useState<string | null>(null);
	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	);
	const ids = views.map((view) => view.id);

	const onDragEnd = ({ active, over }: DragEndEvent) => {
		if (!over || active.id === over.id) return;
		const from = ids.indexOf(String(active.id));
		const to = ids.indexOf(String(over.id));
		if (from < 0 || to < 0) return;
		onReorder(arrayMove(ids, from, to));
	};
	const count = views.length;

	return (
		<Sheet
			open={open}
			onOpenChange={(next) => {
				if (!next) setRenaming(null);
				onOpenChange(next);
			}}
		>
			<SheetContent closeLabel={t`Close`} side={phone ? "bottom" : "right"} className="gap-0 sm:max-w-[440px]">
				<SheetHeader className={cn(phone && "ps-5 pt-2")}>
					<SheetTitle>
						<Trans>Views</Trans>
					</SheetTitle>
					<SheetDescription>
						<Trans>Drag to reorder. The star marks the view a new tab opens with.</Trans>{" "}
						<Trans>Pin a view on this device to keep it above the results.</Trans>
					</SheetDescription>
					{pinsUnsaved && (
						<p role="status" className="text-[13px]/[18px] text-warn-text">
							<Trans>This browser couldn't save your pins, so they last until you leave the page.</Trans>
						</p>
					)}
				</SheetHeader>
				<div className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto", phone ? "px-5" : "px-6")}>
					{count === 0 ? (
						<p className="text-[13px]/[18px] text-ink-3">
							<Trans>No views yet.</Trans>
						</p>
					) : (
						<DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
							<SortableContext items={ids} strategy={verticalListSortingStrategy}>
								{views.map((view) => (
									<ManageRow
										key={view.id}
										view={view}
										count={countOf(view)}
										pinned={pinned.includes(view.id)}
										renaming={renaming === view.id}
										onStartRename={() => setRenaming(view.id)}
										onStopRename={() => setRenaming(null)}
										{...row}
									/>
								))}
							</SortableContext>
						</DndContext>
					)}
				</div>
				<p
					className={cn(
						"mt-auto border-t border-line pt-4 text-[13px]/[18px] text-ink-3",
						phone ? "px-5 pb-[calc(16px+env(safe-area-inset-bottom))]" : "px-6 pb-4",
					)}
				>
					<Trans>
						{count} of {APPLICATION_VIEWS_MAX} views. Names up to {APPLICATION_VIEW_NAME_MAX} characters.
					</Trans>
				</p>
			</SheetContent>
		</Sheet>
	);
}

type ManageRowProps = Pick<ManageViewsSheetProps, "onRename" | "onToggleDefault" | "onDelete" | "onTogglePin"> & {
	view: ApplicationView;
	count: number;
	pinned: boolean;
	renaming: boolean;
	onStartRename: () => void;
	onStopRename: () => void;
};

function ManageRow({
	view,
	count,
	pinned,
	renaming,
	onStartRename,
	onStopRename,
	onRename,
	onToggleDefault,
	onDelete,
	onTogglePin,
}: ManageRowProps) {
	const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
		id: view.id,
		disabled: renaming,
	});
	const name = view.name;

	return (
		<div
			ref={setNodeRef}
			style={{ transform: CSS.Translate.toString(transform), transition }}
			className={cn(
				"flex min-h-11 items-center gap-2 border-t border-line first:border-t-0",
				isDragging && "relative z-10 rounded-md border-transparent bg-raised shadow-e2",
			)}
		>
			<button
				type="button"
				ref={setActivatorNodeRef}
				{...attributes}
				{...listeners}
				aria-label={t`Move ${name}`}
				className="-ms-1 grid shrink-0 cursor-grab touch-none place-items-center rounded-xs py-0.5 text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing"
			>
				<Icon name="dots-six-vertical" size={14} />
			</button>
			{renaming ? (
				<RenameField view={view} onRename={onRename} onDone={onStopRename} />
			) : (
				<>
					<span className="min-w-0 py-2 text-sm/5 font-medium break-words">{name}</span>
					<span className="ms-auto shrink-0 pe-1.5 font-mono text-xs text-ink-3 tabular-nums">{count}</span>
				</>
			)}
			<button
				type="button"
				aria-label={pinned ? t`Unpin ${name}` : t`Pin ${name}`}
				onClick={() => onTogglePin(view)}
				className={cn(
					"touch-target relative inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent",
					pinned ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover hover:text-ink",
				)}
			>
				<Icon name="bookmark-simple" filled={pinned} size={14} />
				{pinned ? <Trans>Unpin</Trans> : <Trans>Pin</Trans>}
			</button>
			<RowButton label={t`Rename`} onClick={onStartRename}>
				<Icon name="pencil-simple" size={15} />
			</RowButton>
			<RowButton
				label={
					view.isDefault ? t`A new tab opens with this view. Click to clear.` : t`Open Applications with this view`
				}
				pressed={view.isDefault}
				onClick={() => onToggleDefault(view)}
				className={cn(view.isDefault && "text-warn-text hover:text-warn-text")}
			>
				<Icon name="star" filled={view.isDefault} size={16} />
			</RowButton>
			<RowButton label={t`Delete`} onClick={() => onDelete(view)}>
				<Icon name="trash" size={15} />
			</RowButton>
		</div>
	);
}

type RowButtonProps = {
	label: string;
	pressed?: boolean;
	onClick: () => void;
	className?: string;
	children: ReactNode;
};

function RowButton({ label, pressed, onClick, className, children }: RowButtonProps) {
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			aria-pressed={pressed}
			onClick={onClick}
			className={cn(
				"touch-target relative grid size-7 shrink-0 place-items-center rounded-sm text-ink-3 transition-colors outline-none hover:bg-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent",
				className,
			)}
		>
			{children}
		</button>
	);
}

type RenameFieldProps = {
	view: ApplicationView;
	onRename: ManageViewsSheetProps["onRename"];
	onDone: () => void;
};

function RenameField({ view, onRename, onDone }: RenameFieldProps) {
	const [value, setValue] = useState(view.name);
	const settled = useRef(false);

	const save = async () => {
		if (settled.current) return;
		const name = value.trim();
		settled.current = true;
		if (!name || name === view.name) return onDone();
		const ok = await onRename(view, name);
		if (ok) onDone();
		else settled.current = false;
	};

	return (
		<Input
			autoFocus
			aria-label={t`Name`}
			maxLength={APPLICATION_VIEW_NAME_MAX}
			value={value}
			className="h-8 min-w-0 flex-1"
			onFocus={(event) => event.currentTarget.select()}
			onChange={(event) => setValue(event.target.value)}
			onBlur={() => void save()}
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					void save();
				}
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					settled.current = true;
					onDone();
				}
			}}
		/>
	);
}
