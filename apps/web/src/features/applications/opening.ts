import type { ApplicationsTab, ListLayout } from "@reactive-resume/schema/applications/layout";
import type { HistoryState } from "@tanstack/react-router";
import type { MouseEvent } from "react";
import { LIST_LAYOUTS } from "@reactive-resume/schema/applications/layout";
import { usePreference, writePreference } from "@/libs/device-preference";

/**
 * Where a visit to Applications starts. The account's setting (Settings, Preferences) names the tab and, for List,
 * Table or Split. An address that names a tab wins. Table or Split picked on the screen lasts for the browser tab
 * (session storage, keyed by account) and never changes the setting; choosing Applications in the navigation or the
 * command palette drops it and marks the history entry, so that visit starts from the setting again.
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

const FROM_NAVIGATION = "applicationsFromNavigation";

/**
 * History state on a visit to Applications from the navigation or the command palette. It rides on the navigation
 * itself, so one that a blocker stops leaves nothing behind.
 */
export const fromNavigationState = { [FROM_NAVIGATION]: true } as HistoryState;

/** Whether the history entry came from the navigation: its tab is the setting's, not the last place's. */
export const isFromNavigation = (state: unknown) =>
	typeof state === "object" && state !== null && (state as Record<string, unknown>)[FROM_NAVIGATION] === true;

/** A plain click that follows the link in this browser tab, not one that opens it in another. */
const followsHere = (event: MouseEvent) =>
	!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** Applications chosen in the navigation or the command palette: drops the tab's Table or Split pick. */
export function openFromNavigation(account: string | undefined, event?: MouseEvent) {
	if (event && !followsHere(event)) return;
	if (account) writePreference(listLayoutKey(account), null, "sessionStorage");
}

/** Table or Split inside List for this browser tab: the one picked on the screen, else the setting's. */
export function useListLayout(account: string, setting: ListLayout) {
	const key = listLayoutKey(account);
	const picked = readListLayout(usePreference(key, "sessionStorage"));
	const pick = (next: ListLayout) => writePreference(key, next, "sessionStorage");
	return [picked ?? setting, pick] as const;
}
