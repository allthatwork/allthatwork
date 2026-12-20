import type { Subject, Lease, Selection, WindowMessage, WindowState } from "./window-channel";
import { t } from "@lingui/core/macro";
import { create } from "zustand/react";
import { toast } from "@reactive-resume/ui/components/toast";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { generateId } from "@reactive-resume/utils/string";
import { FOCUS_WAIT_MS } from "./limits";
import { alive, channelName } from "./window-channel";
import { getAccountId, getAccountGeneration } from "@/libs/auth/account-scope";

// Docked inputs stay in memory until an explicit handoff.
export const pendingInputs = new Map<string, { generation: number; value: unknown }>();
export const windowName = "atw-dorel";
export const useWindowStatus = create(() => ({ away: false, initialized: false, subject: null as Subject | null }));
export const isPopup = () =>
	typeof window !== "undefined" && window.name === windowName && /^\/dorel(\/|$)/.test(window.location.pathname);
export const windowKey = (user: string) => `career-window:${user}`;
export const windowLetterKey = (user: string, id: string) => `${windowKey(user)}:letter:${id}`;
export const windowLock = (user: string, token: string) => `${windowKey(user)}:writer:${token}`;
export const ownerKey = (user: string) => `${windowKey(user)}:owner`;

export const openerLock = (user: string, token: string) => `${windowKey(user)}:opener:${token}`;

/** Keep a window's claim even if the browser suspends its timers. */
export function holdWindowLock(name: string) {
	let release!: () => void;
	const lifetime = new Promise<void>((resolve) => {
		release = resolve;
	});
	void navigator.locks?.request(name, () => lifetime).catch(() => {});
	return release;
}

/** A missed heartbeat only starts a check. Give the original tab first
 * chance to take the panel back. A fresh tab may retire an orphaned lease
 * only when both the writer and its opener have gone. */
export function checkWindowGone(user: string, lease: Lease, owner: boolean, retire: () => void, requested = false) {
	const fallback = () => {
		// Without Web Locks, a timeout alone cannot distinguish a frozen popup from a crash.
		if (lease.departed || requested) retire();
	};
	if (!navigator.locks) return fallback();
	void navigator.locks
		.request(windowLock(user, lease.token), { ifAvailable: true }, (writer) => {
			if (!writer) return;
			if (owner) return retire();
			return navigator.locks.request(openerLock(user, lease.token), { ifAvailable: true }, (opener) => {
				if (opener) retire();
			});
		})
		.catch(fallback);
}

export function read<T>(storage: Storage, key: string): T | null {
	try {
		return JSON.parse(storage.getItem(key) ?? "null") as T | null;
	} catch {
		return null;
	}
}
export function leaseFor(user: string) {
	try {
		return read<Lease>(localStorage, windowKey(user));
	} catch {
		return null;
	}
}

// Drafts live in the tab. A new same-origin window starts with a copy. Mirror edits synchronously
// into the opener's session, even during a reload, so recovery never depends on a final message.
export function mirror(key: string, value: unknown) {
	const account = getAccountId();
	if (!account) return;
	try {
		const serialized = JSON.stringify(value);
		sessionStorage.setItem(key, serialized);
		if (!isPopup() || !window.opener || window.opener.closed) return;
		const token = sessionStorage.getItem(ownerKey(account));
		const opener: Storage = window.opener.sessionStorage;
		if (token && token === leaseFor(account)?.token && opener.getItem(ownerKey(account)) === token)
			opener.setItem(key, serialized);
	} catch {
		/* Storage can be unavailable. The live composer still works. */
	}
}

export const snapshotKey = (user: string) => `${windowKey(user)}:selection`;
export function snapshot(user: string) {
	return read<WindowState>(sessionStorage, snapshotKey(user));
}

let popup: Window | null = null;
let focusTimer: number | undefined;
export function confirmedFocus() {
	window.clearTimeout(focusTimer);
}
export function popupClosed() {
	return popup?.closed === true;
}
export function releasePopup() {
	confirmedFocus();
	popup = null;
}

export function focusWindow() {
	const user = getAccountId();
	if (!user || isPopup()) return false;
	const lease = leaseFor(user);
	// Only WindowHost can retire an expired lease, after checking the window lock.
	if (!lease) return false;
	// An unrelated tab cannot always target a named window. Never leave a blank copy behind.
	try {
		const target = window.open("", windowName);
		if (target?.location.href === "about:blank" && target !== popup) target.close();
		else target?.focus();
	} catch {
		/* Browser restrictions: use the channel and offer Dock back. */
	}
	const send = (type: "focus" | "return") => {
		const channel = new BroadcastChannel(channelName(user));
		channel.postMessage({ type, token: lease.token } satisfies WindowMessage);
		channel.close();
	};
	confirmedFocus();
	focusTimer = window.setTimeout(() => {
		if (leaseFor(user)?.token !== lease.token) return;
		toast.add({
			description: t`${ASSISTANT_NAME} is in its own window`,
			actionProps: { children: t`Dock back`, onClick: () => send("return") },
		});
	}, FOCUS_WAIT_MS);
	send("focus");
	return true;
}

export function launchWindow(selection: Selection) {
	const user = getAccountId();
	if (!user || window.innerWidth < 1024 || focusWindow()) return false;
	const key = windowKey(user);
	try {
		if (typeof BroadcastChannel === "undefined") throw Error();
		// Like Web Locks, crypto.randomUUID requires a secure context.
		const token = generateId();
		for (const [name, entry] of pendingInputs) {
			if (
				entry.generation === getAccountGeneration() &&
				name.startsWith(key + ":input:") &&
				sessionStorage.getItem(name) === null
			)
				sessionStorage.setItem(name, JSON.stringify(entry.value));
		}
		sessionStorage.setItem(ownerKey(user), token);
		sessionStorage.setItem(
			snapshotKey(user),
			JSON.stringify({ ...selection, main: selection.subject, following: true }),
		);
		localStorage.setItem(key, JSON.stringify({ token, at: Date.now() }));
		const path =
			selection.conversation && selection.conversation !== "list"
				? `/dorel/${encodeURIComponent(selection.conversation)}`
				: "/dorel";
		const search = selection.subject.posting
			? "?" + new URLSearchParams({ applicationId: selection.subject.posting })
			: "";
		popup = window.open(path + search, windowName, `popup,width=420,height=${screen.availHeight}`);
		if (!popup || popup.closed) throw Error();
		pendingInputs.clear();
		useWindowStatus.setState({ away: true });
		return true;
	} catch {
		try {
			localStorage.removeItem(key);
			sessionStorage.removeItem(ownerKey(user));
		} catch {
			/* Blocked site storage. */
		}
		toast.add({
			type: "error",
			description: t`Allow pop-ups and site data to open ${ASSISTANT_NAME} in its own window.`,
		});
		return false;
	}
}

export function ownsLiveWindow(user: string) {
	const lease = leaseFor(user);
	return alive(lease, Date.now()) && sessionStorage.getItem(ownerKey(user)) === lease?.token;
}
