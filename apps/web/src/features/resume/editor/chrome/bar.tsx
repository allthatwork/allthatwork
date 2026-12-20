import type { ReactElement, ReactNode } from "react";
import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Plural, Trans } from "@lingui/react/macro";
import { HotkeysProvider, useHotkey } from "@tanstack/react-hotkeys";
import { useId } from "react";
import { getStateIn } from "@reactive-resume/resume/proposals";
import { Button } from "@reactive-resume/ui/components/button";
import { ButtonGroup } from "@reactive-resume/ui/components/button-group";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { formatShortcut, Kbd } from "@reactive-resume/ui/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@reactive-resume/ui/components/tooltip";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { loadAssistantPanel } from "@/features/assistant/dock";
import { toggleAssistant } from "@/features/assistant/open";
import { useAssistantShortcutEnabled } from "@/features/assistant/shortcut";
import { WindowTag } from "@/features/dorel/window-controls";
import { useWindowStatus } from "@/features/dorel/window-state";
import { showKeyboardShortcuts, useShortcutHelp } from "@/features/keyboard-shortcuts/store";
import { useLetterEditorStore } from "@/features/letters/store";
import { useResumeData, useResumeStore } from "@/features/resume/builder/draft";
import { BackLink, DrawerControls } from "@/features/resume/editor/chrome";
import { pendingProposals } from "@/features/resume/editor/proposals/proposals";
import { useEditorStore } from "@/features/resume/editor/store";

type EditorBarFrameProps = {
	kind?: "resume" | "letter";
	layout: "desktop" | "tablet" | "mobile";
	/** Tablet in landscape: the panel can be pinned beside the page. */
	pinnable: boolean;
	/** The document's name and save state. */
	menu: ReactNode;
	/** The mode switch; phones switch from their tab bar instead. */
	modes: ReactNode;
	/** Undo and Redo, first in the actions. */
	history?: ReactNode;
	/**
	 * The clock opens History in the panel's place (`setHistoryOpen`) when the editor gives its frame a `history`
	 * panel. Without this, it opens the Download & history sheet on History, as before.
	 */
	historyInPanel?: boolean;
	/** Download, after History and the assistant. */
	children: ReactNode;
};

/**
 * The 56px editor bar: back, the document's name and save state · the mode switch, centred · Undo and Redo, History,
 * the assistant and Download, the one accent. Tablet actions take only their own width.
 */
export function EditorBarFrame({
	kind = "resume",
	layout,
	pinnable,
	menu,
	modes,
	history,
	historyInPanel = false,
	children,
}: EditorBarFrameProps) {
	return (
		<header
			data-design="ebar"
			className={cn(
				"grid h-(--editor-bar) items-center gap-2 border-b border-line bg-bg px-3",
				layout === "desktop"
					? "grid-cols-[minmax(0,1fr)_auto_auto] xl:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)]"
					: layout === "tablet"
						? "grid-cols-[minmax(0,1fr)_auto_auto] max-md:gap-1 max-md:px-2"
						: "grid-cols-[minmax(0,1fr)_auto] gap-0 px-1",
			)}
		>
			<div className="flex min-w-0 items-center gap-2">
				<BackLink />
				{layout === "tablet" && <DrawerControls pinnable={pinnable} />}
				<div className="flex min-w-0 flex-col px-1">{menu}</div>
			</div>

			{layout !== "mobile" && modes}

			<div className="flex items-center justify-end gap-1">
				{history}
				{layout === "desktop" && <HistoryButton inPanel={historyInPanel} />}
				<HotkeysProvider scope="editor-dorel">
					<AssistantToggle kind={kind} />
				</HotkeysProvider>
				{layout === "desktop" && (
					<IconButton
						icon="question"
						label={t`Keyboard shortcuts`}
						shortcut="?"
						onClick={(event) => showKeyboardShortcuts(event.currentTarget)}
					/>
				)}
				<span className="ms-1 flex">{children}</span>
			</div>
		</header>
	);
}

/** The clock stands apart from Undo and Redo: it opens the versions, not a step. */
function HistoryButton({ inPanel }: { inPanel: boolean }) {
	const open = useEditorStore((state) => state.historyOpen);

	return (
		<IconButton
			icon="clock-counter-clockwise"
			label={t`Version history`}
			aria-pressed={inPanel ? open : undefined}
			data-history-toggle=""
			className="ms-2 max-xl:hidden"
			onClick={() => {
				const { setHistoryOpen, setSheetTab } = useEditorStore.getState();
				if (inPanel) setHistoryOpen(!open);
				else setSheetTab("history");
			}}
		/>
	);
}

/**
 * The Dorel button: it opens Dorel's panel on This resume (This letter), and closes it (⌘J). The sparkle and the name
 * from 1280 up or with the window tag, the icon alone below. Pending edits are counted and named for screen readers
 * ("Dorel · 2 proposed"). Closing the panel returns focus here (`data-assistant-toggle`).
 */
function AssistantToggle({ kind }: Pick<EditorBarFrameProps, "kind">) {
	const shortcutEnabled = useAssistantShortcutEnabled();
	// The same command is available from the shortcuts dialog in both editors.
	useHotkey(
		"Mod+J",
		() => {
			// Only dismiss known editor overlays. Other forms and confirmation prompts keep their input.
			const help = useShortcutHelp.getState();
			const editor = useEditorStore.getState();
			const dialogs = document.querySelectorAll<HTMLElement>(
				'[role="dialog"]:not([data-ending-style],[data-slot="toast"]),[role="alertdialog"]:not([data-ending-style])',
			);
			const modal = dialogs[0];
			if (dialogs.length > 1 || modal?.getAttribute("role") === "alertdialog") return;
			if (modal && !help.shortcuts && !(editor.sheetTab && modal.dataset.slot === "sheet-content")) {
				const close =
					modal.dataset.slot === "popover-content"
						? document.querySelector<HTMLButtonElement>('[data-editor-download][aria-expanded="true"]')
						: modal.matches("[data-editor-dismissable]") &&
							modal.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]');
				if (!close || close.disabled) return;
				close.click();
			}
			help.close();
			if (editor.sheetTab) editor.setSheetTab(null);
			toggleAssistant(true);
			// A closing overlay can return focus to its opener after the panel has taken focus.
			if (modal)
				requestAnimationFrame(() => {
					const target = useEditorStore.getState().assistantOpen ? "[data-dorel-panel]" : "[data-assistant-toggle]";
					document.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
				});
		},
		{ enabled: shortcutEnabled, requireReset: true, meta: { name: ASSISTANT_NAME } },
	);
	const open = useEditorStore((state) => state.assistantOpen);
	const breakpoint = useBreakpoint();
	const tagId = useId();
	const away = useWindowStatus((state) => state.away);
	const labelled = breakpoint === "wide" || (away && breakpoint === "desktop");
	const data = useResumeData();
	const assistantProposals = useEditorStore((state) => state.assistantProposals);
	const applications = useResumeStore((state) => state.proposalApplications);
	const letterCount = useLetterEditorStore(({ letter, proposalApplications }) =>
		kind === "letter" && letter
			? assistantProposals.filter((edit) => getStateIn(letter.content, edit, proposalApplications) === "pending").length
			: 0,
	);
	const proposed =
		kind === "letter"
			? letterCount
			: data
				? pendingProposals(data, assistantProposals, undefined, applications).length
				: 0;
	const preload = () => void loadAssistantPanel();

	const button = (
		<Button
			variant="secondary"
			size={labelled ? "default" : "icon"}
			aria-label={proposed ? t`${ASSISTANT_NAME} · ${proposed} proposed` : ASSISTANT_NAME}
			aria-describedby={away && labelled ? tagId : undefined}
			aria-pressed={open}
			data-assistant-toggle=""
			onPointerEnter={preload}
			onFocus={preload}
			onClick={() => toggleAssistant()}
			className="aria-pressed:bg-accent-soft aria-pressed:text-accent-text aria-pressed:shadow-none"
		>
			<Icon name="sparkle" className="text-accent-text" />
			{labelled && ASSISTANT_NAME}
			<WindowTag id={tagId} />
			{labelled && proposed > 0 && (
				// The count alone below 1440px, where the bar has no room for the words beside Download.
				<span data-assistant-pending className="rounded-xs bg-accent-soft px-1.5 t-caption text-accent-text">
					<span className="min-[1440px]:hidden">{i18n.number(proposed)}</span>
					<span className="max-[1439px]:hidden">
						<Plural value={proposed} one="# proposed" other="# proposed" />
					</span>
				</span>
			)}
		</Button>
	);
	if (!shortcutEnabled) return button;

	return (
		<Tooltip>
			<TooltipTrigger render={button} />
			<TooltipContent side="bottom">
				{ASSISTANT_NAME}
				<Kbd>{formatShortcut("⌘J")}</Kbd>
			</TooltipContent>
		</Tooltip>
	);
}

type DownloadButtonsProps = {
	busy: boolean;
	onDownload: () => void;
	/** Phones: one icon button. */
	compact: boolean;
	/** Tablets drop the label so the bar fits beside the mode switch; the button keeps its name. */
	iconOnly: boolean;
	disabled?: boolean;
	/** Starts loading the export code before the ▾ is pressed. */
	onPreload?: () => void;
	/**
	 * The ▾ segment as a menu: wrap the given button as the menu's trigger and return the menu. Without it, the ▾
	 * opens the Download & history sheet on Download.
	 */
	renderMore?: (button: ReactElement) => ReactNode;
};

/** Download PDF is the only filled button; the ▾ segment holds every other format. */
export function DownloadButtons({
	busy,
	onDownload,
	compact,
	iconOnly,
	disabled = false,
	onPreload,
	renderMore,
}: DownloadButtonsProps) {
	const setSheetTab = useEditorStore((state) => state.setSheetTab);

	if (compact) {
		return (
			<IconButton
				icon="download-simple"
				label={t`Download PDF`}
				shortcut="⌘P"
				variant="primary"
				disabled={disabled || busy}
				onClick={onDownload}
			/>
		);
	}

	// The boards keep the bar's Download PDF filled behind the Download menu and dialogs (B16, B24, B28): the bar's
	// accent is the editor's, not the view's, so it is exempt from the shared "one accent behind a scrim" rule.
	const more = (
		<Button
			keepAccent
			size="icon"
			disabled={disabled || busy}
			data-editor-download=""
			aria-label={t`More download formats`}
			className="group w-[34px] [--icon-size:16px]"
			onPointerEnter={onPreload}
			onFocus={onPreload}
			onClick={renderMore ? undefined : () => setSheetTab("download")}
		>
			<Icon name="caret-down" className="group-data-popup-open:rotate-180" />
		</Button>
	);

	return (
		<ButtonGroup aria-label={disabled ? t`Download, needs a connection` : t`Download`}>
			<Button
				keepAccent
				loading={busy}
				disabled={disabled}
				size={iconOnly ? "icon" : "default"}
				aria-label={iconOnly ? t`Download PDF` : undefined}
				className={iconOnly ? undefined : "pe-3"}
				onClick={onDownload}
			>
				{!busy && <Icon name="download-simple" />}
				{iconOnly ? null : busy ? <Trans>Preparing…</Trans> : <Trans>Download PDF</Trans>}
			</Button>
			{renderMore ? renderMore(more) : more}
		</ButtonGroup>
	);
}
