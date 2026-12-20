import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { WindowFrameContext } from "./window-frame";
import { AssistantPanel } from "@/features/assistant/assistant-panel";
import { useLetterAssistantDocument, useResumeAssistantDocument } from "@/features/assistant/document";
import { useSavedRevision } from "@/features/letters/saved-revision";
import { adoptSavedLetter, useLetterEditorStore } from "@/features/letters/store";
import { useBuilderResumeUpdateSubscription, useResumeCleanup, useResumeStore } from "@/features/resume/builder/draft";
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
	const { data, isError, refetch } = useQuery({
		...orpc.resume.getById.queryOptions({ input: { id: props.id } }),
		retry: false,
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
	});
	const ready = useResumeStore((s) => s.isReady && s.resumeId === props.id);
	useResumeCleanup();
	useBuilderResumeUpdateSubscription();
	useEffect(() => {
		if (data && !ready) useResumeStore.getState().initialize(data);
	}, [data, ready]);
	return ready && !isError ? (
		<ResumePanel {...props} />
	) : (
		<DocumentRecovery failed={isError} retry={() => void refetch()} recover={props.recover} />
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
	useEffect(() => {
		const store = useLetterEditorStore.getState();
		if (!data) return;
		if (store.letter?.id !== id) store.load(data, { remote: true });
		else adoptSavedLetter(data);
	}, [id, data]);
	useEffect(
		() => () => {
			void useLetterEditorStore.getState().flush();
		},
		[],
	);
	return document?.id === id && !isError ? (
		<AssistantPanel document={document} onClose={dock} />
	) : (
		<DocumentRecovery failed={isError} retry={() => void refetch()} recover={recover} />
	);
}
