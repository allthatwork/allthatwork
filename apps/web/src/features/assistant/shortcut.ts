import { isApple } from "@reactive-resume/ui/components/kbd";
import { useEditorStore } from "@/features/resume/editor/store";

/** ⌘J everywhere on a Mac; Ctrl+J belongs to browser Downloads, so elsewhere it only closes an open assistant. */
export const assistantShortcutEnabled = (open: boolean) => isApple() || open;

export function useAssistantShortcutEnabled() {
	return assistantShortcutEnabled(useEditorStore((state) => state.assistantOpen));
}
