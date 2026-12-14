import type { DocumentSummary } from "./filter";
import type { SplitPick } from "@/features/applications/components/split-list";
import type { KeyboardEvent, RefObject } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { DocumentDetail, DocumentSplitRow } from "./document-card";
import { documentKey } from "./filter";
import { useNewDocumentsStore } from "./new-documents";
import { readDocumentsSplit, writeDocumentsSplit } from "./split-memory";
import { SplitFrame } from "@/components/calm/split-frame";
import { nextSelection } from "@/features/applications/components/split-list";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { getAccountId } from "@/libs/auth/account-scope";

/** Where an Esc belongs to something open inside the preview, not to the preview. */
const POPUP = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';

type DocumentsSplitProps = {
	accountId: string;
	/** The documents the filters show, in the library's order. */
	documents: readonly DocumentSummary[];
	/** The rows are the answer to the current filters; otherwise they're the last answer, still loading. */
	current: boolean;
	filterKey: string;
	offset: number;
	/** How many documents the filters match, across every page. */
	total: number;
	/** Shows another page of results. */
	onOffsetChange: (offset: number) => void;
	/** A type, search, tag or Public filter is on. */
	filtered: boolean;
	/** Clears the type, search, tags and Public, keeping the sort. */
	onClearFilters: () => void;
	/** Holds the rows, for the removal motion and the search field's Down arrow. */
	containerRef: RefObject<HTMLDivElement | null>;
	onTags: (document: DocumentSummary) => void;
	onLink: (document: DocumentSummary) => void;
};

/**
 * Documents in Split: the rows beside the selected document's first page, in the shared split frame. Wide screens
 * select the first row; phones show a preview only once a row is tapped, and Back returns to the list. A selection that
 * goes (trashed, archived, filtered out) moves to the next row, else the previous one.
 */
export function DocumentsSplit({
	accountId,
	documents,
	current,
	filterKey,
	offset,
	total,
	onOffsetChange,
	filtered,
	onClearFilters,
	containerRef,
	onTags,
	onLink,
}: DocumentsSplitProps) {
	const [remembered] = useState(() => readDocumentsSplit(accountId, filterKey));
	// The document just edited wins over the row that was selected before.
	const [selectedKey, setSelectedKey] = useState(() => {
		const opened = documents.find((document) => document.id === remembered?.opened);
		return opened ? documentKey(opened) : (remembered?.key ?? null);
	});
	const [detailOpen, setDetailOpen] = useState(remembered?.open ?? false);
	// Unknown until the frame has measured itself: nothing is selected for the reader before then.
	const [wide, setWide] = useState<boolean | null>(null);
	const [touched, setTouched] = useState<readonly string[]>([]);
	const pageTop = useRef(remembered?.top ?? 0);
	const listRef = useRef<HTMLElement>(null);
	const listTop = useRef(remembered?.listTop ?? 0);
	const restored = useRef(false);
	const wasOpen = useRef(false);
	const enterDetail = useRef(false);
	const buttons = useRef(new Map<string, HTMLButtonElement>());

	const keys = documents.map(documentKey);
	// The rows as they were when this tab left, so a document trashed meanwhile (from its editor) gives way to the next.
	const [seen, setSeen] = useState<readonly string[]>(() => remembered?.keys ?? keys);
	// The document just opened in its editor, until it's found; an explicit destination. One fewer document than before
	// means it was trashed: the rules below pick the next row. Edited on a later page under Last edited, it has moved to
	// the top, so the first page is fetched. Hidden by the filters (one just made, imported or found elsewhere), the
	// filters are cleared to show it.
	const [want, setWant] = useState(remembered?.opened ?? null);
	const wanted = want ? documents.find((document) => document.id === want) : undefined;
	const missing = want !== null && !wanted && !(remembered?.total !== undefined && total < remembered.total);
	const lastEdited = filterKey.endsWith(',"edited"]');
	const moved = missing && offset > 0 && lastEdited && total === remembered?.total;
	const hidden = missing && !moved && filtered;
	// Duplicate's Rename (on its toast) asks for the copy's name: the copy is selected and its preview opened to take it.
	const renameId = useNewDocumentsStore((state) => state.renameId);
	const [renameShown, setRenameShown] = useState<string | null>(null);
	const renaming =
		renameId && renameId !== renameShown ? documents.find((document) => document.id === renameId) : undefined;
	if (current && renaming) {
		setRenameShown(renameId);
		setSeen(keys);
		setSelectedKey(documentKey(renaming));
		setDetailOpen(true);
	} else if (current && wanted) {
		setWant(null);
		setSeen(keys);
		setSelectedKey(documentKey(wanted));
	} else if (current && (moved || hidden)) {
		// Waiting for the first page, or for the rows without filters.
	} else if (current && want !== null) {
		// Not here, not moved and not hidden: gone, so the rules below pick the row.
		setWant(null);
	} else if (current && seen.join() !== keys.join()) {
		setSeen(keys);
		if (selectedKey !== null && !keys.includes(selectedKey)) {
			setSelectedKey(nextSelection(seen, keys, selectedKey));
			// A phone shows the next document only when it's tapped: back to the list.
			if (wide !== true) setDetailOpen(false);
		}
	} else if (wide === true && selectedKey === null && keys[0]) setSelectedKey(keys[0]);

	useEffect(() => {
		if (current && moved) onOffsetChange(0);
		else if (current && hidden) onClearFilters();
	}, [current, moved, hidden, onOffsetChange, onClearFilters]);

	const record = useRef<() => void>(() => undefined);
	useLayoutEffect(() => {
		record.current = () =>
			writeDocumentsSplit(accountId, {
				key: selectedKey,
				keys,
				total,
				opened: null,
				open: detailOpen,
				top: pageTop.current,
				listTop: listTop.current,
				filterKey,
				offset,
			});
	});
	useEffect(() => record.current(), [accountId, selectedKey, detailOpen, filterKey, offset, total]);
	// Written again when the page goes (the editor, a reload), with the scroll positions as they were then.
	useEffect(() => {
		// Signing out leaves the page too: nothing is written for an account that is no longer the tab's.
		const save = () => {
			if (getAccountId() === accountId) record.current();
		};
		window.addEventListener("pagehide", save);
		return () => {
			window.removeEventListener("pagehide", save);
			save();
		};
	}, [accountId]);
	useLayoutEffect(() => {
		const pane = listRef.current;
		if (!wide || !pane) return;
		const onScroll = () => {
			listTop.current = pane.scrollTop;
		};
		pane.addEventListener("scroll", onScroll, { passive: true });
		return () => pane.removeEventListener("scroll", onScroll);
	}, [wide]);
	// A phone's list is the page: where it was scrolled is kept while a preview is open.
	useEffect(() => {
		if (wide !== false || detailOpen) return;
		const onScroll = () => {
			pageTop.current = window.scrollY;
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, [wide, detailOpen]);

	const row = (key: string | null) => (key ? buttons.current.get(key) : undefined);
	const heading = () =>
		containerRef.current?.querySelector<HTMLElement>("[data-split-detail]:not([hidden]) [data-detail-heading]");

	// Once the frame knows its width, on coming back: the list where it was left, with the selected row in view and
	// focused, so the keyboard carries on from it.
	useLayoutEffect(() => {
		if (restored.current || wide === null || documents.length === 0) return;
		restored.current = true;
		if (!remembered) return;
		if (wide && listRef.current) listRef.current.scrollTop = remembered.listTop;
		else if (!detailOpen) window.scrollTo(0, remembered.top);
		const open = row(selectedKey);
		if (wide || !detailOpen) open?.scrollIntoView?.({ block: "nearest" });
		if (!detailOpen || wide) open?.focus({ preventScroll: true });
	});

	// The selected row stays in view as the selection moves, without moving focus.
	useEffect(() => {
		if (wide) row(selectedKey)?.scrollIntoView?.({ block: "nearest" });
	}, [selectedKey, wide]);

	// Into the preview once it shows (Enter, or a tap on a phone). Back to the list on a phone: the list where it was,
	// and focus on the selected row.
	useLayoutEffect(() => {
		if (enterDetail.current) {
			enterDetail.current = false;
			heading()?.focus();
		}
		const closed = wasOpen.current && !detailOpen;
		wasOpen.current = detailOpen && wide === false;
		if (!closed) return;
		window.scrollTo(0, pageTop.current);
		const open = row(selectedKey);
		open?.focus({ preventScroll: true });
		open?.scrollIntoView?.({ block: "nearest" });
	});

	const pick = (document: DocumentSummary, how: SplitPick) => {
		const key = documentKey(document);
		// Enter on the row already shown beside it: nothing re-renders, so focus goes in now.
		if (how === "enter" && wide === true && key === selectedKey) {
			heading()?.focus();
			return;
		}
		setSelectedKey(key);
		if (wide === false && how !== "step") {
			pageTop.current = window.scrollY;
			setDetailOpen(true);
			enterDetail.current = true;
		} else if (how === "enter") enterDetail.current = true;
	};
	const step = (key: string, direction: number) => {
		const index = keys.indexOf(key);
		const next = documents[Math.max(0, Math.min(documents.length - 1, index + direction))];
		if (!next || documentKey(next) === key) return;
		row(documentKey(next))?.focus();
		pick(next, "step");
	};
	// Esc leaves the preview for the list, unless it is closing something open inside it (a menu, from its button or from
	// within, a dialog, a rename). Seen on the way in: a control's tooltip takes Esc for itself, and nothing above it would
	// hear it after its menu has closed.
	const onDetailKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || isEditableElementFocused() || !(event.target instanceof Element)) return;
		if (event.target.closest(POPUP) || event.target.getAttribute("aria-expanded") === "true") return;
		if (wide === false) setDetailOpen(false);
		else row(selectedKey)?.focus();
	};

	const selected = documents.find((document) => documentKey(document) === selectedKey);
	// A preview typed into (a rename the server refused) stays mounted, hidden, after moving on: no typed name is lost.
	const byKey = new Map(documents.map((document) => [documentKey(document), document]));
	const panels = [...touched.filter((key) => key !== selectedKey), ...(selectedKey ? [selectedKey] : [])].filter(
		(key) => byKey.has(key),
	);

	return (
		<div ref={containerRef} className="mt-3 flex min-w-0 flex-col">
			<SplitFrame
				storageKey={`documents-split-width:${accountId}`}
				listLabel={t`Documents`}
				detailLabel={selected ? selected.name : t`Select a document`}
				detailOpen={detailOpen && Boolean(selected)}
				detailKey={selectedKey}
				onWideChange={setWide}
				listRef={listRef}
				list={
					<ul className="grid gap-0.5 p-2 max-[879px]:px-0">
						{documents.map((document) => {
							const key = documentKey(document);
							return (
								<DocumentSplitRow
									key={key}
									document={document}
									selected={key === selectedKey}
									disabled={!current}
									buttonRef={(node) => {
										if (node) buttons.current.set(key, node);
										else buttons.current.delete(key);
									}}
									onStep={(direction) => step(key, direction)}
									onPick={(how) => pick(document, how)}
								/>
							);
						})}
					</ul>
				}
				detail={
					// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- hears Esc on its way to the controls inside the preview
					<div onKeyDownCapture={onDetailKeyDownCapture} className="min-h-full">
						{wide === false && (
							<Button
								variant="ghost"
								size="sm"
								aria-label={t`Back to documents`}
								onClick={() => setDetailOpen(false)}
								className="mb-1 text-accent-text"
							>
								<Icon name="arrow-left" size={18} />
								<Trans>Documents</Trans>
							</Button>
						)}
						{panels.map((key) => (
							// One preview per document: another one starts empty, never with the last one's page.
							// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- notes typing in the rename field inside, it handles no input itself
							<div
								key={key}
								data-split-detail
								hidden={key !== selectedKey}
								onInput={() => setTouched((current) => (current.includes(key) ? current : [...current, key]))}
							>
								<DocumentDetail
									document={byKey.get(key) as DocumentSummary}
									loading={!current && key === selectedKey}
									onTags={onTags}
									onLink={onLink}
								/>
							</div>
						))}
						{!selected && (
							<p className="grid min-h-60 place-items-center p-8 text-sm text-ink-3">
								<Trans>Select a document</Trans>
							</p>
						)}
					</div>
				}
			/>
		</div>
	);
}
