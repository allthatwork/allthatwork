import { getAccountGeneration } from "@/libs/auth/account-scope";

/**
 * Text another screen hands to a resume's assistant composer (the coach's Add to resume). It stays in this tab's
 * memory, never in a URL or the browser history, and only the same account opening the same resume receives it, once.
 * The user still reviews it and presses Send.
 */
let pending: { generation: number; userId: string; resumeId: string; text: string } | null = null;
const listeners = new Set<() => void>();

export function handToAssistant(userId: string, resumeId: string, text: string) {
	pending = { generation: getAccountGeneration(), userId, resumeId, text };
	// The resume may be open already (a chat in its editor's Dorel panel): it takes the text at once.
	for (const listener of listeners) listener();
}

/** Called whenever text is handed over, so an editor already open on that resume takes it. */
export function onAssistantHandoff(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function takeAssistantHandoff(userId: string | undefined, resumeId: string) {
	if (
		!pending ||
		pending.generation !== getAccountGeneration() ||
		pending.userId !== userId ||
		pending.resumeId !== resumeId
	)
		return null;
	const { text } = pending;
	pending = null;
	return text;
}
