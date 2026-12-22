import type { LetterDraft } from "./store";
import type { CoverLetterDraftVersion } from "@reactive-resume/schema/cover-letter/data";
import { create } from "zustand/react";
import { startLetterDraft } from "./store";

type DraftPick = { draft: LetterDraft; index: number };
type DraftRequest = Parameters<typeof startLetterDraft>;
type DraftPickStore = { pick: DraftPick | null; request: DraftRequest };

const nothing: DraftPickStore = { pick: null, request: [] };

/**
 * The draft version the arrows chose, and the last request, which Try again repeats. Kept outside the Write panel
 * because a phone unmounts it while its Page tab is open, and the page shows the version too. A pick counts for that one
 * draft only: a revision shows its newest version again.
 */
export const useDraftPick = create<DraftPickStore>(() => nothing);

export const forgetDraftPick = () => useDraftPick.setState(nothing);

export function requestDraft(...request: DraftRequest) {
	useDraftPick.setState({ request });
	void startLetterDraft(...request);
}

export const retryDraft = () => requestDraft(...useDraftPick.getState().request);

export const pickDraftVersion = (draft: LetterDraft, index: number) =>
	useDraftPick.setState({ pick: { draft, index } });

/** The version of a draft to show, out of `all`: the one picked, or the newest. While it streams there's only that. */
export function shownDraftVersion(draft: Extract<LetterDraft, { text: string }>, pick: DraftPick | null) {
	const current: CoverLetterDraftVersion = {
		text: draft.text,
		aiOperationIds: draft.aiOperationIds ?? [],
		note: draft.note,
	};
	const all = draft.phase === "streaming" ? [current] : [...draft.versions, current];
	const index = pick?.draft === draft ? pick.index : all.length - 1;
	return { shown: all[index] ?? current, index, all };
}
