import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { AssistantPanel } from "@/features/assistant/assistant-panel";
import { useLetterAssistantDocument, useResumeAssistantDocument } from "@/features/assistant/document";
import { useLetterEditorStore } from "@/features/letters/store";
import { useBuilderResumeUpdateSubscription, useResumeCleanup, useResumeStore } from "@/features/resume/builder/draft";
import { orpc } from "@/libs/orpc/client";

type DocumentProps = { id: string; dock: () => void };

function ResumePanel({ dock }: DocumentProps) {
	const document = useResumeAssistantDocument();
	return <AssistantPanel document={document} onClose={dock} />;
}

// Use the same stores and revision checks as the editors. Never construct a proposal target
// from a message sent by another tab.
export function WindowResume(props: DocumentProps) {
	const { data } = useQuery(orpc.resume.getById.queryOptions({ input: { id: props.id } }));
	const ready = useResumeStore((s) => s.isReady && s.resumeId === props.id);
	useResumeCleanup();
	useBuilderResumeUpdateSubscription();
	useEffect(() => {
		if (data && !ready) useResumeStore.getState().initialize(data);
	}, [data, ready]);
	return ready ? <ResumePanel {...props} /> : <Spinner />;
}
export function WindowLetter({ id, dock }: DocumentProps) {
	const { data } = useQuery(orpc.coverLetters.getById.queryOptions({ input: { id } }));
	const document = useLetterAssistantDocument();
	useEffect(() => {
		const store = useLetterEditorStore.getState();
		if (data && store.letter?.id !== id) store.load(data);
	}, [id, data]);
	useEffect(
		() => () => {
			void useLetterEditorStore.getState().flush();
		},
		[],
	);
	return document?.id === id ? <AssistantPanel document={document} onClose={dock} /> : <Spinner />;
}
