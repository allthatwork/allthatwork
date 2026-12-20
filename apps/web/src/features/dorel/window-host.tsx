import type { Lease, Subject, WindowMessage } from "./window-channel";
import { t } from "@lingui/core/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffectEvent, useLayoutEffect } from "react";
import { toast } from "@reactive-resume/ui/components/toast";
import { DOCK_REPLY_MS, HEARTBEAT_MS } from "./limits";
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
	checkWindowGone,
	holdWindowLock,
	openerLock,
	read,
} from "./window-state";
import { recoverWindowLetter } from "@/features/letters/store";
import { recoverWindowResume } from "@/features/resume/builder/draft";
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
	useLayoutEffect(() => {
		if (!away) return;
		const lease = leaseFor(user);
		if (lease && sessionStorage.getItem(ownerKey(user)) === lease.token)
			return holdWindowLock(openerLock(user, lease.token));
	}, [away, user]);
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
		const main = JSON.parse(context) as Subject;
		const channel = new BroadcastChannel(channelName(user));
		const generation = getAccountGeneration();
		let disposed = false;
		const current = () => !disposed && user === getAccountId() && generation === getAccountGeneration();
		let replyTimer: number | undefined;
		let observed: { token: string; owner: boolean } | undefined;
		// The tab removing the lease might be a dashboard with no draft of its own.
		// Each tab finishes the handoff it observed, but only the owner restores the panel.
		const finish = (dock = false) => {
			const previous = observed;
			observed = undefined;
			useWindowStatus.setState({ away: false });
			if (!previous) return;
			const { token, owner } = previous;
			if (owner !== (sessionStorage.getItem(ownerKey(user)) === token)) return;
			if (owner) {
				sessionStorage.removeItem(ownerKey(user));
				releasePopup();
				restore(dock ? undefined : token);
			} else if (main.document?.kind === "resume") recoverWindowResume(main.document.id, token);
		};
		const check = (dock = false, unanswered?: Lease) => {
			if (!current()) return;
			const lease = leaseFor(user);
			if (!lease) return finish();
			if (unanswered && (lease.token !== unanswered.token || lease.at !== unanswered.at)) return;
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
			observed = { token: lease.token, owner };
			const closed = owner && (dock || popupClosed());
			const retire = () => {
				const latest = leaseFor(user);
				if (
					!current() ||
					latest?.token !== lease.token ||
					owner !== (sessionStorage.getItem(ownerKey(user)) === lease.token) ||
					(!closed && (unanswered ? latest.at !== unanswered.at : alive(latest, Date.now())))
				)
					return;
				localStorage.removeItem(windowKey(user));
				finish(dock);
			};
			if (closed) return retire();
			useWindowStatus.setState({ away: true });
			if (unanswered || !alive(lease, Date.now())) return checkWindowGone(user, lease, owner, retire, !!unanswered);
			if (owner)
				channel.postMessage({
					type: "context",
					token: lease.token,
					subject: main,
				} satisfies WindowMessage);
		};
		const update = () => check();
		channel.onmessage = ({ data }: MessageEvent<WindowMessage>) => {
			const lease = leaseFor(user);
			if (!current() || !lease || data.token !== lease.token) return;
			if (data.type === "return" || data.type === "heartbeat" || data.type === "dock") window.clearTimeout(replyTimer);
			if (data.type === "return") replyTimer = window.setTimeout(() => check(false, lease), DOCK_REPLY_MS);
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
			window.clearTimeout(replyTimer);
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
