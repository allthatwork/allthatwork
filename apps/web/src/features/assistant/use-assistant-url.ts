import type { AssistantTarget, DocumentRef } from "./subject";
import type { EditorStore } from "@/features/resume/editor/store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { openAssistantFrom } from "./open";
import { assistantTarget, CONVERSATIONS, liveConversationOfDocument, THIS_DOCUMENT } from "./subject";
import { useDorelPanel } from "@/features/dorel/store";
import { useEditorStore } from "@/features/resume/editor/store";
import { orpc } from "@/libs/orpc/client";

type AssistantSearch = { assistant?: string | undefined; ask?: string | undefined };

type PanelState = Pick<EditorStore, "assistantOpen" | "assistantTab">;

/** What the address says while the panel is open: This resume (by its conversation, once it has one), or Conversations. */
export function assistantSearchOf(state: PanelState, liveId: string | undefined) {
	if (!state.assistantOpen) return undefined;
	return state.assistantTab === "conversations" ? CONVERSATIONS : (liveId ?? THIS_DOCUMENT);
}

/** Opens the panel where `?assistant=` points; another document's conversation opens in that document's editor. */
export function openAssistantOn(target: AssistantTarget, goElsewhere: (threadId: string) => void) {
	if ("elsewhere" in target) return goElsewhere(target.elsewhere);
	if (target.tab === "conversations" && target.conversation)
		useDorelPanel.setState({ conversation: target.conversation });
	useEditorStore.getState().setAssistantOpen(true, false, target.tab);
	useEditorStore.setState({ assistantSuggestions: null });
}

/**
 * `?assistant=` opens Dorel's panel: "new", "prepare" or this document's conversation on This resume (This letter),
 * Conversations with another conversation open there, and another document's conversation in its own editor.
 * `?ask=` only fills the reply box. While the panel is open the address says which tab, so a reload keeps it, and the
 * Conversations tab keeps its open conversation for the browser tab.
 */
export function useAssistantInUrl(
	document: DocumentRef,
	search: AssistantSearch,
	setSearch: (patch: AssistantSearch) => void,
) {
	const { assistant, ask } = search;
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const open = useEditorStore((state) => state.assistantOpen);
	const tab = useEditorStore((state) => state.assistantTab);
	const threads = useQuery({ ...orpc.agent.threads.list.queryOptions(), enabled: open });
	const liveId = threads.data ? liveConversationOfDocument(threads.data, document)?.id : undefined;
	// The address being read: until it is, the panel's state doesn't write over it.
	const reading = useRef<string | null>(null);

	useEffect(() => {
		reading.current = null;
		const state = useEditorStore.getState();
		const current = threads.data ? liveConversationOfDocument(threads.data, document)?.id : undefined;
		// A navigation that dropped it while the panel is open (a hand-off to this same resume): it says the panel again.
		if (!assistant && !ask) {
			if (state.assistantOpen) setSearch({ assistant: assistantSearchOf(state, current) });
			return;
		}
		// The address says what's already open (this hook wrote it): nothing to do.
		if (!ask && assistant === assistantSearchOf(state, current)) return;
		const key = `${assistant ?? ""}\n${ask ?? ""}`;
		reading.current = key;
		const done = (liveId: string | undefined) => {
			if (reading.current !== key) return;
			reading.current = null;
			setSearch({ assistant: assistantSearchOf(useEditorStore.getState(), liveId), ask: undefined });
		};

		if (ask || !assistant || assistant === THIS_DOCUMENT || assistant === "prepare") {
			openAssistantFrom({ assistant, draft: ask });
			return done(current);
		}
		let active = true;
		void queryClient
			.fetchQuery(orpc.agent.threads.list.queryOptions())
			.catch(() => null)
			.then((list) => {
				if (!active || reading.current !== key) return;
				const target = assistantTarget(assistant, list, document);
				openAssistantOn(target, (threadId) => {
					// Keep writes paused until this editor unmounts. A list update while the destination
					// loads would otherwise replace the new address with a relative search update.
					void navigate({ to: "/agent/$threadId", params: { threadId }, replace: true });
				});
				if (!("elsewhere" in target)) done(list ? liveConversationOfDocument(list, document)?.id : undefined);
			});
		return () => {
			active = false;
		};
		// Only the address's own changes are read here; the panel's are written below.
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- reading the list and the document here must not re-run on their changes.
	}, [assistant, ask]);

	useEffect(() => {
		if (reading.current !== null) return;
		const next = assistantSearchOf(useEditorStore.getState(), liveId);
		if (next === assistant) return;
		setSearch({ assistant: next });
		// Only the panel's own changes write the address; the address's changes are read above.
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- reading `assistant` here must not re-run on URL changes.
	}, [open, tab, liveId]);
}
