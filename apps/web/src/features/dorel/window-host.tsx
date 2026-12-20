import type { Subject, WindowMessage } from "./window-channel";
import { t } from "@lingui/core/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffectEvent, useLayoutEffect } from "react";
import { toast } from "@reactive-resume/ui/components/toast";
import { HEARTBEAT_MS } from "./limits";
import { useDorelPanel } from "./store";
import { alive, channelName, dockTarget } from "./window-channel";
import { useWindowSubject } from "./window-controls";
import {
	confirmedFocus,
	pendingInputs,
	leaseFor,
	ownerKey,
	popupClosed,
	releasePopup,
	snapshot,
	useWindowStatus,
	windowKey,
	windowLetterKey,
	windowLock,
	read,
} from "./window-state";
import { recoverWindowLetter } from "@/features/letters/store";
import { hasWindowResumeDraft, recoverWindowResume } from "@/features/resume/builder/draft";
import { useEditorStore } from "@/features/resume/editor/store";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

type WindowHostProps = { user: string };

/** Only the tab that opened this window drives it and takes it back. Other tabs just offer focus. */
export function WindowHost({ user }: WindowHostProps) {
	const subject: Subject = useWindowSubject();
	const navigate = useNavigate();
	const client = useQueryClient();
	const away = useWindowStatus((s) => s.away);
	const context = JSON.stringify(subject);
	useLayoutEffect(
		() => () => {
			pendingInputs.clear();
			releasePopup();
		},
		[user],
	);
	useLayoutEffect(() => {
		useWindowStatus.setState({ subject });
	}, [subject]);
	const restore = useEffectEvent((closedSession: string | undefined) => {
		const saved = snapshot(user);
		if (!saved) return;
		const { tab, conversation, subject: origin, offers } = saved;
		const target = dockTarget(saved, subject);
		if (closedSession && origin.document?.kind === "resume") recoverWindowResume(origin.document.id, closedSession);
		if (origin.document?.kind === "letter") {
			const id = origin.document.id;
			const key = windowLetterKey(user, id);
			const sessionId = read<string>(sessionStorage, key);
			sessionStorage.removeItem(key);
			if (sessionId && recoverWindowLetter(id, sessionId) === false)
				toast.add({
					type: "warning",
					description: t`The other window closed with unsaved letter edits. Finish your changes here, then reopen the letter to recover those edits.`,
				});
			void client.invalidateQueries({ queryKey: orpc.coverLetters.getById.queryKey({ input: { id } }) });
		}
		void client.invalidateQueries({ queryKey: orpc.agent.threads.key() });
		useDorelPanel.setState({
			conversation,
			tab: tab === "application" ? "application" : "conversations",
			offers,
			open: false,
		});
		const assistant = tab === "document" ? "new" : "conversations";
		if (target === "resume" && origin.document)
			void navigate({
				to: "/builder/$resumeId",
				params: { resumeId: origin.document.id },
				search: { applicationId: origin.posting, assistant },
			});
		else if (target === "letter" && origin.document)
			void navigate({
				to: "/builder/letter/$coverLetterId",
				params: { coverLetterId: origin.document.id },
				search: { applicationId: origin.posting, assistant },
			});
		else if (target === "application" && origin.applicationId) {
			useDorelPanel.setState({ open: true });
			void navigate({
				to: "/dashboard/applications/$applicationId/{-$tab}",
				params: { applicationId: origin.applicationId, tab: origin.tab },
			});
		} else if (subject.document && target !== "dashboard") {
			useEditorStore.getState().setAssistantOpen(true, true, tab === "document" ? "document" : "conversations");
		} else {
			if (target === "dashboard")
				void navigate({ to: "/dashboard" }).then(() => useDorelPanel.setState({ open: true }));
			else useDorelPanel.setState({ open: true });
		}
	});
	useLayoutEffect(() => {
		if (typeof BroadcastChannel === "undefined") return;
		try {
			void window.localStorage;
			void window.sessionStorage;
		} catch {
			return;
		}
		const channel = new BroadcastChannel(channelName(user));
		const generation = getAccountGeneration();
		let disposed = false;
		const check = (dock = false, verified?: boolean) => {
			if (disposed || user !== getAccountId() || generation !== getAccountGeneration()) return;
			const lease = leaseFor(user);
			if (!lease) {
				useWindowStatus.setState({ away: false });
				return;
			}
			const owner = sessionStorage.getItem(ownerKey(user)) === lease.token;
			// A new tab opened by another same-origin tab can inherit a copy of its storage.
			// It must never drive or recover the original tab's window.
			if (owner && window.opener && !window.opener.closed) {
				try {
					if (window.opener.sessionStorage.getItem(ownerKey(user)) === lease.token) {
						sessionStorage.removeItem(ownerKey(user));
						useWindowStatus.setState({ away: true });
						return;
					}
				} catch {
					/* A cross-origin opener did not copy this session. */
				}
			}
			const closed = popupClosed();
			const active = alive(lease, Date.now());
			if (owner && (dock || closed || !active)) {
				// After a reload the handle is gone. A missed beat alone does not
				// release a pending edit. Recheck the lease inside the lock.
				const doc = snapshot(user)?.subject.document;
				if (
					!dock &&
					!closed &&
					verified === undefined &&
					doc?.kind === "resume" &&
					hasWindowResumeDraft(doc.id, lease.token) &&
					navigator.locks
				) {
					useWindowStatus.setState({ away: true });
					void navigator.locks
						.request(windowLock(user, lease.token), { ifAvailable: true }, (lock) => {
							if (lock && leaseFor(user)?.token === lease.token) check(false, true);
						})
						.catch(() => {
							if (leaseFor(user)?.token === lease.token) check(false, false);
						});
					return;
				}
				localStorage.removeItem(windowKey(user));
				sessionStorage.removeItem(ownerKey(user));
				releasePopup();
				useWindowStatus.setState({ away: false });
				restore(!dock && (closed || verified || lease.departed) ? lease.token : undefined);
				return;
			}
			useWindowStatus.setState({ away: active });
			if (active && owner)
				channel.postMessage({
					type: "context",
					token: lease.token,
					subject: JSON.parse(context),
				} satisfies WindowMessage);
		};
		const update = () => check();
		channel.onmessage = ({ data }: MessageEvent<WindowMessage>) => {
			if (data.token !== leaseFor(user)?.token) return;
			if (
				data.type === "navigate" &&
				user === getAccountId() &&
				sessionStorage.getItem(ownerKey(user)) === data.token &&
				/^\/(dashboard|builder)(\/|$)/.test(data.path)
			) {
				void navigate({ to: data.path, search: data.search });
			}
			if (data.type === "heartbeat" && data.visible) confirmedFocus();
			if (data.type === "dock" || data.type === "goodbye") check(data.type === "dock");
		};
		update();
		const timer = setInterval(update, HEARTBEAT_MS);
		window.addEventListener("storage", update);
		window.addEventListener("pageshow", update);
		return () => {
			disposed = true;
			channel.close();
			clearInterval(timer);
			window.removeEventListener("storage", update);
			window.removeEventListener("pageshow", update);
		};
	}, [user, context, navigate]);

	useLayoutEffect(() => {
		if (!away) return;
		const hide = () => {
			if (!useWindowStatus.getState().away) return;
			if (useDorelPanel.getState().open) useDorelPanel.setState({ open: false });
			if (useEditorStore.getState().assistantOpen || useEditorStore.getState().assistantPrompt)
				useEditorStore.setState({ assistantOpen: false, assistantPrompt: null });
		};
		hide();
		const panel = useDorelPanel.subscribe(hide);
		const editor = useEditorStore.subscribe(hide);
		return () => {
			panel();
			editor();
		};
	}, [away]);
	return null;
}
