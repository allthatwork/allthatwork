import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { announceBuild, refreshReports } from "../runs/build-updates";
import { getAccountId, getAccountGeneration } from "@/libs/auth/account-scope";
import { client } from "@/libs/orpc/client";

// Called by the mounted transcript, only after its latest assistant message has reached the view.
export function useRead(threadId: string, messageId: string | undefined) {
	const cache = useQueryClient();
	const sent = useRef<string | null>(null);
	const accountId = getAccountId();
	const generation = getAccountGeneration();
	useEffect(() => {
		if (!accountId || !messageId) return;
		const current = () => getAccountId() === accountId && getAccountGeneration() === generation;
		const read = () => {
			if (document.visibilityState !== "visible" || sent.current === messageId || !current()) return;
			sent.current = messageId;
			void client.agent.threads
				.update({ id: threadId, read: true, readMessageId: messageId }, { context: { accountId } })
				.then(() => {
					if (!current()) return;
					announceBuild(cache, { accountId, generation }, "read");
					void refreshReports(cache);
				})
				.catch(() => {
					if (sent.current === messageId) sent.current = null;
				});
		};
		read();
		document.addEventListener("visibilitychange", read);
		return () => document.removeEventListener("visibilitychange", read);
	}, [accountId, cache, generation, messageId, threadId]);
}
