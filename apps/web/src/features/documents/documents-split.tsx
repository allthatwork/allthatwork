import type { DocumentSplitPick } from "./document-card";
import type { DocumentSummary } from "./filter";
import type { KeyboardEvent, RefObject } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { DocumentDetail, DocumentSplitRow } from "./document-card";
import { documentKey } from "./filter";
import { SplitFrame } from "@/components/calm/split-frame";
import { nextSelection } from "@/features/applications/components/split-list";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { getAccountId } from "@/libs/auth/account-scope";
import { readPreference, writePreference } from "@/libs/device-preference";

/**
 * What Split keeps for this tab and account, so coming back from the editor lands where it left: the selected document
 * (type and id), whether its preview was open (phones), where the page and the list pane were scrolled, and which
 * filters and page of results they belong to. Keys and offsets only.
 */
export type DocumentsSplitMemory = {
	key: string | null;
	open: boolean;
	top: number;
	listTop: number;
	filterKey: string;
	offset: number;
};

export const DOCUMENTS_SPLIT_PREFIX = "documents-split:";
const tabKey = (accountId: string) => `${DOCUMENTS_SPLIT_PREFIX}${accountId}`;
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** What Split kept for these filters in this tab, or null when it kept nothing for them (another search wins). */
export function readDocumentsSplit(accountId: string, filterKey: string): DocumentsSplitMemory | null {
	try {
		const value = JSON.parse(readPreference(tabKey(accountId), "sessionStorage") ?? "null") as Partial<
			Record<keyof DocumentsSplitMemory, unknown>
		> | null;
		if (!value || value.filterKey !== filterKey) return null;
		return {
			key: typeof value.key === "string" ? value.key : null,
			open: value.open === true,
			top: number(value.top),
			listTop: number(value.listTop),
			filterKey,
			offset: number(value.offset),
		};
	} catch {
		return null;
	}
}

type DocumentsSplitProps = {
	accountId: string;
	/** The documents the filters show, in the library's order. */
	documents: readonly DocumentSummary[];
	/** The rows are the answer to the current filters; otherwise they're the last answer, still loading. */
	current: boolean;
	filterKey: string;
	offset: number;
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
	containerRef,
	onTags,
	onLink,
}: DocumentsSplitProps) {
	const [remembered] = useState(() => readDocumentsSplit(accountId, filterKey));
	const [selectedKey, setSelectedKey] = useState(remembered?.key ?? null);
	const [detailOpen, setDetailOpen] = useState(remembered?.open ?? false);
	// Unknown until the frame has measured itself: nothing is selected for the reader before then.
	const [wide, setWide] = useState<boolean | null>(null);
	const pageTop = useRef(remembered?.top ?? 0);
	const listRef = useRef<HTMLElement>(null);
	const listTop = useRef(remembered?.listTop ?? 0);
	const restored = useRef(false);
	const wasOpen = useRef(false);
	const enterDetail = useRef(false);
	const buttons = useRef(new Map<string, HTMLButtonElement>());

	const keys = documents.map(documentKey);
	const [seen, setSeen] = useState<readonly string[]>(keys);
	if (current && seen.join() !== keys.join()) {
		setSeen(keys);
		if (selectedKey !== null && !keys.includes(selectedKey)) {
			setSelectedKey(nextSelection(seen, keys, selectedKey));
			// A phone shows the next document only when it's tapped: back to the list.
			if (wide !== true) setDetailOpen(false);
		}
	} else if (current && selectedKey !== null && !keys.includes(selectedKey) && !seen.includes(selectedKey)) {
		// Kept from before but gone since (trashed from the editor): start from the top.
		setSelectedKey(null);
		setDetailOpen(false);
	} else if (wide === true && selectedKey === null && keys[0]) setSelectedKey(keys[0]);

	const record = useRef<() => void>(() => undefined);
	useLayoutEffect(() => {
		record.current = () =>
			writePreference(
				tabKey(accountId),
				JSON.stringify({
					key: selectedKey,
					open: detailOpen,
					top: pageTop.current,
					listTop: listTop.current,
					filterKey,
					offset,
				} satisfies DocumentsSplitMemory),
				"sessionStorage",
			);
	});
	useEffect(() => record.current(), [accountId, selectedKey, detailOpen, filterKey, offset]);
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
	const heading = () => containerRef.current?.querySelector<HTMLElement>("[data-detail-heading]");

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

	const pick = (document: DocumentSummary, how: DocumentSplitPick) => {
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
	// Esc leaves the preview for the list, once whatever is open inside it (a menu, a dialog, a rename) has had it.
	const onDetailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented || isEditableElementFocused()) return;
		event.preventDefault();
		if (wide === false) setDetailOpen(false);
		else row(selectedKey)?.focus();
	};

	const selected = documents.find((document) => documentKey(document) === selectedKey);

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
					// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- catches Esc as it bubbles from the controls inside the preview
					<div onKeyDown={onDetailKeyDown} className="min-h-full">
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
						{selected ? (
							// One preview per document: another one starts empty, never with the last one's page.
							<DocumentDetail
								key={selectedKey}
								document={selected}
								loading={!current}
								onTags={onTags}
								onLink={onLink}
							/>
						) : (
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
