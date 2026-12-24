import type { RuleSetting } from "./rules-store";
import type { ResumeRules } from "./use-resume-rules";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useId, useLayoutEffect, useRef } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Label } from "@reactive-resume/ui/components/label";
import { cn } from "@reactive-resume/utils/style";
import { getReadableErrorMessage } from "@/libs/error-message";

/** Runs when the page is left with the field or row still open, which gives no blur. */
export function useOnLeave(leave: () => unknown) {
	const latest = useRef(leave);
	useLayoutEffect(() => {
		latest.current = leave;
	});
	// A layout effect: it runs before what's inside is taken apart.
	useLayoutEffect(() => () => void latest.current(), []);
}

type NotSavedProps = { rules: ResumeRules; setting: RuleSetting };

/** Under a setting whose edit isn't sent: it changed somewhere else too, or the server refused it. */
export function NotSaved({ rules, setting }: NotSavedProps) {
	if (!rules.blocked.has(setting)) return null;
	const reason = rules.blocked.get(setting);
	return (
		<p role="alert" className="t-small text-warn-text">
			{reason ? (
				getReadableErrorMessage(reason, t`The server didn't take this value.`)
			) : (
				<Trans>This changed somewhere else, so yours isn't saved.</Trans>
			)}{" "}
			<button
				type="button"
				onClick={() => rules.store.discard(setting)}
				className="rounded-xs font-medium text-accent-text hover:underline"
			>
				<Trans>Use the saved value</Trans>
			</button>
		</p>
	);
}

type ControlProps = { id: string; "aria-describedby": string | undefined; "aria-invalid": true | undefined };

type RuleFieldProps = {
	label: string;
	optional?: boolean;
	hint?: ReactNode;
	/** Why the value was refused; shown in place of the hint. */
	error?: string | null | undefined;
	children: (control: ControlProps) => ReactNode;
};

/** A label over its control, with a hint or the reason its value was refused under it. */
export function RuleField({ label, optional = false, hint, error, children }: RuleFieldProps) {
	const id = useId();
	const noteId = `${id}-note`;
	return (
		<div className="grid content-start gap-1.5">
			<Label htmlFor={id} className="gap-1">
				{label}
				{optional && (
					<span className="font-normal text-ink-3">
						<Trans>(optional)</Trans>
					</span>
				)}
			</Label>
			{children({
				id,
				"aria-describedby": error || hint ? noteId : undefined,
				"aria-invalid": error ? true : undefined,
			})}
			{error ? (
				<p id={noteId} role="alert" className="flex items-start gap-1 text-xs/4 text-danger-text">
					<Icon name="warning-circle" size={15} className="shrink-0" />
					<span>{error}</span>
				</p>
			) : hint ? (
				<p id={noteId} className="t-small text-ink-3">
					{hint}
				</p>
			) : null}
		</div>
	);
}

type NumberBoxProps = ControlProps & {
	unit: string;
	placeholder?: string;
	value: string;
	/** `readable` is false for characters that aren't a number, which the browser gives as an empty value. */
	onChange: (value: string, readable: boolean) => void;
	onBlur?: () => void;
};

/** A number with its unit in one box, as Travel and Notice period have it. */
export function NumberBox({ unit, value, onChange, ...control }: NumberBoxProps) {
	return (
		<span
			className={cn(
				"flex h-10 items-center gap-2 rounded-md border bg-raised px-[11px] transition-[border-color,box-shadow] duration-quick pointer-coarse:h-11",
				control["aria-invalid"]
					? "border-danger shadow-[0_0_0_3px_var(--danger-soft)]"
					: "border-control-border focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-soft)]",
			)}
		>
			<input
				{...control}
				type="number"
				inputMode="numeric"
				value={value}
				onChange={(event) => onChange(event.target.value, !event.target.validity.badInput)}
				className="w-full min-w-0 flex-1 [appearance:textfield] bg-transparent text-sm outline-none placeholder:text-ink-3 focus-visible:outline-none [&::-webkit-inner-spin-button]:appearance-none"
			/>
			<span className="shrink-0 text-sm text-ink-3">{unit}</span>
		</span>
	);
}
