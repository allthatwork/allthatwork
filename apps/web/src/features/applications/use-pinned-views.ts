import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { useEffect, useState } from "react";

export const pinnedViewsKey = (userId: string) => `applications-pinned-views:${userId}`;

export function readPinned(key: string): string[] {
	try {
		const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]") as unknown;
		return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string"))] : [];
	} catch {
		return [];
	}
}

/** Pinned view ids, kept per account on this device only. `loaded` is the server's list, absent until a read succeeds. */
export function usePinnedViews(userId: string, loaded: readonly ApplicationView[] | undefined) {
	const key = pinnedViewsKey(userId);
	const [stored, setStored] = useState(() => readPinned(key));
	const [unsaved, setUnsaved] = useState(false);
	// Deleted views drop out, but only against a list the server returned: a failed read must not unpin everything.
	const pinned = loaded ? stored.filter((id) => loaded.some((view) => view.id === id)) : stored;
	const pruned = pinned.length < stored.length;

	useEffect(() => {
		if (!pruned) return;
		try {
			window.localStorage.setItem(key, JSON.stringify(pinned));
		} catch {}
	});

	const toggle = (id: string) => {
		const next = pinned.includes(id) ? pinned.filter((item) => item !== id) : [...pinned, id];
		setStored(next);
		try {
			window.localStorage.setItem(key, JSON.stringify(next));
			setUnsaved(false);
		} catch {
			// Blocked or full storage keeps the pins for this visit only.
			setUnsaved(true);
		}
	};

	return { pinned, unsaved, toggle };
}
