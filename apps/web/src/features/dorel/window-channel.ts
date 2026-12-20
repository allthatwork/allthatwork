import type { DorelContext } from "./context";
import type { DocumentRef } from "@/features/assistant/subject";
import { WINDOW_TIMEOUT_MS } from "./limits";

export type Subject = DorelContext & { document: DocumentRef | null; posting?: string | undefined };
export type Selection = {
	unavailable?: boolean;
	subject: Subject;
	tab: "application" | "document" | "conversations";
	conversation: string | null;
	offers: string[];
};
export type WindowState = Selection & { following: boolean; main: Subject };
export type Lease = { token: string; at: number; departed?: boolean };
export type WindowMessage = { token: string } & (
	| { type: "context"; subject: Subject }
	| { type: "heartbeat"; visible: boolean }
	| { type: "navigate"; path: string; search: Record<string, string> }
	| { type: "request" | "focus" | "goodbye" | "dock" | "return" }
);

export const alive = (lease: Lease | null, now: number) =>
	!!lease && now >= lease.at && now - lease.at < WINDOW_TIMEOUT_MS;
export const channelName = (user: string) => `atw-dorel:${user}`;
export const sameSubject = (a: Subject, b: Subject) =>
	a.applicationId === b.applicationId &&
	a.document?.kind === b.document?.kind &&
	a.document?.id === b.document?.id &&
	a.posting === b.posting;

export function follow(state: WindowState, main: Subject, force = false): WindowState {
	if (!force && !state.following) return { ...state, main };
	// A manual selection lasts until the opener changes, even across repeated heartbeats.
	if (!force && sameSubject(state.main, main))
		return { ...state, main, subject: sameSubject(state.subject, main) ? main : state.subject };
	return {
		main,
		subject: main,
		following: true,
		tab: main.document ? "document" : main.applicationId ? "application" : "conversations",
		conversation: "list",
		offers: [],
	};
}

export function dockTarget({ subject, tab, unavailable }: Selection, main: Subject) {
	if (unavailable) return "dashboard";
	if (tab !== "application" && subject.document && !sameSubject(subject, main)) return subject.document.kind;
	if (tab === "application" && subject.applicationId && subject.applicationId !== main.applicationId)
		return "application";
	return main.onDorelPage ? "dashboard" : "here";
}

type Destination = { owner: string | null; providerId: string | null };
/** A draft for an existing thread cannot be silently rebound after an archive or model change. */
export function destinationChanged(input: Destination | null, owner: string | null, providerId: string) {
	return !!input && ((!!input.owner && input.owner !== owner) || input.providerId !== providerId);
}
