import type { ReactNode, RefObject } from "react";
import { Trans } from "@lingui/react/macro";
import { useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";

/** What a draft comes to: the rule to save, or a message for each field that needs another value. */
export type Reading<T, D> = { item: T } | { errors: Partial<Record<keyof D, string>> };

/** What the sheet presses for the user. Done is false when the row has to stay open, with the reason on screen. */
export type RuleEditorHandle = { done: () => boolean; cancel: () => void };

export type EditorProps<T> = {
	/** The rule being edited, or null for a new one. */
	item: T | null;
	/** The list changed somewhere else, so the row that was opened isn't there to save to. */
	detached: boolean;
	/** Saves the rule, or says why it can't. */
	onDone: (item: T) => string | null;
	onCancel: () => void;
	handle: RefObject<RuleEditorHandle | null>;
};

type RuleEditorProps<T, D> = Omit<EditorProps<T>, "item"> & {
	label: string;
	initial: D;
	read: (draft: D) => Reading<T, D>;
	children: (draft: D, change: (patch: Partial<D>) => void, errors: Partial<Record<keyof D, string>>) => ReactNode;
};

/**
 * One rule being added or edited, in its own place in the list. Done and Enter save it, and a refused value shows why
 * at its field and saves nothing. When its list reloads, what was typed stays, and only Add as new saves it.
 */
export function RuleEditor<T, D extends object>({
	label,
	initial,
	read,
	detached,
	onDone,
	onCancel,
	handle,
	children,
}: RuleEditorProps<T, D>) {
	const form = useRef<HTMLFormElement>(null);
	const [start] = useState(initial);
	const [draft, setDraft] = useState(start);
	const [errors, setErrors] = useState<Partial<Record<keyof D, string>>>({});
	const [refusal, setRefusal] = useState<string | null>(null);

	const done = (pressed = false) => {
		const asNew = detached && pressed;
		if (!asNew && JSON.stringify(draft) === JSON.stringify(start)) {
			onCancel();
			return true;
		}
		if (detached && !asNew) return false;
		const reading = read(draft);
		if ("errors" in reading) {
			setErrors(reading.errors);
			return false;
		}
		const refused = onDone(reading.item);
		setRefusal(refused);
		return refused === null;
	};
	useImperativeHandle(handle, () => ({ done, cancel: onCancel }));

	useEffect(() => {
		form.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
	}, []);
	useEffect(() => {
		form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
	}, [errors]);

	return (
		<form
			ref={form}
			noValidate
			aria-label={label}
			className="my-3 grid gap-3.5 rounded-lg bg-sunken p-4"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				done(true);
			}}
		>
			{detached && (
				<p role="alert" className="t-small text-warn-text">
					<Trans>
						This list changed somewhere else while the row was open, so the row can't be saved. Add what's here as a new
						one, or cancel.
					</Trans>
				</p>
			)}
			{children(
				draft,
				(patch) => {
					setDraft((current) => ({ ...current, ...patch }));
					setErrors({});
					setRefusal(null);
				},
				errors,
			)}
			{refusal && (
				<p role="alert" className="text-xs/4 text-danger-text">
					{refusal}
				</p>
			)}
			<div className="flex items-center justify-end gap-2">
				<Button variant="ghost" onClick={onCancel}>
					<Trans>Cancel</Trans>
				</Button>
				<Button type="submit">{detached ? <Trans>Add as new</Trans> : <Trans>Done</Trans>}</Button>
			</div>
		</form>
	);
}
