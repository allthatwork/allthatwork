import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { WindowFrameContext } from "./window-frame";
import { leaseFor, mirror, ownerKey, read, windowLetterKey } from "./window-state";
import { AssistantPanel } from "@/features/assistant/assistant-panel";
import { useLetterAssistantDocument, useResumeAssistantDocument } from "@/features/assistant/document";
import { useSavedRevision } from "@/features/letters/saved-revision";
import { adoptSavedLetter, useLetterEditorStore } from "@/features/letters/store";
import { useBuilderResumeUpdateSubscription, useResumeCleanup, useResumeStore } from "@/features/resume/builder/draft";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

type DocumentProps = { id: string; dock: () => void; recover: () => void };

type RecoveryProps = { failed: boolean; retry: () => void; recover: () => void };
function DocumentRecovery({ failed, retry, recover }: RecoveryProps) {
	const frame = useContext(WindowFrameContext);
	return (
		<div className="flex h-full flex-col">
			{frame?.banner}
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4 text-sm">
				{failed ? (
					<>
						<p role="alert">
							<Trans>This conversation couldn't be opened.</Trans>
						</p>
						<Button variant="secondary" onClick={retry}>
							<Trans>Retry</Trans>
						</Button>
					</>
				) : (
					<Spinner />
				)}
				<Button onClick={recover}>
					<Trans>Dock back</Trans>
				</Button>
			</div>
		</div>
	);
}
function ResumePanel({ dock }: DocumentProps) {
	const document = useResumeAssistantDocument();
	return <AssistantPanel document={document} onClose={dock} />;
}

// Use the same stores and revision checks as the editors. Never construct a proposal target
// from a message sent by another tab.
export function WindowResume(props: DocumentProps) {
	const [generation] = useState(getAccountGeneration);
	const { data, isError, isFetchedAfterMount, refetch } = useQuery({
		...orpc.resume.getById.queryOptions({ input: { id: props.id } }),
		retry: false,
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
	});
	const ready = useResumeStore((s) => s.isReady && s.resumeId === props.id);
	useResumeCleanup();
	useBuilderResumeUpdateSubscription();
	useEffect(() => {
		if (ready || !isFetchedAfterMount || isError || data?.id !== props.id || generation !== getAccountGeneration())
			return;
		const user = getAccountId();
		const windowSession = user && sessionStorage.getItem(ownerKey(user));
		if (user && windowSession && leaseFor(user)?.token === windowSession)
			useResumeStore.getState().initialize(data, { windowSession });
	}, [data, generation, isError, isFetchedAfterMount, props.id, ready]);
	return ready && !isError ? (
		<ResumePanel {...props} />
	) : (
		<DocumentRecovery failed={isError} retry={() => void refetch()} recover={isError ? props.recover : props.dock} />
	);
}
export function WindowLetter({ id, dock, recover }: DocumentProps) {
	useSavedRevision(id);
	const { data, isError, refetch } = useQuery({
		...orpc.coverLetters.getById.queryOptions({ input: { id } }),
		retry: false,
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
	});
	const document = useLetterAssistantDocument();
	const user = getAccountId();
	const key = user && windowLetterKey(user, id);
	useEffect(() => {
		const generation = getAccountGeneration();
		const sync = () => {
			const state = useLetterEditorStore.getState();
			if (key && generation === getAccountGeneration() && state.letter?.id === id)
				mirror(key, state.status === "saved" ? null : state.sessionId);
		};
		const unsubscribe = useLetterEditorStore.subscribe(sync);
		return () => {
			unsubscribe();
			const state = useLetterEditorStore.getState();
			if (generation === getAccountGeneration() && state.letter?.id === id) void state.flush();
		};
	}, [id, key]);
	useEffect(() => {
		const store = useLetterEditorStore.getState();
		if (!data) return;
		if (store.letter?.id !== id) {
			const recoverySession = key && read<string>(sessionStorage, key);
			store.load(data, { remote: true, ...(recoverySession && { recoverySession }) });
		} else adoptSavedLetter(data);
	}, [id, data, key]);
	return document?.id === id && !isError ? (
		<AssistantPanel document={document} onClose={dock} />
	) : (
		<DocumentRecovery failed={isError} retry={() => void refetch()} recover={isError ? recover : dock} />
	);
}
