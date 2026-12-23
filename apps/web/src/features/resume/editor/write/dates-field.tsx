import type { MonthYearSettings } from "@/components/input/month-year-input";
import type { ResumeDates } from "@reactive-resume/schema/resume/dates";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useId, useState } from "react";
import {
	endsBeforeStart,
	formatResumeDates,
	getPresentLabel,
	hasUnreadableDateText,
	readLegacyDates,
} from "@reactive-resume/schema/resume/dates";
import { Checkbox } from "@reactive-resume/ui/components/checkbox";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Input } from "@reactive-resume/ui/components/input";
import { cn } from "@reactive-resume/utils/style";
import { MonthYearInput } from "@/components/input/month-year-input";

type DatesFieldProps = MonthYearSettings & {
	dates: ResumeDates;
	/** Awards, certifications and publications have one date. */
	single?: boolean | undefined;
	/** Education: an end date still to come can print as "Expected May 2027". */
	expectable?: boolean | undefined;
	onChange: (dates: ResumeDates) => void;
	className?: string;
};

/** Preset date fields or verbatim custom text, using the existing raw date representation. */
export function DatesField({
	dates,
	single = false,
	expectable = false,
	locale,
	format,
	onChange,
	className,
}: DatesFieldProps) {
	const id = useId();
	const [invalid, setInvalid] = useState<Record<"start" | "end", string | null>>({ start: null, end: null });
	const current: ResumeDates = {
		start: dates.start,
		end: dates.end,
		present: dates.present,
		...(dates.expected ? { expected: true } : {}),
	};
	const reversed = !single && !dates.present && dates.start && dates.end && endsBeforeStart(dates.start, dates.end);
	const custom = dates.raw !== undefined;
	const preset = formatResumeDates(current, { locale, format });
	const parsed = custom && dates.raw !== preset ? readLegacyDates(dates.raw ?? "", { locale, single }) : current;
	const canUseFields = parsed.raw === undefined;
	const unreadable = hasUnreadableDateText(dates);
	const invalidText = !custom ? invalid.start || (!dates.present ? invalid.end : null) : null;

	const setInvalidFor = (part: "start" | "end") => (value: string | null) =>
		setInvalid((state) => (state[part] === value ? state : { ...state, [part]: value }));

	const customToggle = (
		// oxlint-disable-next-line jsx-a11y/label-has-associated-control -- Base UI Checkbox is the wrapped control.
		<label className="flex cursor-pointer items-center gap-2">
			<Checkbox
				className="size-4"
				checked={custom}
				disabled={custom && !canUseFields}
				aria-describedby={`${id}-note`}
				onCheckedChange={(checked) => {
					setInvalid({ start: null, end: null });
					onChange(checked ? { ...current, raw: preset } : parsed);
				}}
			/>
			<Trans>Custom text</Trans>
		</label>
	);

	return (
		<fieldset className={cn("grid min-w-0 gap-1.5", className)} aria-describedby={`${id}-note`}>
			<legend className="mb-1.5 flex w-full items-center justify-between gap-2 text-[13px]/[18px] font-medium text-ink-2">
				{single ? <Trans>Date</Trans> : <Trans>Dates</Trans>}
				{single && customToggle}
			</legend>

			{custom ? (
				<Input
					aria-label={single ? t`Date` : t`Dates`}
					aria-describedby={`${id}-note`}
					value={dates.raw}
					onChange={(event) => {
						const raw = event.target.value;
						onChange({ ...readLegacyDates(raw, { locale, single }), raw });
					}}
				/>
			) : (
				<div className="flex items-center gap-2">
					<MonthYearInput
						label={single ? t`Date` : t`Start`}
						value={dates.start}
						locale={locale}
						format={format}
						onCommit={(start) => onChange({ ...current, start })}
						onInvalid={setInvalidFor("start")}
						error={!!invalid.start}
						noteId={`${id}-note`}
					/>

					{!single && (
						<>
							<span aria-hidden="true" className="text-ink-3">
								–
							</span>
							<MonthYearInput
								label={t`End`}
								value={dates.end}
								locale={locale}
								format={format}
								disabled={dates.present}
								placeholderValue={dates.present ? getPresentLabel(locale) : undefined}
								onCommit={(end) => onChange({ ...current, end })}
								onInvalid={setInvalidFor("end")}
								error={!!invalid.end}
								noteId={`${id}-note`}
							/>
						</>
					)}
				</div>
			)}

			<div id={`${id}-note`} className="empty:hidden">
				{unreadable && (
					<p className="text-xs leading-4 text-warn-text">
						<Trans>Saved as written. Automated date checks and sorting are unavailable for this text.</Trans>
					</p>
				)}
				{custom && !canUseFields && (
					<p className="text-xs leading-4 text-ink-2">
						<Trans>Enter a readable date or clear the text to use date fields.</Trans>
					</p>
				)}
				{invalidText ? (
					<p className="flex items-start gap-1 text-xs leading-4 text-danger-text">
						<Icon name="warning-circle" size={16} className="shrink-0" />
						<span>
							<Trans>
								“{invalidText}” isn't saved. Use a month and year, like Mar 2025, or just a year. To print other
								wording, turn on Custom text.
							</Trans>
						</span>
					</p>
				) : reversed ? (
					<p className="flex items-start gap-1 text-xs leading-4 text-warn-text">
						<Icon name="warning" size={16} className="shrink-0" />
						<Trans>The end date is before the start date. Check both dates.</Trans>
					</p>
				) : null}
			</div>
			{/* A single date keeps Custom text beside its label, so it has no row of options. */}
			{!single && (
				<div className="flex min-h-5 flex-wrap items-center gap-x-4 gap-y-1 text-[13px]/[18px] text-ink-2">
					{!custom && (
						<>
							{/* oxlint-disable-next-line jsx-a11y/label-has-associated-control -- Base UI Checkbox is the wrapped control. */}
							<label className="flex cursor-pointer items-center gap-2">
								<Checkbox
									className="size-4"
									checked={dates.present}
									onCheckedChange={(present) => {
										const { expected: _expected, ...rest } = current;
										onChange({ ...rest, present, end: dates.end });
									}}
								/>
								<Trans>Present</Trans>
							</label>
							{expectable && !dates.present && (
								// oxlint-disable-next-line jsx-a11y/label-has-associated-control -- Base UI Checkbox is the wrapped control.
								<label className="flex cursor-pointer items-center gap-2">
									<Checkbox
										className="size-4"
										checked={dates.expected === true}
										onCheckedChange={(expected) => {
											const { expected: _expected, ...rest } = current;
											onChange(expected ? { ...rest, expected: true } : rest);
										}}
									/>
									<Trans>Expected</Trans>
								</label>
							)}
						</>
					)}
					{customToggle}
				</div>
			)}
		</fieldset>
	);
}
