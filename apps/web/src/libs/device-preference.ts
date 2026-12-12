import { useSyncExternalStore } from "react";

/**
 * Small presentation choices kept on this device (localStorage) or in this tab (sessionStorage), such as a layout or a
 * pane's width. Callers put the account id in the key. When storage is blocked or full, a choice still holds in memory
 * for the session, and every hook reading the key re-renders on a change.
 */
type Kind = "localStorage" | "sessionStorage";

const memory = new Map<string, string | null>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

export function readPreference(key: string, kind: Kind = "localStorage"): string | null {
	const id = `${kind}:${key}`;
	if (memory.has(id)) return memory.get(id) ?? null;
	try {
		return window[kind].getItem(key);
	} catch {
		return null;
	}
}

export function writePreference(key: string, value: string | null, kind: Kind = "localStorage") {
	const id = `${kind}:${key}`;
	try {
		if (value === null) window[kind].removeItem(key);
		else window[kind].setItem(key, value);
		memory.delete(id);
	} catch {
		// Blocked or full storage: memory keeps the choice for this session.
		memory.set(id, value);
	}
	for (const listener of listeners) listener();
}

/** Drop per-tab state kept in memory while browser storage was unavailable. */
export function forgetSessionPreferences(prefix: string) {
	for (const key of memory.keys()) if (key.startsWith(`sessionStorage:${prefix}`)) memory.delete(key);
}

export function usePreference(key: string, kind: Kind = "localStorage") {
	return useSyncExternalStore(
		subscribe,
		() => readPreference(key, kind),
		() => null,
	);
}
