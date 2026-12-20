import { focusWindow } from "@/features/dorel/window-state";
import { useEditorStore } from "@/features/resume/editor/store";

type OpenAssistant = {
	/** "prepare" for an application's next step; anything else (a conversation is read by `useAssistantInUrl`) opens This resume. */
	assistant?: string | undefined;
	/** A question sent as soon as the assistant is ready. In-app actions only (Job match). */
	ask?: string | undefined;
	/** Text for the reply box that waits for Send. Links (`?ask=`), ⌘K and hand-offs use this, so a link can't send as the user. */
	draft?: string | undefined;
};

/**
 * Opens Dorel's panel on This resume (This letter), the document's one conversation, with a question to send or a
 * draft to review in its reply box.
 */
export function openAssistantFrom(search: OpenAssistant) {
	if (!search.assistant && !search.ask && !search.draft) return false;
	const prepare = search.assistant === "prepare";
	useEditorStore.getState().setAssistantOpen(true);
	useEditorStore.setState({ assistantSuggestions: prepare ? "prepare" : null });
	if (search.ask) useEditorStore.setState({ assistantPrompt: search.ask });
	if (search.draft) useEditorStore.setState({ assistantDraft: { text: search.draft } });
	return true;
}

/** The bar's Dorel button and ⌘J: open on This resume (This letter), or close. */
export function toggleAssistant(instant = false) {
	if (focusWindow()) return;
	if (useEditorStore.getState().assistantOpen) return closeAssistant(instant);
	useEditorStore.getState().setAssistantOpen(true, instant);
	useEditorStore.setState({ assistantFocus: true });
}

/** Closing the panel hands focus back to the Dorel button in the bar, as closing any panel should. */
export function closeAssistant(instant = false) {
	const panel = globalThis.document.querySelector("[data-dorel-panel]");
	const inside = panel?.contains(globalThis.document.activeElement) ?? false;
	useEditorStore.getState().setAssistantOpen(false, instant);
	requestAnimationFrame(() => {
		if (useEditorStore.getState().assistantOpen) return;
		// ⌘J from elsewhere on the page leaves focus where it was; from inside the closed panel it returns to the button.
		const active = globalThis.document.activeElement;
		if (!inside && active && active !== globalThis.document.body) return;
		const buttons = [...globalThis.document.querySelectorAll<HTMLElement>("[data-assistant-toggle]")];
		(buttons.find((button) => button.getClientRects().length > 0) ?? buttons[0])?.focus();
	});
}
