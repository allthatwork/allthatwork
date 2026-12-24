import type { ReactNode, RefObject } from "react";
import { Trans } from "@lingui/react/macro";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { sameRule } from "./changes";

/** What a draft comes to: the rule to save, or a message for each field that needs another value. */
export type Reading<T, D> = { item: T } | { errors: Partial<Record<keyof D, string>> };

/** What the sheet presses for the user. Done is false when a value was refused and the row has to stay open. */
export type RuleEditorHandle = { done: () => boolean; cancel: () => void };

type RuleEditorProps<T, D> = {
	label: string;
	initial: D;
	read: (draft: D) => Reading<T, D>;
	onDone: (item: T) => void;
	onCancel: () => void;
	handle: RefObject<RuleEditorHandle | null>;
	children: (draft: D, change: (patch: Partial<D>) => void, errors: Partial<Record<keyof D, string>>) => ReactNode;
};

/**
 * One rule being added or edited, in its own place in the list. Done and Enter save it, a refused value shows why at
 * its field and nothing is saved, and leaving the page saves what can be saved, as leaving a field does.
 */
export function RuleEditor<T, D extends object>({
	label,
	initial,
	read,
	onDone,
	onCancel,
	handle,
	children,
}: RuleEditorProps<T, D>) {
	const form = useRef<HTMLFormElement>(null);
	const [start] = useState(initial);
	const [draft, setDraft] = useState(start);
	const [errors, setErrors] = useState<Partial<Record<keyof D, string>>>({});
	const settled = useRef(false);

	const cancel = () => {
		settled.current = true;
		onCancel();
	};
	const done = () => {
		if (settled.current) return true;
		if (sameRule(draft, start)) {
			cancel();
			return true;
		}
		const reading = read(draft);
		if ("errors" in reading) {
			setErrors(reading.errors);
			return false;
		}
		settled.current = true;
		onDone(reading.item);
		return true;
	};
	useImperativeHandle(handle, () => ({ done, cancel }));

	useEffect(() => {
		form.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
	}, []);
	useEffect(() => {
		form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
	}, [errors]);

	const leave = useRef(() => {});
	useLayoutEffect(() => {
		leave.current = () => {
			if (settled.current || sameRule(draft, start)) return;
			const reading = read(draft);
			if ("item" in reading) onDone(reading.item);
		};
	});
	useEffect(() => () => leave.current(), []);

	return (
		<form
			ref={form}
			noValidate
			aria-label={label}
			className="my-3 grid gap-3.5 rounded-lg bg-sunken p-4"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				done();
			}}
		>
			{children(
				draft,
				(patch) => {
					setDraft((current) => ({ ...current, ...patch }));
					setErrors({});
				},
				errors,
			)}
			<div className="flex items-center justify-end gap-2">
				<Button variant="ghost" onClick={cancel}>
					<Trans>Cancel</Trans>
				</Button>
				<Button type="submit">
					<Trans>Done</Trans>
				</Button>
			</div>
		</form>
	);
}
