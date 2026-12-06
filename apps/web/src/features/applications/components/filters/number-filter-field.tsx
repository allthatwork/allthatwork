import type { NumberFilterKind } from "../../filter";
import type { KeyboardEvent } from "react";
import { t } from "@lingui/core/macro";
import { useRef, useState } from "react";
import { Input } from "@reactive-resume/ui/components/input";
import { cn } from "@reactive-resume/utils/style";
import { numberFieldText, steppedNumberValue, typedNumberValue } from "../../filter";

export const INITIAL_FOCUS_ATTRIBUTE = "data-initial-focus";

type NumberFilterFieldProps = {
	value: string;
	kind: NumberFilterKind;
	label: string;
	onChange: (value: string, replace: boolean) => void;
	onDone?: () => void;
	initialFocus?: boolean;
	className?: string;
};

export function NumberFilterField({
	value,
	kind,
	label,
	onChange,
	onDone,
	initialFocus,
	className,
}: NumberFilterFieldProps) {
	const shown = numberFieldText(value);
	const [text, setText] = useState(shown);
	const [prevShown, setPrevShown] = useState(shown);
	const [sent, setSent] = useState<readonly string[]>([]);
	if (shown !== prevShown) {
		setPrevShown(shown);
		if (!sent.includes(shown)) setText(shown);
	}
	const changed = useRef(false);

	const apply = (next: string) => {
		const nextText = numberFieldText(next);
		setText(nextText);
		if (next === value) return;
		setSent((current) => [...current, nextText]);
		onChange(next, changed.current);
		changed.current = true;
	};

	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "ArrowUp" || event.key === "ArrowDown") {
			event.preventDefault();
			const delta = (event.shiftKey ? 5 : 1) * (event.key === "ArrowUp" ? 1 : -1);
			apply(steppedNumberValue(value, kind, delta));
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (onDone) onDone();
			else event.currentTarget.blur();
		}
	};

	return (
		<Input
			type="text"
			inputMode="numeric"
			pattern="[0-9]*"
			maxLength={3}
			autoComplete="off"
			aria-label={label}
			placeholder={t`any`}
			value={text}
			onFocus={() => {
				changed.current = false;
				setSent([]);
			}}
			onBlur={() => setSent([])}
			onChange={(event) => apply(typedNumberValue(event.target.value, kind))}
			onKeyDown={onKeyDown}
			{...(initialFocus ? { [INITIAL_FOCUS_ATTRIBUTE]: "" } : {})}
			className={cn(
				"h-8 w-[52px] rounded-sm px-1 text-center text-sm tabular-nums",
				text !== "" && "font-semibold",
				className,
			)}
		/>
	);
}
