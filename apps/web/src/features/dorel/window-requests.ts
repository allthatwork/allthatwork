import type { WindowMessage } from "./window-channel";
import type { DocumentRef } from "@/features/assistant/subject";
import { useLayoutEffect, useState } from "react";
import { channelName } from "./window-channel";
import { isPopup, leaseFor, ownerKey, read, windowKey } from "./window-state";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";

type Destination = { owner: string | null; providerId: string; posting: string | null };
type Request = { id: string; text: string; question: boolean; destination: Destination | null };
const keyOf = (user: string, doc: DocumentRef) => `${windowKey(user)}:requests:${doc.kind}:${doc.id}`;

// The opener owns the inbox, including during popup startup, reload and crash recovery.
// Only the token crosses the channel. A different app tab keeps its own inbox.
function inbox(user: string) {
	if (isPopup()) {
		const token = sessionStorage.getItem(ownerKey(user));
		const opener = window.opener?.sessionStorage as Storage | undefined;
		if (token && token === leaseFor(user)?.token && opener?.getItem(ownerKey(user)) === token) return opener;
	}
	return sessionStorage;
}

export function leaveRequest(user: string, doc: DocumentRef, text: string, question = false) {
	if (user !== getAccountId()) return;
	const key = keyOf(user, doc);
	const storage = inbox(user);
	const requests = read<Request[]>(storage, key) ?? [];
	const input = question ? read<Destination>(storage, `${windowKey(user)}:input:${doc.kind}:${doc.id}`) : null;
	const destination = input && { owner: input.owner, providerId: input.providerId, posting: input.posting };
	storage.setItem(key, JSON.stringify([...requests, { id: crypto.randomUUID(), text, question, destination }]));
	const token = storage.getItem(ownerKey(user));
	if (token && token === leaseFor(user)?.token) {
		const channel = new BroadcastChannel(channelName(user));
		channel.postMessage({ type: "request", token } satisfies WindowMessage);
		channel.close();
	}
}

export function useWindowRequests(doc: DocumentRef) {
	const user = getAccountId();
	const [generation] = useState(getAccountGeneration);
	const key = user && keyOf(user, doc);
	const [requests, setRequests] = useState<Request[]>([]);
	useLayoutEffect(() => {
		if (!user || !key) return;
		const refresh = () => {
			if (generation !== getAccountGeneration()) return;
			try {
				setRequests(read<Request[]>(inbox(user), key) ?? []);
			} catch {
				// Blocked storage cannot have a window handoff.
			}
		};
		refresh();
		if (!isPopup()) return;
		const channel = new BroadcastChannel(channelName(user));
		channel.onmessage = ({ data }: MessageEvent<WindowMessage>) => {
			if (data.type === "request" && data.token === leaseFor(user)?.token) refresh();
		};
		return () => channel.close();
	}, [user, key, generation]);
	const consume = () => {
		if (!user || !key || generation !== getAccountGeneration()) return;
		const storage = inbox(user);
		const remaining = (read<Request[]>(storage, key) ?? []).filter(
			(item) => !requests.some((request) => request.id === item.id),
		);
		if (remaining.length) storage.setItem(key, JSON.stringify(remaining));
		else storage.removeItem(key);
		setRequests(remaining);
	};
	return { requests, consume };
}
