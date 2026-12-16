import type { ApplicationsTab, ListLayout } from "@reactive-resume/schema/applications/layout";
import type { MouseEvent } from "react";
import { LIST_LAYOUTS } from "@reactive-resume/schema/applications/layout";
import { onApplicationsPage } from "./return-place";
import { usePreference, writePreference } from "@/libs/device-preference";

/**
 * Where a visit to Applications starts. The account's setting (Settings, Preferences) names the tab and, for List,
 * Table or Split. An address that names a tab wins. Table or Split picked on the screen lasts for the browser tab
 * (session storage, keyed by account) and never changes the setting; choosing Applications in the navigation or the
 * command palette drops it, so that visit starts from the setting again.
 */

export const LIST_LAYOUT_PREFIX = "applications-list-layout:";

export const listLayoutKey = (account: string) => `${LIST_LAYOUT_PREFIX}${account}`;

export const readListLayout = (value: string | null): ListLayout | null =>
	(LIST_LAYOUTS as readonly (string | null)[]).includes(value) ? (value as ListLayout) : null;

/** The tab shown: the address's, else the setting's. Phones have no Board, so they show List in its place. */
export function resolveTab(address: ApplicationsTab | undefined, setting: ApplicationsTab, phone: boolean) {
	const tab = address ?? setting;
	return phone && tab === "board" ? "list" : tab;
}

/** Set when the navigation sends the browser tab to Applications, and read once on arrival. */
export const NAVIGATION_ARRIVAL_KEY = "applications-from-navigation";

const sessionStore = () => {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
};

/** A plain click that follows the link in this browser tab, not one that opens it in another. */
const followsHere = (event: MouseEvent) =>
	!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/**
 * Applications chosen in the navigation or the command palette: drops the tab's Table or Split, so the visit starts
 * from the setting, and marks the arrival so the last place's tab doesn't come back over the setting's. Already on
 * Applications, the page reads the setting in place.
 */
export function openFromNavigation(account: string | undefined, event?: MouseEvent) {
	if (event && !followsHere(event)) return;
	if (account) writePreference(listLayoutKey(account), null, "sessionStorage");
	if (onApplicationsPage()) return;
	try {
		sessionStore()?.setItem(NAVIGATION_ARRIVAL_KEY, "1");
	} catch {
		// Blocked storage: the visit brings back the last tab, as a return from elsewhere does.
	}
}

/** Whether this arrival came from the navigation. Read in render; `forgetNavigationArrival` clears it after. */
export function arrivedFromNavigation(storage: Storage | null = sessionStore()) {
	try {
		return storage?.getItem(NAVIGATION_ARRIVAL_KEY) === "1";
	} catch {
		return false;
	}
}

export function forgetNavigationArrival(storage: Storage | null = sessionStore()) {
	try {
		storage?.removeItem(NAVIGATION_ARRIVAL_KEY);
	} catch {}
}

/** Table or Split inside List for this browser tab: the one picked on the screen, else the setting's. */
export function useListLayout(account: string, setting: ListLayout) {
	const key = listLayoutKey(account);
	const picked = readListLayout(usePreference(key, "sessionStorage"));
	const pick = (next: ListLayout) => writePreference(key, next, "sessionStorage");
	return [picked ?? setting, pick] as const;
}
