import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { cloneElement, isValidElement, useId } from "react";
import { Label } from "@reactive-resume/ui/components/label";
import { orpc } from "@/libs/orpc/client";

type FieldProps = { label: string; hint?: string | undefined; children: ReactNode };
export function Field({ label, hint, children }: FieldProps) {
	const id = useId();
	return (
		<div className="grid content-start gap-1.5">
			<Label htmlFor={id}>{label}</Label>
			{isValidElement<{ id?: string; "aria-describedby"?: string }>(children)
				? cloneElement(children, { id, ...(hint ? { "aria-describedby": `${id}-hint` } : {}) })
				: children}
			{hint && (
				<p id={`${id}-hint`} className="text-[13px]/[18px] text-ink-3">
					{hint}
				</p>
			)}
		</div>
	);
}

export function useRefreshDirectory() {
	const cache = useQueryClient();
	return async () => {
		await Promise.all([
			cache.invalidateQueries({ queryKey: orpc.directory.key() }),
			cache.invalidateQueries({ queryKey: orpc.applications.key() }),
		]);
	};
}
