import { useLayoutEffect, useState } from "react";
import { isPopup, mirror, pendingInputs, read, windowKey } from "./window-state";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";

/** Save only composer inputs. A queued prompt, in-flight send or approval never crosses windows. */
export function useWindowDraft<T>(scope: string, persist = false) {
	const user = getAccountId();
	const key = user ? `${windowKey(user)}:input:${scope}` : null;
	const [generation] = useState(getAccountGeneration);
	const load = () => {
		try {
			if (!key || generation !== getAccountGeneration()) return null;
			const pending = pendingInputs.get(key);
			return read<T>(sessionStorage, key) ?? (pending?.generation === generation ? (pending.value as T) : null);
		} catch {
			return null;
		}
	};
	const [stored, setStored] = useState(() => ({ key, value: load() }));
	// Callers may initialize their own state during this render, before React retries it.
	const current = stored.key === key ? stored : { key, value: load() };
	if (current !== stored) setStored(current);
	const save = (value: T) => {
		if (!key || generation !== getAccountGeneration()) return;
		if (isPopup()) {
			mirror(key, value);
			return;
		}
		pendingInputs.set(key, { value, generation });
		try {
			// Once a draft has crossed windows, keep its recovery copy current through reload.
			if (persist || sessionStorage.getItem(key) !== null) sessionStorage.setItem(key, JSON.stringify(value));
		} catch {
			/* The input stays in memory. */
		}
	};
	return [current.value, save] as const;
}

export function useMirrorText(key: string | undefined, text: string) {
	useLayoutEffect(() => {
		const user = getAccountId();
		if (user && key && isPopup()) mirror(`career-draft:${user}:coach:${key}`, text);
	}, [key, text]);
}
