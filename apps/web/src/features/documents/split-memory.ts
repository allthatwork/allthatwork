import type { DocumentsSearch } from "./documents-page";
import { readPreference, writePreference } from "@/libs/device-preference";

/**
 * What Documents in Split keeps for this tab and account, so coming back from the editor lands where it left: the
 * selected document (type and id), whether its preview was open (phones), where the page and the list pane were
 * scrolled, and which filters and page of results they belong to. Keys, offsets and the filters only.
 */
export type DocumentsSplitMemory = {
	key: string | null;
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
	const value = accountId ? read(accountId) : null;
	if (!accountId || !value) return;
	const same = typeof value.key === "string" && value.key.endsWith(`:${id}`);
	writePreference(
		tabKey(accountId),
		JSON.stringify({ ...value, opened: id, open: same && value.open === true }),
		"sessionStorage",
	);
}

/**
 * The filters Split last showed in this tab, for an address that carries none (the editor's Back to documents, the
 * sidebar). Unchecked: the route validates them.
 */
export function rememberedDocumentsFilters(accountId: string): Partial<DocumentsSearch> | null {
	try {
		const filterKey = read(accountId)?.filterKey;
		if (typeof filterKey !== "string") return null;
		const [type, q, tags, isPublic, sort] = JSON.parse(filterKey) as unknown[];
		return { type, q, tags, public: isPublic, sort } as Partial<DocumentsSearch>;
	} catch {
		return null;
	}
}
