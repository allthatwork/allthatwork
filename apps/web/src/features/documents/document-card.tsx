import type { DocumentSummary } from "./filter";
import type { SplitPick } from "@/features/applications/components/split-list";
import type { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useInView } from "motion/react";
import { type ComponentProps, type KeyboardEvent, type Ref, useId, useRef, useState } from "react";
import { Badge } from "@reactive-resume/ui/components/badge";
import { Button, buttonVariants } from "@reactive-resume/ui/components/button";
import { Checkbox } from "@reactive-resume/ui/components/checkbox";
import { ContextMenu, ContextMenuTrigger } from "@reactive-resume/ui/components/context-menu";
import { DropdownMenu, DropdownMenuTrigger } from "@reactive-resume/ui/components/dropdown-menu";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { Skeleton } from "@reactive-resume/ui/components/skeleton";
import { cn } from "@reactive-resume/utils/style";
import { DocumentMenuContent, useDocumentActions } from "./document-actions";
import { DocumentStatusBadge, useDocumentSentAt } from "./document-status";
import { documentKey, formatEdited } from "./filter";
import { InlineNameInput } from "./inline-name-input";
import { letterBodyLines, letterGreeting } from "./letter-preview";
import { useNewDocumentsStore } from "./new-documents";
import { ResumeThumbnail } from "./resume-thumbnail";
import { DataTableCell, DataTableRow } from "@/components/calm/data-table";
import { DocumentThumb } from "@/components/calm/document-thumb";
import { revealOnRowClassName, rowLinkClassName } from "@/components/calm/list-row";
import { StageDot } from "@/components/calm/stage-dot";
import { getStageLabel } from "@/features/applications/stages";
import { useCareerTime } from "@/features/career/shared";
import { createResumePdfBlob } from "@/features/resume/export/pdf-document";
import { ENTER_CLASS, stagger } from "@/libs/motion";
import { orpc } from "@/libs/orpc/client";

export type DocumentItemProps = {
	document: DocumentSummary;
	onTags: (document: DocumentSummary) => void;
	onLink: (document: DocumentSummary) => void;
	/** Position in the library's first appearance, which staggers in; undefined afterwards. */
	introIndex?: number | undefined;
	/** Whether the document is in the selection. */
	selected?: boolean | undefined;
	onSelectedChange?: ((selected: boolean) => void) | undefined;
	/** Something is selected, so clicking a card toggles it instead of opening it. */
	selecting?: boolean | undefined;
	disabled?: boolean | undefined;
};

/** "Resume · edited 16 minutes ago". */
function useDocumentMeta(document: DocumentSummary) {
	const { i18n } = useLingui();
	const { timeZone } = useCareerTime();
	const edited = formatEdited(document.editedAt, i18n.locale, timeZone);
	return document.type === "resume" ? t`Resume · edited ${edited}` : t`Cover letter · edited ${edited}`;
}

/** Opens the document in its editor: resumes and letters share the editor shell. */
function OpenLink({
	document,
	className,
	children,
	label,
	describedBy,
	onSelect,
	disabled,
	dir,
	paper = false,
}: Pick<DocumentItemProps, "document" | "disabled"> & {
	/** The link is the card's page: named `paper` for the layout comparison, which skips what the page draws. */
	paper?: boolean;
	className?: string;
	/** The id of an extra description, such as a letter's opening lines, so equal names stay distinguishable. */
	describedBy?: string | undefined;
	/** "auto" when the link's text is the document's name, so the name keeps its own direction. */
	dir?: "auto";
	children: React.ReactNode;
	label?: string;
	/** While selecting, a click toggles the document instead of opening it. */
	onSelect?: (() => void) | undefined;
}) {
	const markOpened = useNewDocumentsStore((state) => state.markOpened);
	if (disabled)
		return (
			<span aria-disabled={disabled} className={className} dir={dir} data-design={paper ? "paper" : undefined}>
				{children}
			</span>
		);
	const onClick = (event: React.MouseEvent) => {
		if (!onSelect) return markOpened(document.id);
		event.preventDefault();
		onSelect();
	};
	const common = {
		"aria-label": label,
		"aria-describedby": describedBy,
		title: document.name,
		"data-design": paper ? "paper" : undefined,
		className,
		onClick,
		dir,
	};

	return document.type === "resume" ? (
		<Link to="/builder/$resumeId" params={{ resumeId: document.id }} {...common}>
			{children}
		</Link>
	) : (
		<Link to="/builder/letter/$coverLetterId" params={{ coverLetterId: document.id }} {...common}>
			{children}
		</Link>
	);
}

/** Enter commits, Esc cancels, and leaving the field commits. */
function RenameInput({ document, onDone }: { document: DocumentSummary; onDone: () => void }) {
	const actions = useDocumentActions();
	return <InlineNameInput name={document.name} onSave={(value) => actions.rename(document, value)} onDone={onDone} />;
}

/**
 * A letter's page, rendered as resumes are. Its opening words also go to the screen reader, so two equally named
 * letters can be told apart: read once the card nears the viewport and cached until the content changes (`editedAt`).
 */
function LetterThumbnail({
	document,
	descriptionId,
	unavailable,
}: {
	document: DocumentSummary;
	descriptionId: string;
	unavailable?: ComponentProps<typeof ResumeThumbnail>["unavailable"];
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const isInView = useInView(containerRef, { amount: 0.1, margin: "240px" });
	const options = orpc.coverLetters.getById.queryOptions({ input: { id: document.id } });
	// A content edit moves `editedAt`, so the preview fetches the new letter instead of showing a stale one.
	const letterQuery = {
		...options,
		queryKey: [...options.queryKey, new Date(document.editedAt).getTime()],
		staleTime: "static" as const,
	};
	const letter = useQuery({ ...letterQuery, enabled: document.type === "letter" && isInView });
	const recipient = document.recipient;
	const greeting = letter.data ? letterGreeting(letter.data.greeting) : null;
	const lines = letter.data ? letterBodyLines(letter.data.content) : [];
	const empty = letter.isSuccess && !greeting && lines.length === 0;
	const preview = [greeting, lines[0]].filter(Boolean).join(" ");
	// In the Split preview the page says when it can't be drawn (and offers Try again); the words here only describe it.
	const status = letter.isError && !unavailable ? t`Preview unavailable` : empty ? t`Empty letter` : "";
	const description = [recipient ? `${recipient}.` : "", preview, status].filter(Boolean).join(" ");

	return (
		<>
			{/* Hidden from screen readers as a card's page; the preview's Try again stays reachable. */}
			<div
				ref={containerRef}
				aria-hidden={unavailable ? undefined : true}
				className={unavailable ? "w-full" : "size-full"}
			>
				<ResumeThumbnail
					resume={document}
					unavailable={unavailable}
					natural={Boolean(unavailable)}
					renderPdf={async (queryClient) => {
						const { createLetterWordsForLocale, letterPageData } = await import("@/features/letters/compose");
						const item = await queryClient.fetchQuery(letterQuery);
						const words = await createLetterWordsForLocale(item.style.metadata.page.locale);
						return createResumePdfBlob(
							letterPageData(item, words),
							{ includeCoverLetterHeader: true },
							{ previewOnly: true },
						);
					}}
				/>
			</div>
			{/* Outside the aria-hidden page: the link's accessible name stays the document name, and this reads the
			    letter's own opening words so two equally named letters remain distinguishable. */}
			<span id={descriptionId} className="sr-only">
				{description}
			</span>
		</>
	);
}

const isTouch = (event: Event | undefined) =>
	!!event && (event.type.startsWith("touch") || ("pointerType" in event && event.pointerType === "touch"));

/**
 * On touch, a long press selects the document instead of opening its context menu, as in the mobile app; the ⋯ menu
 * keeps every action. Base UI times the press (500ms, cancelled by a 10px move); the tap that ends it is swallowed so
 * it doesn't open the document or toggle it straight back.
 */
function useLongPressSelect(onSelectedChange: ((selected: boolean) => void) | undefined) {
	const swallowClick = useRef(false);
	const onOpenChange = (open: boolean, details: ContextMenuPrimitive.Root.ChangeEventDetails) => {
		if (!open || !onSelectedChange || !isTouch(details.event)) return;
		details.cancel();
		swallowClick.current = true;
		setTimeout(() => (swallowClick.current = false), 800);
		navigator.vibrate?.(10);
		onSelectedChange(true);
	};
	const onClickCapture = (event: React.MouseEvent) => {
		if (!swallowClick.current) return;
		swallowClick.current = false;
		event.preventDefault();
		event.stopPropagation();
	};
	return { onOpenChange, onClickCapture };
}

/** Appears on hover and focus; stays while its menu is open. Touch has no hover, so it always shows there. */
const revealOnCardClassName =
	"opacity-0 transition-opacity duration-quick group-focus-within/card:opacity-100 group-hover/card:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100";

/** What sits beside the status badge: New, a lock that isn't a sent one, and the job or recipient the document is for. */
function DocumentNotes({ document, isNew, showFor }: { document: DocumentSummary; isNew: boolean; showFor: boolean }) {
	const sentAt = useDocumentSentAt(document);
	// One inline box, so the icon and its words truncate together.
	const quiet = "min-w-0 truncate text-[13px]/5 text-ink-3";
	const icon = "me-[5px] inline-block align-[-2px]";
	return (
		<>
			{isNew && (
				<Badge variant="solid">
					<Trans>New</Trans>
				</Badge>
			)}
			{/* A sent document's badge already carries the lock. */}
			{document.isLocked && sentAt === null && (
				<span className={quiet}>
					<Icon name="lock-simple" size={14} className={icon} />
					<Trans>Locked</Trans>
				</span>
			)}
			{showFor && <ForNote document={document} />}
		</>
	);
}

/** "For Lumen" (the job it is linked to) or a letter's "To Kiln Studio". */
function ForNote({ document, className }: { document: DocumentSummary; className?: string }) {
	const quiet = cn("min-w-0 truncate text-[13px]/5 font-normal text-ink-3", className);
	const icon = "me-[5px] inline-block align-[-2px]";
	if (document.application)
		return (
			<span className={quiet} dir="auto">
				<Icon name="briefcase" size={14} className={icon} />
				<Trans comment="The job a document is for, under its name in the library">
					For {document.application.company}
				</Trans>
			</span>
		);
	if (!document.recipient) return null;
	return (
		<span className={quiet}>
			<Icon name="envelope-simple" size={14} className={icon} />
			<Trans comment="A letter's recipient under its name in the library">To {document.recipient}</Trans>
		</span>
	);
}

/**
 * What a card, a row and the Split preview share: renaming in place (asked for from the menu, or for a document just
 * made) and the options menu's actions.
 */
function useDocumentItem(
	document: DocumentSummary,
	onTags: DocumentItemProps["onTags"],
	onLink: DocumentItemProps["onLink"],
) {
	const openDocument = useOpenDocument();
	const requestedRename = useNewDocumentsStore((state) => state.renameId === document.id);
	const [localRenaming, setLocalRenaming] = useState(false);
	const setRenaming = (value: boolean) => {
		setLocalRenaming(value);
		if (!value && requestedRename) useNewDocumentsStore.getState().requestRename(null);
	};
	const menuProps = {
		document,
		onOpen: () => openDocument(document),
		onRename: () => setRenaming(true),
		onTags: () => onTags(document),
		onLink: () => onLink(document),
	};
	return { renaming: localRenaming || requestedRename, setRenaming, menuProps };
}

/** A card: the real first page, the name in full, "Resume · edited 16 minutes ago", then the status and the job. */
export function DocumentCard({
	document,
	onTags,
	onLink,
	introIndex,
	selected = false,
	onSelectedChange,
	selecting = false,
	disabled = false,
}: DocumentItemProps) {
	const descriptionId = useId();
	const item = useDocumentItem(document, onTags, onLink);
	const { renaming, setRenaming } = item;
	const isNew = useNewDocumentsStore((state) => state.ids.includes(document.id));
	const meta = useDocumentMeta(document);
	const menuProps = {
		...item.menuProps,
		onSelect: onSelectedChange && !selected ? () => onSelectedChange(true) : undefined,
	};
	const longPress = useLongPressSelect(onSelectedChange);

	return (
		<ContextMenu onOpenChange={longPress.onOpenChange}>
			<ContextMenuTrigger
				onClickCapture={longPress.onClickCapture}
				render={
					<article
						data-document-key={documentKey(document)}
						style={introIndex === undefined ? undefined : stagger(introIndex)}
						className={cn(
							// Paper, name, detail, status: the rows are the grid's, so every card in a row lines up.
							"group/card row-span-4 grid min-w-0 grid-rows-subgrid gap-0 pb-8",
							introIndex !== undefined && ENTER_CLASS,
							isNew && "animate-arrive",
						)}
					/>
				}
			>
				<div className="relative">
					<OpenLink
						document={document}
						disabled={disabled}
						paper
						label={document.name}
						describedBy={document.type === "letter" ? descriptionId : undefined}
						onSelect={selecting && onSelectedChange ? () => onSelectedChange(!selected) : undefined}
						className={cn(
							"relative block aspect-page overflow-hidden rounded-paper bg-paper shadow-[var(--shadow-1),0_0_0_1px_var(--line)] transition-shadow duration-quick ease-enter [-webkit-touch-callout:none] group-focus-within/card:shadow-[var(--shadow-2),0_0_0_1px_var(--line-2)] group-hover/card:shadow-[var(--shadow-2),0_0_0_1px_var(--line-2)]",
							selected && "shadow-[0_0_0_2px_var(--accent),var(--shadow-1)]!",
						)}
					>
						{document.type === "resume" ? (
							<ResumeThumbnail resume={document} />
						) : (
							<LetterThumbnail document={document} descriptionId={descriptionId} />
						)}
					</OpenLink>
					{/* On the paper, which is white in both themes: these two controls keep paper inks. */}
					<span className="absolute end-2.5 top-2.5 flex items-center gap-2">
						{onSelectedChange && (
							<Checkbox
								disabled={disabled}
								checked={selected}
								onCheckedChange={onSelectedChange}
								aria-label={t`Select ${document.name}`}
								className={cn(
									"not-data-checked:border-control-border not-data-checked:bg-raised",
									// Touch has no hover: there the box appears once a long press starts selecting.
									!selecting && cn(revealOnCardClassName, "pointer-coarse:hidden"),
								)}
							/>
						)}
						<span className={cn("flex", !selecting && revealOnCardClassName)}>
							<DropdownMenu>
								<DropdownMenuTrigger
									disabled={disabled}
									render={
										<IconButton
											icon="dots-three"
											size="icon-sm"
											label={t`Options for ${document.name}`}
											className="bg-raised text-ink-2 shadow-[inset_0_0_0_1px_var(--line-2)] hover:bg-sunken hover:text-ink"
										/>
									}
								/>
								{!disabled && <DocumentMenuContent {...menuProps} />}
							</DropdownMenu>
						</span>
					</span>
				</div>

				{renaming && !disabled ? (
					<div className="mt-3">
						<RenameInput document={document} onDone={() => setRenaming(false)} />
					</div>
				) : (
					// Right under the page's h1: an h2, so heading levels don't skip. Two lines, so a long name reads in full.
					<h2 dir="auto" className="mt-3 line-clamp-2 t-row-title [overflow-wrap:anywhere]">
						{document.name}
					</h2>
				)}
				<span className="mt-0.5 truncate t-small text-ink-3">{meta}</span>
				<span className="mt-2 flex min-h-5 min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
					<DocumentStatusBadge document={document} />
					<DocumentNotes document={document} isNew={isNew} showFor />
				</span>
			</ContextMenuTrigger>
			{!disabled && <DocumentMenuContent {...menuProps} variant="context" />}
		</ContextMenu>
	);
}

/** The list view's row: Name with its status, Type, Application with its stage, Edited, ⋯. */
export function DocumentRow({
	document,
	onTags,
	onLink,
	introIndex,
	selected = false,
	onSelectedChange,
	selecting = false,
	disabled = false,
}: DocumentItemProps) {
	const { i18n } = useLingui();
	const { renaming, setRenaming, menuProps } = useDocumentItem(document, onTags, onLink);
	const isNew = useNewDocumentsStore((state) => state.ids.includes(document.id));
	const longPress = useLongPressSelect(onSelectedChange);
	const { timeZone } = useCareerTime();
	// A column value starts its cell: "Yesterday", "Tuesday".
	const edited = formatEdited(document.editedAt, i18n.locale, timeZone);
	const meta = useDocumentMeta(document);

	return (
		<ContextMenu onOpenChange={longPress.onOpenChange}>
			<ContextMenuTrigger
				onClickCapture={longPress.onClickCapture}
				render={
					<DataTableRow
						selected={selected}
						data-document-key={documentKey(document)}
						aria-disabled={disabled}
						style={introIndex === undefined ? undefined : stagger(introIndex)}
						className={cn(
							"max-sm:min-h-16",
							selecting && "max-sm:[--cols:36px_minmax(0,1fr)_44px]",
							introIndex !== undefined && ENTER_CLASS,
						)}
					/>
				}
			>
				{onSelectedChange && (
					<DataTableCell className={cn("justify-center", !selecting && "max-sm:hidden")}>
						<Checkbox
							disabled={disabled}
							checked={selected}
							onCheckedChange={onSelectedChange}
							aria-label={t`Select ${document.name}`}
							className={cn(
								"z-10",
								// The box shows on hover or focus and stays while anything is selected. Touch: a long press selects.
								!selecting && cn(revealOnRowClassName, "pointer-coarse:hidden"),
							)}
						/>
					</DataTableCell>
				)}
				<DataTableCell header className="gap-3.5">
					<DocumentThumb kind={document.type} />
					{/* Beside the name from 640; under it on phones, where the name needs the whole line. */}
					<span className="flex min-w-0 flex-1 items-center gap-3.5 max-sm:flex-col max-sm:items-start max-sm:gap-0.5">
						{renaming && !disabled ? (
							<span className="relative z-10 min-w-0 flex-1">
								<RenameInput document={document} onDone={() => setRenaming(false)} />
							</span>
						) : (
							<OpenLink
								document={document}
								disabled={disabled}
								dir="auto"
								onSelect={selecting && onSelectedChange ? () => onSelectedChange(!selected) : undefined}
								className={cn("line-clamp-2 max-w-full min-w-0 t-row-title sm:truncate", rowLinkClassName)}
							>
								{document.name}
							</OpenLink>
						)}
						{/* Phones have no columns: the kind, the edit and the job go under the name (M1). */}
						<span className="t-small text-ink-3 sm:hidden">{meta}</span>
						<span className="flex max-w-full shrink-0 items-center gap-2.5 max-sm:mt-1">
							<DocumentStatusBadge document={document} />
							<DocumentNotes document={document} isNew={isNew} showFor={false} />
							<ForNote document={document} className="sm:hidden" />
						</span>
					</span>
				</DataTableCell>
				<DataTableCell className="text-sm max-sm:hidden">
					<span>{document.type === "resume" ? <Trans>Resume</Trans> : <Trans>Cover letter</Trans>}</span>
				</DataTableCell>
				<DataTableCell className="max-sm:hidden">
					{document.application ? (
						<>
							<StageDot status={document.application.status} className="min-w-0 gap-2 text-sm">
								<span dir="auto" className="truncate">
									{document.application.company}
								</span>
							</StageDot>
							<span className="shrink-0 t-small text-ink-3">· {getStageLabel(document.application.status)}</span>
						</>
					) : (
						<span className="t-small text-ink-3">
							<Trans>Not linked</Trans>
						</span>
					)}
				</DataTableCell>
				<DataTableCell className="max-sm:hidden">
					<span className="t-small whitespace-nowrap text-ink-3">
						{edited.charAt(0).toLocaleUpperCase(i18n.locale) + edited.slice(1)}
					</span>
				</DataTableCell>
				<DataTableCell>
					<DropdownMenu>
						<DropdownMenuTrigger
							disabled={disabled}
							render={
								<IconButton
									icon="dots-three"
									size="icon-sm"
									label={t`Options for ${document.name}`}
									className="relative z-10 text-ink-2"
								/>
							}
						/>
						{!disabled && <DocumentMenuContent {...menuProps} />}
					</DropdownMenu>
				</DataTableCell>
			</ContextMenuTrigger>
			{!disabled && <DocumentMenuContent {...menuProps} variant="context" />}
		</ContextMenu>
	);
}

/** Open from a menu: resumes in the editor, letters in the letter editor. */
function useOpenDocument() {
	const navigate = useNavigate();
	return (document: DocumentSummary) => {
		useNewDocumentsStore.getState().markOpened(document.id);
		if (document.type === "letter") {
			void navigate({ to: "/builder/letter/$coverLetterId", params: { coverLetterId: document.id } });
			return;
		}
		void navigate({ to: "/builder/$resumeId", params: { resumeId: document.id } });
	};
}

type DocumentSplitRowProps = {
	document: DocumentSummary;
	selected: boolean;
	disabled?: boolean | undefined;
	buttonRef: Ref<HTMLButtonElement>;
	onStep: (direction: number) => void;
	onPick: (how: SplitPick) => void;
};

/**
 * A Split row: the paper icon, the name, its type and job, and when it was edited. A click selects it (a phone opens its
 * preview); the arrow keys step through the rows and the preview follows; Enter goes into the preview.
 */
export function DocumentSplitRow({
	document,
	selected,
	disabled = false,
	buttonRef,
	onStep,
	onPick,
}: DocumentSplitRowProps) {
	const { i18n } = useLingui();
	const { timeZone } = useCareerTime();
	const edited = formatEdited(document.editedAt, i18n.locale, timeZone);
	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			onStep(event.key === "ArrowDown" ? 1 : -1);
		} else if (event.key === "Enter") {
			event.preventDefault();
			onPick("enter");
		}
	};

	return (
		<li data-document-key={documentKey(document)}>
			<button
				type="button"
				ref={buttonRef}
				data-split-row
				disabled={disabled}
				aria-current={selected ? "true" : undefined}
				aria-keyshortcuts="ArrowDown ArrowUp Enter"
				onClick={() => onPick("click")}
				onKeyDown={onKeyDown}
				className={cn(
					"flex w-full items-start gap-3 rounded-lg border border-transparent px-2.5 py-2.5 text-start transition-colors duration-quick disabled:opacity-60",
					"focus-visible:outline-focus hover:bg-surface focus-visible:outline-2 focus-visible:-outline-offset-2",
					selected && "border-accent/30 bg-accent-soft hover:bg-accent-soft",
				)}
			>
				<DocumentThumb kind={document.type} />
				<span className="grid min-w-0 flex-1 gap-0.5">
					<span
						dir="auto"
						className={cn(
							"text-[15px]/[22px] font-semibold [overflow-wrap:anywhere]",
							selected ? "text-accent-text" : "text-ink",
						)}
					>
						{document.name}
					</span>
					<span className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-2">
						{document.type === "resume" ? <Trans>Resume</Trans> : <Trans>Cover letter</Trans>}
						{document.application && (
							<>
								{" · "}
								<bdi>{document.application.company}</bdi>
							</>
						)}
					</span>
					<span className="text-[13px]/[18px] font-medium [overflow-wrap:anywhere] text-accent-text">
						<Trans comment="When a document was last edited, in the Split list: Edited 16 minutes ago">
							Edited {edited}
						</Trans>
					</span>
				</span>
			</button>
		</li>
	);
}

type DocumentDetailProps = Pick<DocumentItemProps, "document" | "onTags" | "onLink"> & {
	/** The rows are still loading: nothing of this document shows (its name, actions or page) until they answer. */
	loading?: boolean | undefined;
};

/**
 * The Split preview: the name, Open editor and the options, above the document's first page as its template draws it,
 * white in both themes and in the page's own proportions (A4 or US Letter). Only this page is rendered at reading size;
 * a failure offers Try again, and Open editor still works.
 */
export function DocumentDetail({ document, onTags, onLink, loading = false }: DocumentDetailProps) {
	const descriptionId = useId();
	const { renaming, setRenaming, menuProps } = useDocumentItem(document, onTags, onLink);
	const unavailable = (retry: () => void) => (
		<div className="absolute inset-0 grid place-content-center justify-items-center gap-3 bg-sunken p-6 text-center">
			<p className="text-sm text-ink-2">
				<Trans>Preview unavailable</Trans>
			</p>
			<Button variant="secondary" size="sm" onClick={retry}>
				<Trans>Try again</Trans>
			</Button>
		</div>
	);
	const paper =
		"relative mx-auto w-full max-w-[560px] overflow-hidden rounded-paper bg-paper shadow-[var(--shadow-1),0_0_0_1px_var(--line)]";

	return (
		<div className="grid content-start gap-5 px-5 pt-5 pb-8 sm:px-8 sm:pt-7">
			<div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2">
				{renaming ? (
					// A name being typed stays, loading or not.
					<div className="min-w-0 flex-1">
						<RenameInput document={document} onDone={() => setRenaming(false)} />
					</div>
				) : loading ? (
					<Skeleton className="h-8 w-1/2" />
				) : (
					<h2
						tabIndex={-1}
						dir="auto"
						data-detail-heading
						className="min-w-0 flex-1 t-page-title [overflow-wrap:anywhere] outline-none"
					>
						{document.name}
					</h2>
				)}
				{!loading && (
					<span className="flex items-center gap-1">
						<OpenLink document={document} className={buttonVariants()}>
							<Trans>Open editor</Trans>
						</OpenLink>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={<IconButton icon="dots-three" label={t`Options for ${document.name}`} className="text-ink-2" />}
							/>
							<DocumentMenuContent {...menuProps} />
						</DropdownMenu>
					</span>
				)}
			</div>
			{loading ? (
				<div aria-busy="true" className={cn(paper, "aspect-page")}>
					<Skeleton className="absolute inset-0 rounded-none" />
				</div>
			) : (
				<figure
					aria-label={document.name}
					aria-describedby={document.type === "letter" ? descriptionId : undefined}
					data-design="paper"
					className={paper}
				>
					{document.type === "resume" ? (
						<ResumeThumbnail resume={document} unavailable={unavailable} natural />
					) : (
						<LetterThumbnail document={document} descriptionId={descriptionId} unavailable={unavailable} />
					)}
				</figure>
			)}
		</div>
	);
}
