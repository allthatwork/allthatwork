import type { Conversation } from "./conversations";
import { t } from "@lingui/core/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "@reactive-resume/ui/components/toast";
import { deleteConversation, titleFor } from "@/features/career/coach-thread";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

type ActionsOptions = {
	/** A conversation was deleted (its Undo toast is showing): the page leaves it when it was open. */
	onDeleted?: (thread: Conversation) => void;
};

/**
 * Rename, archive, unarchive and delete, shared by the rows and the open conversation's head. Archive takes effect at
 * once, with Undo in its toast; delete waits for its toast to close, as everywhere else.
 */
export function useConversationActions({ onDeleted }: ActionsOptions = {}) {
	const queryClient = useQueryClient();
	const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
	const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.agent.threads.list.key() });
	const patch = (id: string, change: Partial<Conversation>) =>
		queryClient.setQueriesData<Conversation[]>({ queryKey: orpc.agent.threads.list.key() }, (old) =>
			old?.map((item) => (item.id === id ? { ...item, ...change } : item)),
		);

	const rename = async (thread: Conversation, title: string) => {
		const next = title.trim();
		if (!next || next === thread.title || next === titleFor(thread)) return;
		patch(thread.id, { title: next });
		try {
			await client.agent.threads.update({ id: thread.id, title: next });
		} catch (error) {
			// The refresh below never reads an older page, so its rows go back by hand here and in the other two.
			patch(thread.id, { title: thread.title });
			toastError(error, t`Couldn't rename this conversation. Try again.`);
		}
		void refresh();
	};

	const unarchive = async (thread: Conversation) => {
		patch(thread.id, { archivedAt: null });
		try {
			await client.agent.threads.update({ id: thread.id, archived: false });
		} catch (error) {
			// Undo of an archive brings the row as it was before that archive.
			patch(thread.id, { archivedAt: thread.archivedAt ?? new Date() });
			// The server refuses (CONFLICT) when its application, resume, letter or the AI search has another live
			// conversation: trying again can't help, so say which one to archive first.
			toastError(error, t`Couldn't unarchive this conversation. Try again.`, {
				byCode: {
					CONFLICT:
						thread.scope === "application"
							? t`This application already has a conversation. Archive that one first, then unarchive this one.`
							: thread.scope === "career"
								? t`The AI search already has a conversation. Archive that one first, then unarchive this one.`
								: t`This document already has a conversation. Archive that one first, then unarchive this one.`,
				},
			});
		}
		void refresh();
	};

	const archive = async (thread: Conversation) => {
		patch(thread.id, { archivedAt: new Date() });
		try {
			await client.agent.threads.update({ id: thread.id, archived: true });
		} catch (error) {
			patch(thread.id, { archivedAt: thread.archivedAt });
			toastError(error, t`Couldn't archive this conversation. Try again.`);
			void refresh();
			return;
		}
		void refresh();
		toast.add({
			description: t`Conversation archived`,
			actionProps: { children: t`Undo`, onClick: () => void unarchive(thread) },
		});
	};

	const remove = (thread: Conversation) =>
		deleteConversation(
			queryClient,
			thread.id,
			() => {
				setHidden((current) => new Set(current).add(thread.id));
				onDeleted?.(thread);
			},
			() =>
				setHidden((current) => {
					const next = new Set(current);
					next.delete(thread.id);
					return next;
				}),
		);

	return { hidden, rename, archive, unarchive, remove };
}

export type ConversationActions = ReturnType<typeof useConversationActions>;
