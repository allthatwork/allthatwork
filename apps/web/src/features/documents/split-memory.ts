import type { DocumentsSearch, DocumentsView } from "./documents-page";
import { readPreference, writePreference } from "@/libs/device-preference";

/**
 * What Documents in Split keeps for this tab and account, so coming back from the editor lands where it left: the
 * selected document (type and id), whether its preview was open (phones), where the page and the list pane were
 * scrolled, and which filters and page of results they belong to. Keys, offsets and the filters only.
 */
export type DocumentsSplitMemory = {
	key: string | null;
	/** How many documents the filters matched: one fewer on return means the document opened was trashed, not moved. */
	total?: number | undefined;
	/** The rows shown (one page at most), so a selection that went while away gives way to the row after it. */
	keys?: readonly string[] | undefined;
	/** The document last opened in its editor from this tab, by id: an explicit destination, selected on return. */
	opened?: string | null | undefined;
	open: boolean;
	top: number;
	listTop: number;
	/** The filters as the page keys them: `[type, q, tags, public, sort]`. */
	filterKey: string;
	offset: number;
};

const tabKey = (accountId: string) => `documents-split:${accountId}`;
const VIEW_KEY = "documents-view";

/** The last view picked on this device; storage can be unavailable, and then it's the default. */
export function readStoredView(): DocumentsView | null {
	try {
		const stored = window.localStorage.getItem(VIEW_KEY);
		return stored === "list" || stored === "grid" || stored === "split" ? stored : null;
	} catch {
		return null;
	}
}

export function storeView(view: DocumentsView) {
	try {
		window.localStorage.setItem(VIEW_KEY, view);
	} catch {
		// A convenience only.
	}
}
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

function read(accountId: string): Partial<Record<keyof DocumentsSplitMemory, unknown>> | null {
	try {
		return JSON.parse(readPreference(tabKey(accountId), "sessionStorage") ?? "null");
	} catch {
		return null;
	}
}

export function writeDocumentsSplit(accountId: string, memory: DocumentsSplitMemory | null) {
	writePreference(tabKey(accountId), memory && JSON.stringify(memory), "sessionStorage");
}

/** What Split kept for these filters in this tab, or null when it kept nothing for them (another search wins). */
export function readDocumentsSplit(accountId: string, filterKey: string): DocumentsSplitMemory | null {
	const value = read(accountId);
	if (!value || value.filterKey !== filterKey) return null;
	return {
		key: typeof value.key === "string" ? value.key : null,
		total: typeof value.total === "number" ? value.total : undefined,
		keys: Array.isArray(value.keys) ? value.keys.filter((key): key is string => typeof key === "string") : undefined,
		opened: typeof value.opened === "string" ? value.opened : null,
		open: value.open === true,
		top: number(value.top),
		listTop: number(value.listTop),
		filterKey,
		offset: number(value.offset),
	};
}

/**
 * An editor opened a document in this tab (from Split, a search, or one just made): Split selects it on return. Another
 * document than the selected one comes back to the list, not its preview.
 */
export function noteDocumentOpened(accountId: string | null, id: string) {
	const value = accountId === null ? null : read(accountId);
	if (accountId === null || !value) return;
	const same = typeof value.key === "string" && value.key.endsWith(`:${id}`);
	writePreference(
		tabKey(accountId),
		JSON.stringify({ ...value, opened: id, open: same && value.open === true }),
		"sessionStorage",
	);
}

/**
 * Where an address that carries nothing (the editor's Back to documents, the sidebar) goes back to when this tab last
 * showed Split: its filters, and Split itself unless Split is the view saved on this device. With another view saved,
 * or none (then the default depends on the width: Rows on a phone, Grid where both panes don't fit), the address names
 * Split, and the saved choice stays as it was. Null when this tab hasn't shown Split. Unchecked: the route validates it.
 */
export function rememberedDocumentsSearch(accountId: string): Partial<DocumentsSearch> | null {
	try {
		const filterKey = read(accountId)?.filterKey;
		if (typeof filterKey !== "string") return null;
		const [type, q, tags, isPublic, sort] = JSON.parse(filterKey) as unknown[];
		const view = readStoredView() === "split" ? undefined : ("split" as const);
		return { type, q, tags, public: isPublic, sort, view } as Partial<DocumentsSearch>;
	} catch {
		return null;
	}
}
