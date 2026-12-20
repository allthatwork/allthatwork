import type { WrittenBy } from "./model";
import type { ReviewerResult } from "./reviews";
import { modelKey } from "@reactive-resume/ai/build-models";

export type ReviewIdentity = Pick<ReviewerResult, "model" | "answeredModel" | "status">;

const keyOf = (model: string) => modelKey({ id: "", label: "", model });

/** Resolve all aliases before deciding which seat was first. A later answer can link two earlier groups. */
export function reviewModels(
	reviewers: readonly (ReviewIdentity & { letter: string })[],
	writers: readonly WrittenBy[],
) {
	const ran = reviewers.filter((row) => row.status === "ran");
	const aliases = new Map<string, string>();
	function group(model: string) {
		let key = keyOf(model);
		for (let next = aliases.get(key); next !== undefined; next = aliases.get(key)) key = next;
		return key;
	}
	function link(model: string, answer: string | null) {
		if (!answer) return;
		const from = group(model);
		const to = group(answer);
		if (from !== to) aliases.set(from, to);
	}
	for (const writer of writers) link(writer.connection.model, writer.model);
	for (const row of ran) link(row.model, row.answeredModel);

	const byLetter = new Map(ran.map((row) => [row.letter, group(row.model)]));
	const written = new Set(writers.map((writer) => group(writer.model)));
	const first = new Map<string, string>();
	for (const [letter, key] of byLetter) if (!first.has(key)) first.set(key, letter);

	return {
		count(letters: readonly string[]) {
			return new Set(letters.map((letter) => byLetter.get(letter)).filter((key) => key !== undefined)).size;
		},
		sameModelAs(letter: string) {
			const key = byLetter.get(letter);
			if (key === undefined) return null;
			if (written.has(key)) return { role: "writer" } as const;
			const earlier = first.get(key);
			return earlier && earlier !== letter ? ({ role: "reviewer", letter: earlier } as const) : null;
		},
	};
}
