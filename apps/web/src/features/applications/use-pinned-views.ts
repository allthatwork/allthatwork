import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { useEffect, useEffectEvent, useState } from "react";

export const pinnedViewsKey = (userId: string) => `applications-pinned-views:${userId}`;

export function readPinned(key: string): string[] {
	try {
		const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]") as unknown;
		return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string"))] : [];
	} catch {
		return [];
	}
}

/**
 * Pinned view ids, kept per account on this device only. `loaded` is the server's list as read since the page opened,
 * absent until such a read succeeds.
 */
export function usePinnedViews(userId: string, loaded: readonly ApplicationView[] | undefined) {
	const key = pinnedViewsKey(userId);
	const [stored, setStored] = useState(() => readPinned(key));
	const [unsaved, setUnsaved] = useState(false);
	const known = (ids: readonly string[], list: readonly ApplicationView[]) =>
		ids.filter((id) => list.some((view) => view.id === id));
	const pinned = loaded ? known(stored, loaded) : stored;

	const write = (next: string[]) => {
		setStored(next);
		try {
			window.localStorage.setItem(key, JSON.stringify(next));
			return true;
		} catch {
			// Blocked or full storage keeps the pins for this visit only.
			return false;
		}
	};

	// Deleted views drop out on each fresh read of the list, never on a failed one, which would unpin everything.
	const prune = useEffectEvent((list: readonly ApplicationView[]) => {
		const kept = known(stored, list);
		if (kept.length < stored.length) write(kept);
	});
	useEffect(() => {
		// oxlint-disable-next-line react/set-state-in-effect -- writes the pruned pins back to storage when a fresh list arrives
		if (loaded) prune(loaded);
	}, [loaded]);

	// Starts from what's stored, so pins made in another tab since this one opened are kept.
	const toggle = (id: string) => {
		const base = unsaved ? stored : readPinned(key);
		setUnsaved(!write(base.includes(id) ? base.filter((item) => item !== id) : [...base, id]));
	};

	return { pinned, unsaved, toggle };
}
