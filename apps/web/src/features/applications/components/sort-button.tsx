import type { ApplicationSort, ApplicationSortKey } from "@reactive-resume/schema/applications/filters";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { APPLICATION_SORT_KEYS, defaultSortDirection } from "@reactive-resume/schema/applications/filters";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { menuLabelClassName, menuSeparatorClassName } from "@reactive-resume/ui/components/menu-styles";
import { Popover, PopoverContent, PopoverTrigger } from "@reactive-resume/ui/components/popover";
import { RadioGroup, RadioGroupItem } from "@reactive-resume/ui/components/radio-group";
import { SegmentedControl, SegmentedControlItem } from "@reactive-resume/ui/components/segmented-control";
import { Sheet, SheetContent, SheetTitle } from "@reactive-resume/ui/components/sheet";
import { cn } from "@reactive-resume/utils/style";
import { getDirectionOptions, getSortLabel } from "../sort";
import { phoneSheetFooterClassName, phoneSheetHeaderClassName } from "./phone-sheet";

type SortButtonProps = {
	sort: ApplicationSort;
	onChange: (sort: ApplicationSort) => void;
	/** Says the order holds within each stage; off where one list runs across stages (Split). */
	grouped?: boolean;
};

/**
 * The direction as a glyph: largest or newest first shows the long bar on top and the arrow down. Phosphor names that
 * glyph "sort-ascending" (and the other one "sort-descending"), so the names look swapped here.
 */
const directionIcon = (dir: ApplicationSort["dir"]) => (dir === "desc" ? "sort-ascending" : "sort-descending");

const pick = (sort: ApplicationSort, key: ApplicationSortKey): ApplicationSort => ({
	sort: key,
	dir: key === sort.sort ? sort.dir : defaultSortDirection(key),
});

type SortChoicesProps = SortButtonProps & { large?: boolean };

function SortChoices({ sort, onChange, large = false }: SortChoicesProps) {
	return (
		<>
			<RadioGroup
				aria-label={t`Sort by`}
				value={sort.sort}
				onValueChange={(value) => onChange(pick(sort, value as ApplicationSortKey))}
				className="gap-0"
			>
				{APPLICATION_SORT_KEYS.map((key) => (
					// oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the radio inside the label is the control
					<label
						key={key}
						className={cn(
							"flex cursor-pointer items-center gap-2.5 rounded-sm px-2.5 transition-colors hover:bg-hover",
							large ? "min-h-11 text-[15px]" : "min-h-9",
						)}
					>
						<RadioGroupItem value={key} />
						{getSortLabel(key)}
					</label>
				))}
			</RadioGroup>
			<div className={menuSeparatorClassName} />
			<SegmentedControl
				aria-label={t`Direction`}
				value={sort.dir}
				onValueChange={(value) => onChange({ ...sort, dir: value as ApplicationSort["dir"] })}
				className="flex w-full"
			>
				{getDirectionOptions(sort.sort).map((option) => (
					<SegmentedControlItem key={option.dir} value={option.dir}>
						{option.label}
					</SegmentedControlItem>
				))}
			</SegmentedControl>
		</>
	);
}

export function SortButton({ sort, onChange, grouped = true }: SortButtonProps) {
	const label = getSortLabel(sort.sort);
	return (
		<Popover>
			<PopoverTrigger render={<Button variant="ghost" className="shrink-0 gap-1.5 px-2.5" />}>
				<Icon name={directionIcon(sort.dir)} size={18} />
				<Trans>Sort: {label}</Trans>
				<Icon name="caret-down" size={14} className="text-ink-3" />
			</PopoverTrigger>
			<PopoverContent align="end" sideOffset={6} className="w-[250px] gap-0 p-1">
				<div className={cn(menuLabelClassName, "flex items-baseline justify-between gap-2")}>
					<Trans>Sort by</Trans>
					{grouped && (
						<span className="font-normal">
							<Trans>in each stage</Trans>
						</span>
					)}
				</div>
				<SortChoices sort={sort} onChange={onChange} />
			</PopoverContent>
		</Popover>
	);
}

export function PhoneSortButton({ sort, onChange, grouped = true }: SortButtonProps) {
	const [open, setOpen] = useState(false);
	const label = getSortLabel(sort.sort);
	return (
		<>
			<Button
				size="icon"
				variant="secondary"
				aria-label={t`Sort: ${label}`}
				onClick={() => setOpen(true)}
				className="shrink-0"
			>
				<Icon name={directionIcon(sort.dir)} size={18} />
			</Button>
			<Sheet open={open} onOpenChange={setOpen}>
				<SheetContent side="bottom" showCloseButton={false} className="gap-0">
					<div className={phoneSheetHeaderClassName}>
						<SheetTitle>
							<Trans>Sort</Trans>
						</SheetTitle>
						{grouped && (
							<span className="text-[13px] text-ink-3">
								<Trans>in each stage</Trans>
							</span>
						)}
					</div>
					<div className="px-2.5 pb-2">
						<SortChoices sort={sort} onChange={onChange} large />
					</div>
					<div className={phoneSheetFooterClassName}>
						<Button size="lg" className="w-full" onClick={() => setOpen(false)}>
							<Trans>Done</Trans>
						</Button>
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
}
