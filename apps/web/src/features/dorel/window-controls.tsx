import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useParams, useSearch } from "@tanstack/react-router";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { useDorelContext } from "./context";
import { useDorelPanel } from "./store";
import { launchWindow, useWindowStatus } from "./window-state";
import { useEditorStore } from "@/features/resume/editor/store";

export function useWindowSubject() {
	const context = useDorelContext();
	const { resumeId, coverLetterId } = useParams({ strict: false });
	const { applicationId } = useSearch({ strict: false });
	const document = coverLetterId
		? { kind: "letter" as const, id: coverLetterId }
		: resumeId
			? { kind: "resume" as const, id: resumeId }
			: null;
	return { ...context, document, posting: document ? applicationId : undefined };
}

type WindowTagProps = { id?: string };
export function WindowTag({ id }: WindowTagProps) {
	const away = useWindowStatus((s) => s.away);
	return away ? (
		<span
			id={id}
			className="hidden shrink-0 items-center gap-1 rounded-sm bg-sunken px-1.5 py-0.5 text-[11px] font-medium text-ink-2 lg:inline-flex"
		>
			<Icon name="arrow-square-out" size={12} />
			<Trans>In its own window</Trans>
		</span>
	) : null;
}

type OpenWindowProps = { page?: { conversation: string; offers: string[] } };
export function OpenWindow({ page }: OpenWindowProps) {
	const open = () => {
		const subject = useWindowStatus.getState().subject;
		if (!subject) return;
		const panel = useDorelPanel.getState();
		const editor = useEditorStore.getState();
		const tab = subject.document ? editor.assistantTab : subject.applicationId ? panel.tab : "conversations";
		if (
			launchWindow({ subject, tab, conversation: page?.conversation ?? panel.conversation, offers: page?.offers ?? [] })
		) {
			useDorelPanel.setState({ open: false });
			editor.setAssistantOpen(false, true);
		}
	};
	return page ? (
		<Button className="hidden lg:inline-flex" variant="secondary" onClick={open}>
			<Icon name="arrow-square-out" />
			<Trans>Open in its own window</Trans>
		</Button>
	) : (
		<IconButton
			className="hidden text-ink-2 lg:inline-flex"
			icon="arrow-square-out"
			label={t`Open in its own window`}
			onClick={open}
		/>
	);
}
