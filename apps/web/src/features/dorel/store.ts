import type { Conversation } from "./conversations";
import type { QueryClient } from "@tanstack/react-query";
import { createJSONStorage, persist } from "zustand/middleware";
import { create } from "zustand/react";
import { lookupOptions } from "./conversation-pages";
import { liveConversationOf } from "./conversations";
import { focusWindow } from "./window-state";
import { orpc } from "@/libs/orpc/client";

export type DorelTab = "application" | "conversations";

/** The Conversations tab: a conversation, `new` for a new chat, `list` for the list; null opens on the one you were last in. */
export type PanelConversation = string | null;

type DorelPanelState = {
	offers?: string[];
	open: boolean;
	tab: DorelTab;
	conversation: PanelConversation;
	/** ⌘J opens and closes without the slide. */
	instant: boolean;
	/** The application selected on Applications, which This application follows. Not kept: the page forgets it too. */
	selected: string | null;
	/** Opened just now (not restored by a reload): focus moves into the panel. */
	focus: boolean;
};

/** Whether Dorel's panel is open, on which tab and conversation, kept for this browser tab so a reload keeps it. */
export const useDorelPanel = create<DorelPanelState>()(
	persist(
		(): DorelPanelState => ({
			open: false,
			tab: "conversations",
			conversation: null,
			instant: false,
			selected: null,
			focus: false,
		}),
		{
			name: "dorel-panel",
			partialize: ({ open, tab, conversation }) => ({ open, tab, conversation }),
			// Storage can be unavailable (private windows, blocked site data); the panel then starts closed.
			storage: createJSONStorage(() => {
				try {
					return window.sessionStorage;
				} catch {
					return { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
				}
			}),
		},
	),
);

/**
 * Opens the panel on where you are: This application on a page about one (the panel shows Conversations elsewhere),
 * with Conversations on the conversation you were last in.
 */
export const openDorelPanel = (instant = false) =>
	useDorelPanel.setState({ open: true, tab: "application", conversation: null, offers: [], instant, focus: true });

/** Closes the panel and hands focus back to the Dorel button the page shows. */
export function closeDorelPanel(instant = false) {
	useDorelPanel.setState({ open: false, instant });
	requestAnimationFrame(() =>
		[...document.querySelectorAll<HTMLElement>("[data-dorel-toggle]")]
			.find((button) => button.getClientRects().length > 0)
			?.focus(),
	);
}

/** The button and ⌘J: open on where you are, or close. */
export const toggleDorelPanel = (instant = false) =>
	focusWindow() ? undefined : useDorelPanel.getState().open ? closeDorelPanel(instant) : openDorelPanel(instant);

const openConversation = (id: string) =>
	useDorelPanel.setState({ open: true, tab: "conversations", conversation: id, instant: false, focus: true });

/**
 * An old link to an application's coach (`?coach=`, and `/agent/<id>` for an application's conversation): the panel
 * on This application. A link naming another of its conversations (an archived one, read-only) opens that one under
 * Conversations, so This application only ever shows the live one; an id that isn't one of its own is ignored. When
 * the look-up fails, Conversations tries it again and offers Retry.
 */
export async function openFromCoachLink(queryClient: QueryClient, applicationId: string, coach: true | string) {
	const threads =
		coach === true ? [] : await queryClient.fetchQuery(orpc.agent.threads.list.queryOptions()).catch(() => []);
	// A conversation id counts only when it is one of this application's: another's would show beside the wrong page.
	const own = (thread: Conversation) =>
		thread.id === coach && thread.scope === "application" && thread.applicationId === applicationId;
	let named = threads.find(own);
	if (!named && coach !== true) {
		const found = await queryClient.fetchQuery(lookupOptions(coach)).catch(() => null);
		if (!found) return openConversation(coach);
		named = found.find(own);
	}
	if (!named || named.id === liveConversationOf(threads, applicationId)?.id) return openDorelPanel();
	openConversation(named.id);
}
