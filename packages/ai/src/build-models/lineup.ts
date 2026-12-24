import type { BuildModels } from "@reactive-resume/schema/career";
import type { ModelOverrides } from "@reactive-resume/schema/runs";
import { AUTO_REVIEWERS_MAX, ROUND_SPARES_FROM } from "./limits";

export { AUTO_REVIEWERS_MAX };

/**
 * Which connections write and review a resume build. One function for the settings screen and for a run, so the two
 * can't disagree. Text is left to the caller: this returns the facts the sentences are made from.
 */

/** A usable AI connection (switched on and tested), in the account's list order. */
export type BuildConnection = { id: string; label: string; model: string };

export type BuildReviewer = { connection: BuildConnection; letter: string };

export type BuildLineup = {
	/** The mode the lineup follows: `auto` when the saved one can't apply (one connection, no reviewer left). */
	mode: BuildModels["mode"];
	writer: BuildConnection;
	/** Tried in order when the writer is at its limit. Empty means a build at its limit pauses and resumes later. */
	fallbacks: BuildConnection[];
	reviewers: BuildReviewer[];
	/** How many reviewers must answer for a review round to count. */
	quorum: number;
	/** How many different models the usable connections run. */
	models: number;
	/** The default connection writes; false when the default is switched off or not working and another stands in. */
	writerIsDefault: boolean;
	/** Saved connections that were deleted or switched off: the One model choice, the writer, and fallback and reviewer rows. */
	gone: { one: boolean; writer: boolean; fallbacks: number[]; reviewers: number[] };
};

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** A, B, ... Z, then AA, AB: the list has no cap. */
export function reviewerLetter(index: number): string {
	const letter = LETTERS[index % LETTERS.length] ?? "";
	return index < LETTERS.length ? letter : reviewerLetter(Math.floor(index / LETTERS.length) - 1) + letter;
}

/** `openai/GPT-5` and `gpt-5` are the same model: the vendor prefix before the last slash and case don't count. */
export const modelKey = (connection: Pick<BuildConnection, "model">) =>
	connection.model
		.trim()
		.slice(connection.model.trim().lastIndexOf("/") + 1)
		.toLowerCase();

const sameModel = (a: BuildConnection, b: BuildConnection) => modelKey(a) === modelKey(b);

/** All reviewers with one or two, all but one from three up. */
export const roundQuorum = (reviewers: number) => (reviewers >= ROUND_SPARES_FROM ? reviewers - 1 : reviewers);

function lineupOf(
	mode: BuildModels["mode"],
	writer: BuildConnection,
	fallbacks: BuildConnection[],
	reviewers: BuildReviewer[],
	rest: Pick<BuildLineup, "models" | "gone" | "writerIsDefault">,
): BuildLineup {
	return { mode, writer, fallbacks, reviewers, quorum: roundQuorum(reviewers.length), ...rest };
}

export type SavedGone = BuildLineup["gone"];

/**
 * The saved rows whose connection was deleted or switched off, for the mode that was saved: they keep their place on
 * the screen, with no connection left too, until another is picked or the mode changes.
 */
export function savedGone(connections: BuildConnection[], choice: BuildModels): SavedGone {
	const usable = (id: string) => connections.some((connection) => connection.id === id);
	const rows = (ids: string[] | undefined) =>
		choice.mode === "manual" ? (ids ?? []).flatMap((id, i) => (usable(id) ? [] : [i])) : [];
	return {
		one: choice.mode === "one" && !!choice.one && !usable(choice.one),
		writer: choice.mode === "manual" && !!choice.writer && !usable(choice.writer),
		fallbacks: rows(choice.fallbacks),
		reviewers: rows(choice.reviewers),
	};
}

/**
 * The lineup for an account. `connections` are its usable connections in list order (the server's own AI included
 * when it is set up), `defaultId` its default connection. Null when there is no connection to build with.
 */
export function buildLineup(input: {
	connections: BuildConnection[];
	defaultId: string | null | undefined;
	choice: BuildModels;
}): BuildLineup | null {
	const { connections, choice } = input;
	const usable = (id: string | null | undefined) => connections.find((connection) => connection.id === id);
	const fallbackDefault = usable(input.defaultId) ?? connections[0];
	const writerIs = (writer: BuildConnection) => ({ models, gone, writerIsDefault: writer.id === input.defaultId });
	if (!fallbackDefault) return null;
	const models = new Set(connections.map(modelKey)).size;
	const savedReviewers = choice.reviewers ?? [];
	const gone = savedGone(connections, choice);

	// The default writes, the others stand by in list order, and each model reviews once, the writer's first, up to the
	// maximum.
	const auto = () => {
		const writer = fallbackDefault;
		const others = connections.filter((connection) => connection !== writer);
		const reviewers = [writer, ...others]
			.filter((connection, i, all) => all.findIndex((earlier) => sameModel(earlier, connection)) === i)
			.slice(0, AUTO_REVIEWERS_MAX)
			.map((connection, i) => ({ connection, letter: reviewerLetter(i) }));
		return lineupOf("auto", writer, others, reviewers, writerIs(writer));
	};

	if (connections.length === 1 || choice.mode === "auto") return auto();
	if (choice.mode === "one") {
		const writer = usable(choice.one) ?? fallbackDefault;
		return lineupOf("one", writer, [], [{ connection: writer, letter: reviewerLetter(0) }], writerIs(writer));
	}
	const reviewers = savedReviewers.flatMap((id, i) => {
		const connection = usable(id);
		return connection ? [{ connection, letter: reviewerLetter(i) }] : [];
	});
	if (!reviewers.length) return auto();
	const savedFallbacks = (choice.fallbacks ?? []).flatMap((id) => usable(id) ?? []);
	const writer = usable(choice.writer) ?? savedFallbacks[0] ?? fallbackDefault;
	const fallbacks = savedFallbacks.filter(
		(connection, i) => connection !== writer && savedFallbacks.indexOf(connection) === i,
	);
	return lineupOf("manual", writer, fallbacks, reviewers, writerIs(writer));
}

/** Who writes a step, in the order they are asked. `chosen` when the first is the one the user switched the run to. */
export type RunWriters = Pick<BuildLineup, "writer" | "fallbacks"> & { chosen?: boolean };

/** The writers of one run: the one it was switched to first, then the lineup's writer and fallbacks, each once. */
export function runWriters(lineup: BuildLineup, overrides?: ModelOverrides | null): RunWriters {
	const { writer, fallbacks } = lineup;
	const chosen = overrides?.writer;
	if (!chosen) return { writer, fallbacks };
	return {
		writer: chosen,
		fallbacks: [writer, ...fallbacks].filter((connection) => connection.id !== chosen.id),
		chosen: true,
	};
}

/**
 * The reviewers of one run: the lineup's, whoever wrote. A review is blind, so the model that wrote can do one too. A
 * switched reviewer keeps its letter and its place, so the quorum stays; only who is asked changes.
 */
export function runReviewers(lineup: BuildLineup, overrides?: ModelOverrides | null) {
	const switched = overrides?.reviewers ?? {};
	return {
		reviewers: lineup.reviewers.map(({ letter, connection }) => ({
			letter,
			connection: switched[letter] ?? connection,
		})),
		quorum: lineup.quorum,
	};
}
