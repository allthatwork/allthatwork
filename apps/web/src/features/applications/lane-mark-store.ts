import type { LaneMarkChoice, LaneMarkMap } from "./lane-marks";
import { useRouteContext } from "@tanstack/react-router";
import { useCallback, useSyncExternalStore } from "react";
import { parseLaneMarks, serializeLaneMarks, withLaneChoice } from "./lane-marks";

/**
 * The lane marks chosen on this device, one map per account. They live in local storage under the account's id, so
 * another account on the same browser never sees them, and they outlast sign-out (they're appearance, not account
 * data). The prefix is outside the patterns sign-out clears on purpose.
 */
const PREFIX = "lane-marks:";
export const laneMarksStorageKey = (accountId: string) => `${PREFIX}${accountId}`;

type AccountMarks = { marks: LaneMarkMap; failed: boolean };

const cache = new Map<string, AccountMarks>();
const listeners = new Set<() => void>();

const getStorage = () => {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
};

const notify = () => {
	for (const listener of listeners) listener();
};

/** What this tab holds for an account, read from storage the first time. A read that fails gives every default. */
export function readLaneMarks(accountId: string): AccountMarks {
	const held = cache.get(accountId);
	if (held) return held;
	let raw: string | null = null;
	try {
		raw = accountId ? (getStorage()?.getItem(laneMarksStorageKey(accountId)) ?? null) : null;
	} catch {
		raw = null;
	}
	const loaded = { marks: parseLaneMarks(raw), failed: false };
	cache.set(accountId, loaded);
	return loaded;
}

/**
 * Commits a lane's choice. The tab keeps it for the session either way; `failed` says it couldn't be written to this
 * device (storage blocked or full, no account, or too many lanes), so the page can say so.
 */
export function saveLaneChoice(accountId: string, lane: string, choice: LaneMarkChoice) {
	const current = readLaneMarks(accountId);
	const next = withLaneChoice(current.marks, lane, choice);
	if (!next) {
		cache.set(accountId, { ...current, failed: true });
		notify();
		return false;
	}
	let failed = !accountId;
	if (accountId) {
		try {
			const storage = getStorage();
			if (!storage) throw new Error("No storage");
			storage.setItem(laneMarksStorageKey(accountId), serializeLaneMarks(next));
		} catch {
			failed = true;
		}
	}
	cache.set(accountId, { marks: next, failed });
	notify();
	return !failed;
}

// Another tab's choice shows here too: drop what this tab held so the next read takes the stored map.
const onStorage = (event: StorageEvent) => {
	if (event.key === null) cache.clear();
	else if (event.key.startsWith(PREFIX)) cache.delete(event.key.slice(PREFIX.length));
	else return;
	notify();
};

function subscribe(listener: () => void) {
	listeners.add(listener);
	if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
	};
}

/** Forgets what this tab holds, so the next read comes from storage (tests, and a storage reset). */
export function forgetLaneMarks() {
	cache.clear();
	notify();
}

/** The signed-in account's lane marks on this device, and a way to commit one. */
export function useLaneMarks() {
	const { session } = useRouteContext({ strict: false });
	const accountId = session?.user.id ?? "";
	const read = useCallback(() => readLaneMarks(accountId), [accountId]);
	const { marks, failed } = useSyncExternalStore(subscribe, read, read);
	const save = useCallback(
		(lane: string, choice: LaneMarkChoice) => saveLaneChoice(accountId, lane, choice),
		[accountId],
	);
	return { marks, failed, save };
}
