import type { DateFormat, YearMonth } from "@reactive-resume/schema/resume/dates";
import { t } from "@lingui/core/macro";
import { useState } from "react";
import { formatEditableYearMonth, formatYearMonth, toYearMonth } from "@reactive-resume/schema/resume/dates";
import { readSingleDate } from "@reactive-resume/schema/resume/period";
import { Icon } from "@reactive-resume/ui/components/icon";
import { inputBaseClassName } from "@reactive-resume/ui/components/input";
import { cn } from "@reactive-resume/utils/style";

export type MonthYearSettings = { locale: string; format?: DateFormat | undefined };

/** What someone typed as a date: a year-month, null when cleared, or undefined when it can't be read. */
function readTypedDate(text: string, locale: string): YearMonth | null | undefined {
	const value = text.trim();
	if (!value) return null;
	const reading = readSingleDate(value, locale);
	return reading ? toYearMonth(reading.endpoint) : undefined;
}

type MonthYearInputProps = MonthYearSettings & {
	id?: string;
	label: string;
	value: YearMonth | null;
	disabled?: boolean;
	/** Shown instead of the value, e.g. "Present" while the entry is ongoing. */
	placeholderValue?: string | undefined;
	onCommit: (value: YearMonth | null) => void;
	onInvalid: (invalid: string | null) => void;
	error?: boolean;
	noteId: string;
	/** In a form with plain fields: no calendar icon, and their height on touch screens. */
	plain?: boolean;
};

/**
 * One date, typed the way people write it ("Mar 2022", "03/2022", "2022-03" or just "2022"). A readable value
 * saves as you type; on blur the field shows it in the chosen date format. While focused it shows text it can read
 * back, so editing a printed date in any locale saves.
 */
export function MonthYearInput({
	id,
	label,
	value,
	locale,
	format,
	disabled,
	placeholderValue,
	onCommit,
	onInvalid,
	error,
	noteId,
	plain = false,
}: MonthYearInputProps) {
	const [typed, setTyped] = useState<string | null>(null);
	const [focused, setFocused] = useState(false);
	const formatValue = focused ? formatEditableYearMonth : formatYearMonth;
	const formatted = value ? formatValue(value, { locale, format }) : "";

	return (
		<div className="relative min-w-0 flex-1">
			{!plain && (
				<Icon
					name="calendar-dots"
					size={18}
					className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-ink-3"
				/>
			)}
			<input
				id={id}
				type="text"
				inputMode="text"
				autoComplete="off"
				aria-label={label}
				disabled={disabled}
				aria-invalid={error || undefined}
				aria-describedby={noteId}
				placeholder={t`Mar 2022`}
				value={placeholderValue ?? typed ?? formatted}
				className={cn(
					inputBaseClassName,
					"h-10 disabled:bg-sunken disabled:text-ink-2 disabled:opacity-100",
					plain ? "px-[11px] pointer-coarse:h-11" : "ps-9",
				)}
				onChange={(event) => {
					setTyped(event.target.value);
					const next = readTypedDate(event.target.value, locale);
					onInvalid(next === undefined ? event.target.value : null);
					if (next !== undefined && next !== value) onCommit(next);
				}}
				onFocus={() => setFocused(true)}
				onBlur={() => {
					setFocused(false);
					if (typed === null) return;
					const next = readTypedDate(typed, locale);
					onInvalid(next === undefined ? typed : null);
					if (next !== undefined) setTyped(null);
				}}
			/>
		</div>
	);
}
