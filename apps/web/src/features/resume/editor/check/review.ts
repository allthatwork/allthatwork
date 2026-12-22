import type { WritingNote } from "../store";
import type { PageMapTarget } from "@reactive-resume/pdf/page-map";
import type { Passage, Proposal } from "@reactive-resume/resume/proposals";
import {
	MAX_EXTRACTED_TEXT_CHARS,
	MAX_FINDINGS,
	MAX_PASSAGE_CHARS,
	MAX_PASSAGES,
} from "@reactive-resume/api/features/ai/limits";
import { claimsNeedCheck, replaceBlockText, unverifiedClaims } from "@reactive-resume/resume/proposals";
import { generateId } from "@reactive-resume/utils/string";

type ReviewSuggestion = {
	section: string | null;
	passageId: string | null;
	issue: string;
	rewrite: string | null;
	impact: WritingNote["impact"];
};

/** The resume text the review reads, cut to the most the server's schema takes so a long resume is never refused. */
export function reviewText(markdown: string) {
	return markdown.slice(0, MAX_EXTRACTED_TEXT_CHARS);
}

/** The check's findings sent with the review: the first ones, as many as the server's schema takes. */
export function reviewFindings<T>(issues: readonly T[]) {
	return issues.slice(0, MAX_FINDINGS);
}

export function reviewPassages(passages: readonly Passage[]) {
	return passages.filter((passage) => passage.text.length <= MAX_PASSAGE_CHARS).slice(0, MAX_PASSAGES);
}

const toPageTarget = (target: Proposal["target"]): PageMapTarget =>
	target.itemId
		? { kind: "item", sectionId: target.sectionId, itemId: target.itemId }
		: { kind: "section", sectionId: target.sectionId };

/**
 * Sorts a writing review's suggestions: a rewrite of a passage that was sent becomes a proposal to accept or
 * reject; anything else (advice, or a rewrite of text it wasn't given) stays a note.
 */
export function mapWritingReview(
	suggestions: readonly ReviewSuggestion[],
	passages: readonly Passage[],
	savedPassages: readonly { id: string; where: string; text: string }[] = [],
	documentText = passages.map((passage) => passage.text).join("\n"),
) {
	const byId = new Map(passages.map((passage) => [passage.id, passage]));
	const proposals: Proposal[] = [];
	const notes: WritingNote[] = [];

	for (const suggestion of suggestions) {
		const passage = suggestion.passageId ? byId.get(suggestion.passageId) : undefined;
		const rewrite = suggestion.rewrite?.trim();
		const saved = savedPassages.find((entry) => entry.id === suggestion.passageId);

		if (passage && rewrite && rewrite !== passage.text) {
			const entryText = passages
				.filter(
					(entry) =>
						entry.target.sectionId === passage.target.sectionId &&
						entry.target.itemId === passage.target.itemId &&
						entry.target.roleId === passage.target.roleId,
				)
				.map((entry) => entry.text)
				.join("\n");
			const unsupported = unverifiedClaims(rewrite, { entry: entryText, document: documentText });
			proposals.push({
				id: generateId(),
				target: passage.target,
				location: passage.location.replaceAll(" · ", " › "),
				before: passage.html,
				after: replaceBlockText(passage.html, rewrite),
				why: suggestion.issue,
				status: "pending",
				source: "check",
				...(unsupported.length ? { unsupported } : {}),
				...(claimsNeedCheck(unsupported) ? { addsClaims: true } : {}),
			});
			continue;
		}

		notes.push({
			location: (passage?.location ?? saved?.where ?? suggestion.section ?? "").replaceAll(" · ", " › "),
			impact: suggestion.impact,
			quote: passage?.text ?? saved?.text ?? "",
			...(rewrite ? { rewrite } : {}),
			note: suggestion.issue,
			target: passage ? toPageTarget(passage.target) : null,
		});
	}

	return { proposals, notes };
}

/** Editing a suggestion rechecks its claims before the shared acceptance guard can apply it. */
export function editWritingProposal(
	proposal: Proposal,
	text: string,
	passages: readonly Passage[],
	documentText: string,
): Proposal {
	const entry = passages
		.filter(
			(passage) =>
				passage.target.sectionId === proposal.target.sectionId &&
				passage.target.itemId === proposal.target.itemId &&
				passage.target.roleId === proposal.target.roleId,
		)
		.map((passage) => passage.text)
		.join("\n");
	const unsupported = unverifiedClaims(text, { entry, document: documentText });
	return {
		...proposal,
		after: replaceBlockText(proposal.before, text),
		edited: true,
		unsupported,
		addsClaims: claimsNeedCheck(unsupported),
	};
}
