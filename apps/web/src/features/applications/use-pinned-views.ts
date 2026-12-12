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
 * Pinned view ids, kept per account on this device only. `loaded` is the last full list the server sent since the page
 * opened, absent until one arrives.
 */
export function usePinnedViews(userId: string, loaded: readonly ApplicationView[] | undefined) {
	const key = pinnedViewsKey(userId);
	const [stored, setStored] = useState(() => readPinned(key));
	const [unsaved, setUnsaved] = useState(false);
	const known = (ids: readonly string[], list: readonly ApplicationView[]) =>
		ids.filter((id) => list.some((view) => view.id === id));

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

	// Deleted views drop out on each full list from the server, never on a failed read, which would unpin everything.
	// It starts from what's stored, so a pin another tab removed isn't written back.
	const prune = useEffectEvent((list: readonly ApplicationView[]) => {
		const current = unsaved ? stored : readPinned(key);
		const kept = known(current, list);
		if (kept.length < current.length) write(kept);
	});
	useEffect(() => {
		// oxlint-disable-next-line react/set-state-in-effect -- writes the pruned pins back to storage when a fresh list arrives
		if (loaded) prune(loaded);
	}, [loaded]);

	// Pins or unpins as this tab shows it, applied to what's stored, so other tabs' pins since this one opened are kept.
	const toggle = (id: string) => {
		const pin = !stored.includes(id);
		const rest = (unsaved ? stored : readPinned(key)).filter((item) => item !== id);
		setUnsaved(!write(pin ? [...rest, id] : rest));
	};

	return { pinned: stored, unsaved, toggle };
}
