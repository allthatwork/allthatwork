import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getAccountId, getAccountGeneration } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

function updates() {
	const user = getAccountId();
	if (!user || typeof BroadcastChannel === "undefined") return;
	try {
		return new BroadcastChannel(`atw-letters:${user}`);
	} catch {
		// A blocked channel must not turn a successful save into an error.
		return;
	}
}

// Only a hint crosses tabs. The authenticated read supplies the saved revision.
export function letterSaved(id: string, generation: number) {
	if (generation !== getAccountGeneration()) return;
	const channel = updates();
	channel?.postMessage(id);
	channel?.close();
}

export function useSavedRevision(id: string) {
	const client = useQueryClient();
	useEffect(() => {
		const generation = getAccountGeneration();
		const channel = updates();
		if (!channel) return;
		channel.onmessage = ({ data }) => {
			if (data === id && generation === getAccountGeneration())
				void client.invalidateQueries({ queryKey: orpc.coverLetters.getById.queryKey({ input: { id } }) });
		};
		return () => channel.close();
	}, [client, id]);
}
