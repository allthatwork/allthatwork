import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { useRef } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@reactive-resume/ui/components/popover";
import { cn } from "@reactive-resume/utils/style";
import { INITIAL_FOCUS_ATTRIBUTE } from "./number-filter-field";

type FilterButtonProps = {
	label: string;
	value: string | null;
	active: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onClear: () => void;
	popoverClassName?: string | undefined;
	children: ReactNode;
};

export function FilterButton({
	label,
	value,
	active,
	open,
	onOpenChange,
	onClear,
	popoverClassName,
	children,
}: FilterButtonProps) {
	const focusTarget = useRef<HTMLDivElement>(null);
	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<span
				data-slot="chip"
				className={cn(
					"inline-flex h-7 shrink-0 items-center rounded-sm text-[13px]/[18px] font-medium whitespace-nowrap transition-colors duration-quick",
					active
						? "bg-accent-soft text-accent-text"
						: "text-ink-2 shadow-[inset_0_0_0_1px_var(--line-2)] hover:bg-hover hover:text-ink",
					open && !active && "bg-hover text-ink",
				)}
			>
				<PopoverTrigger
					className={cn(
						"touch-target relative inline-flex h-full items-center gap-1 rounded-sm ps-2.5 outline-none focus-visible:ring-2 focus-visible:ring-accent",
						active ? "pe-1" : "pe-2",
					)}
				>
					<span>
						{value === null ? label : `${label}: `}
						{value !== null && <span className={cn(active && "font-semibold")}>{value}</span>}
					</span>
					{!active && <Icon name="caret-down" size={14} className="text-ink-3" />}
				</PopoverTrigger>
				{active && (
					<button
						type="button"
						aria-label={t`Clear ${label}`}
						onClick={onClear}
						className="touch-target relative me-1.5 grid size-[18px] place-items-center rounded-xs text-accent-text transition-colors hover:bg-hover"
					>
						<Icon name="x" size={14} />
					</button>
				)}
			</span>
			<PopoverContent
				align="start"
				sideOffset={6}
				initialFocus={() => focusTarget.current?.querySelector<HTMLElement>(`[${INITIAL_FOCUS_ATTRIBUTE}]`) ?? true}
				ref={focusTarget}
				className={cn("w-[284px] gap-0 p-1", popoverClassName)}
			>
				{children}
			</PopoverContent>
		</Popover>
	);
}
