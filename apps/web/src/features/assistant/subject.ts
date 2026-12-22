import type { Conversation } from "@/features/dorel/conversations";
import { isLive } from "@/features/dorel/conversations";

/** The resume or letter open in the editor. */
export type DocumentRef = { kind: "resume" | "letter"; id: string };

type Subject = Pick<Conversation, "scope" | "workingResumeId" | "coverLetterId">;

/** A conversation about this resume or letter: its live one, earlier (archived) ones and Prepare reviews. */
export const aboutDocument = (thread: Subject, document: DocumentRef) =>
	thread.scope === "document" &&
	(document.kind === "letter"
		? thread.coverLetterId === document.id
		: thread.workingResumeId === document.id && !thread.coverLetterId);

/** The document's one live conversation, the one This resume (This letter) shows. A Prepare review has its own. */
export const liveConversationOfDocument = <T extends Subject & Pick<Conversation, "archivedAt" | "review">>(
	threads: readonly T[],
	document: DocumentRef,
) => threads.find((thread) => aboutDocument(thread, document) && isLive(thread) && thread.review !== true);

/** In the address: This resume (This letter), with or without its conversation yet. */
export const THIS_DOCUMENT = "new";
/** In the address: the Conversations tab, on the conversation it keeps (`useDorelPanel`). */
export const CONVERSATIONS = "conversations";

/** Where `?assistant=` opens the panel, or the conversation's own editor (`elsewhere`). */
export type AssistantTarget =
	| { tab: "document" }
	| { tab: "conversations"; conversation: string | null }
	| { elsewhere: string };

/**
 * What `?assistant=` names, read against every conversation: "new", "prepare" or this document's live conversation open
 * This resume; another of this document's (an archived one, a review), a chat or an application's opens under
 * Conversations; another document's opens in that document's editor. An id that isn't one of the account's, or a list
 * that didn't load, opens This resume, which only ever shows the document's own live conversation.
 */
export function assistantTarget(
	value: string,
	threads: readonly Conversation[] | null,
	document: DocumentRef,
	/** Its row, when it is older than the list and was looked up. */
	named = threads?.find((item) => item.id === value),
): AssistantTarget {
	if (value === CONVERSATIONS) return { tab: "conversations", conversation: null };
	if (!named || !threads) return { tab: "document" };
	if (named.scope !== "document") return { tab: "conversations", conversation: named.id };
	if (!aboutDocument(named, document)) return { elsewhere: named.id };
	if (named.id === liveConversationOfDocument(threads, document)?.id) return { tab: "document" };
	return { tab: "conversations", conversation: named.id };
}
