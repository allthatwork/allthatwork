import type { Subject } from "./window-channel";
import { Trans } from "@lingui/react/macro";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { useDorelPanel } from "./store";
import { leaseFor, ownsLiveWindow } from "./window-state";
import { useLetterEditorStore } from "@/features/letters/store";
import { savePendingChanges, useResumeStore } from "@/features/resume/builder/draft";
import { useEditorStore } from "@/features/resume/editor/store";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";

// A browser close can't wait for React cleanup. Explicit returns (including
// requests from another tab) must finish the editor's own save first.
export function useWindowSave(user: string, token: string | null, subject: Subject | undefined) {
	const [generation] = useState(getAccountGeneration);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const pending = useRef(false);
	const visit = useRef(0);
	const doc = subject?.document;
	const letterStatus = useLetterEditorStore((s) => (s.letter?.id === doc?.id ? s.status : null));
	const resumeStatus = useResumeStore((s) => (s.resume?.id === doc?.id ? s.saveStatus : null));
	const status = doc?.kind === "letter" ? letterStatus : resumeStatus;
	const tab = useEditorStore((s) => s.assistantTab);
	const conversation = useDorelPanel((s) => s.conversation);
	const selection = JSON.stringify([doc?.kind, doc?.id, subject?.posting, subject?.applicationId, tab, conversation]);
	const [previous, setPrevious] = useState(selection);
	if (previous !== selection) {
		setPrevious(selection);
		setFailed(false);
		setBusy(false);
	}
	useLayoutEffect(() => {
		const next = visit.current + 1;
		return () => {
			visit.current = next;
			pending.current = false;
		};
	}, [selection]);

	const save = async (finish?: () => void, keepCopy = false) => {
		const start = visit.current;
		const current = () =>
			start === visit.current &&
			generation === getAccountGeneration() &&
			user === getAccountId() &&
			token &&
			leaseFor(user)?.token === token &&
			ownsLiveWindow(user) &&
			tab === useEditorStore.getState().assistantTab &&
			conversation === useDorelPanel.getState().conversation;
		if (pending.current || !current()) return;
		pending.current = true;
		setBusy(true);
		let saved = true;
		try {
			if (doc?.kind === "letter") {
				const store = useLetterEditorStore.getState();
				if (store.letter?.id === doc.id && store.status !== "saved") {
					if (keepCopy) saved = !!(await store.reloadFromServer());
					else saved = (await store.flush()) && store.sessionId === useLetterEditorStore.getState().sessionId;
					const latest = useLetterEditorStore.getState();
					saved = saved && latest.letter?.id === doc.id && latest.status === "saved";
				}
			} else if (doc && useResumeStore.getState().resume?.id === doc.id) {
				if (keepCopy) await useResumeStore.getState().reloadFromServer();
				else saved = await savePendingChanges(doc.id);
				const latest = useResumeStore.getState();
				saved = saved && latest.resume?.id === doc.id && latest.saveStatus === "saved";
			}
		} catch {
			saved = false;
		}
		if (!current()) return;
		setFailed(!saved);
		if (saved && finish) return finish();
		pending.current = false;
		setBusy(false);
	};

	const notice = busy ? (
		<p className="px-4 text-sm" role="status">
			<Trans>Saving…</Trans>
		</p>
	) : failed || status === "error" || status === "offline" || status === "conflict" ? (
		<div className="flex items-center justify-between gap-2 p-3 text-sm text-danger-text" role="alert">
			{status === "conflict" ? (
				<>
					<Trans>Review saved version</Trans>
					<Button size="sm" onClick={() => void save(undefined, true)}>
						<Trans>Keep a copy and reload</Trans>
					</Button>
				</>
			) : (
				<>
					<Trans>Couldn't save your changes. Try again before continuing.</Trans>
					<Button size="sm" onClick={() => void save()}>
						<Trans>Retry</Trans>
					</Button>
				</>
			)}
		</div>
	) : null;
	return { save, busy, notice };
}
