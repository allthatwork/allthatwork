import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { WrittenBy } from "./model";
import type { BuildConnection } from "@reactive-resume/ai/build-models";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { runReviewers } from "@reactive-resume/ai/build-models";
import { buildSupportSystemPrompt } from "@reactive-resume/ai/prompts";
import { buildSupportReplySchema } from "@reactive-resume/schema/build";
import { SUPPORT_FORMAT_RETRIES } from "./limits";
import { addUsage, CallTimedOut, callJson, callWriter } from "./model";
import { reviewModels } from "./review-models";
import { WRITING_CALL_FAILED, WRITING_LIMITED, WRITING_TIMED_OUT } from "./writing";

/**
 * The support check: a model, another one than the writer when the lineup has one, reads each sentence a build step
 * wrote against the facts it cites. The claim gate checks what code can; this is the reading it can't do. It never
 * fails or pauses the step: when it can't run, it says why and the step goes on with the sentences unchecked.
 */

export type SupportSentence = { id: string; kind: "headline" | "summary" | "bullet"; text: string; factIds: string[] };
export type SupportFact = { id: string; text: string };

/** A sentence the check called unsupported, and why. */
type Unsupported = { text: string; why: string };

/** The headline the build put in place of the draft's, which the check or the claim gate refused twice. */
export type HeadlineReplaced = {
	was: string;
	why: string;
	now: string;
	/** Where the new one is from: the user's rules, the base resume's headline or one of its job titles. */
	from: "rules" | "base" | "title" | "none";
};

/** What a step saves of its checks, for the note. */
export type Support = {
	/** Sentences read against their facts. */
	checked: number;
	/** Sentences the step saved unread, because the check of them couldn't run. */
	unchecked: number;
	checkedBy: WrittenBy[];
	/** Whether every check that ran was done by another model than the step's writer. */
	independent: boolean;
	/** Sentences of the draft its writer wrote again, and the facts then supported. */
	rewritten: (Unsupported & { was: string })[];
	/** Bullets taken off the draft. */
	leftOff: Unsupported[];
	/** Left out when the draft kept its headline, and in runs from before a headline could be replaced. */
	headline?: HeadlineReplaced;
	/** Changes to the draft that weren't made: an editor's or triage's rewrite, a swapped-in project or a fit's bullet. */
	dropped: Unsupported[];
	/** Why a check couldn't run. */
	error: string | null;
};

export type SupportCheck = {
	/** Why each unsupported sentence is, by its id. */
	unsupported: Map<string, string>;
	checkedBy: WrittenBy | null;
	independent: boolean;
	error: string | null;
	usage: RunUsage;
};

export const SUPPORT_UNREADABLE = "the checker's reply couldn't be read";
/** Why the rest of a step's changes went too: they only passed the claim gate with the unsupported one. */
export const REFUSED_WITHOUT = "the claim gate refused the changes left without the unsupported one";
const NO_REASON = "the check gave no reason";

/** The facts the sentences are judged by: the ones they cite, or all when one is the headline or the summary. */
export const factsBehind = (sentences: readonly SupportSentence[], facts: readonly SupportFact[]) => {
	const cited = new Set(sentences.flatMap((sentence) => sentence.factIds));
	const all = sentences.some((sentence) => sentence.kind !== "bullet");
	return facts.filter((fact) => all || cited.has(fact.id)).map(({ id, text }) => ({ id, text }));
};

/**
 * What a claim is judged by besides the facts: the jobs on the base resume and the day setup ran, so that "ten years in
 * the field" can be, and the posting's title, for a job title in a headline.
 */
export const careerContext = ({ base, posting, role: postingTitle }: SetupOutput) => ({
	roles: base.sections.experience.items.map((item) => ({
		id: item.id,
		company: item.company,
		title: item.position,
		period: item.period,
		dates: item.dates ?? null,
		roles: item.roles.map((role) => ({
			id: role.id,
			title: role.position,
			period: role.period,
			dates: role.dates ?? null,
		})),
	})),
	postingTitle,
	today: posting.readAt.split("T")[0],
});

/** Who checks, in order: the reviewers on another model than the writer's, the other reviewers, then the writer. */
function checkers(
	lineup: SetupOutput["lineup"],
	wrote: BuildConnection,
	run: Pick<StepContext["run"], "modelOverrides">,
) {
	const { reviewers } = runReviewers(lineup, wrote, run.modelOverrides);
	const own = (reviewer: (typeof reviewers)[number]) => reviewer.sameModelAs?.role === "writer";
	const order = [...reviewers.filter((reviewer) => !own(reviewer)), ...reviewers.filter(own)];
	return [
		...new Map([...order.map((reviewer) => reviewer.connection), wrote].map((entry) => [entry.id, entry])).values(),
	];
}

type Row = ReturnType<typeof buildSupportReplySchema.parse>["sentences"][number];

/**
 * The reply's reading of every sentence, or null when it can't be read, leaves one out, or gives no claims for a headline
 * or a summary. One of those is unsupported when any claim of it names nothing that was sent (`sentIds`), whatever the
 * reply says of the whole.
 */
function readReply(text: string, sentences: readonly SupportSentence[], sentIds: ReadonlySet<string>) {
	let rows: Row[];
	try {
		rows = callJson(buildSupportReplySchema, text).sentences;
	} catch {
		return null;
	}
	const read = new Set(rows.map((row) => row.id));
	if (!sentences.every((sentence) => read.has(sentence.id))) return null;
	const byClaim = new Set(sentences.filter((sentence) => sentence.kind !== "bullet").map((sentence) => sentence.id));
	if (rows.some((row) => byClaim.has(row.id) && !row.claims?.length)) return null;
	const oneLine = (why: string) => why.replace(/\s+/gu, " ").replace(/[.\s]+$/u, "");
	const whyNot = (row: Row) => {
		const why = oneLine(row.why ?? "");
		const claim =
			byClaim.has(row.id) &&
			row.claims?.find(({ factIds, role }) => {
				const named = [...(factIds ?? []), ...(role ? [role] : [])];
				return !named.length || !named.every((id) => sentIds.has(id));
			});
		if (claim) return `no fact or role supports "${oneLine(claim.text)}"${why && `: ${why}`}`;
		return row.supported ? null : why || NO_REASON;
	};
	const unsupported = new Map<string, string>();
	for (const row of rows) {
		const why = whyNot(row);
		if (why !== null) unsupported.set(row.id, why);
	}
	return unsupported;
}

/** Reads the sentences against the facts, given every fact they may cite. Only an aborted signal is thrown on. */
export async function supportCheck({
	sentences,
	facts,
	setup,
	writtenBy,
	run,
	signal,
}: {
	/** Each with an id of its own. */
	sentences: readonly SupportSentence[];
	facts: readonly SupportFact[];
	setup: SetupOutput;
	/** Who wrote the sentences. */
	writtenBy: WrittenBy;
	run: Pick<StepContext["run"], "userId" | "modelOverrides">;
	signal: AbortSignal;
}): Promise<SupportCheck> {
	const check: SupportCheck = { unsupported: new Map(), checkedBy: null, independent: true, error: null, usage: {} };
	if (!sentences.length) return check;
	try {
		const [writer = writtenBy.connection, ...fallbacks] = checkers(setup.lineup, writtenBy.connection, run);
		const message = {
			sentences: sentences.map(({ id, kind, text, factIds }) => ({ id, kind, text, factIds })),
			facts: factsBehind(sentences, facts),
			...careerContext(setup),
		};
		const sentIds = new Set([
			...message.facts.map((fact) => fact.id),
			...message.roles.flatMap((job) => [job.id, ...job.roles.map((role) => role.id)]),
		]);
		for (let retries = 0; retries <= SUPPORT_FORMAT_RETRIES; retries++) {
			const reply = await callWriter({
				userId: run.userId,
				system: buildSupportSystemPrompt,
				content: [{ type: "text", text: JSON.stringify(message) }],
				signal,
				lineup: { writer, fallbacks },
			});
			signal.throwIfAborted();
			if ("pause" in reply) return { ...check, error: WRITING_LIMITED };
			check.usage = addUsage(check.usage, reply.usage);
			const unsupported = readReply(reply.text, sentences, sentIds);
			if (!unsupported) continue;
			const { connection, answeredModel } = reply;
			const models = reviewModels(
				[{ letter: "A", status: "ran", model: connection.model, answeredModel }],
				[writtenBy],
			);
			return { ...check, unsupported, checkedBy: reply.writtenBy, independent: !models.sameModelAs("A") };
		}
		return { ...check, error: SUPPORT_UNREADABLE };
	} catch (error) {
		if (signal.aborted) throw error;
		return { ...check, error: error instanceof CallTimedOut ? WRITING_TIMED_OUT : WRITING_CALL_FAILED };
	}
}

const NO_CHECK: Support = {
	checked: 0,
	unchecked: 0,
	checkedBy: [],
	independent: true,
	rewritten: [],
	leftOff: [],
	dropped: [],
	error: null,
};

/** What a step saves with one more check: of `count` sentences, all read or none. */
export const withCheck = (count: number, check: SupportCheck, before: Support = NO_CHECK): Support => ({
	...before,
	checked: before.checked + (check.error ? 0 : count),
	unchecked: before.unchecked + (check.error ? count : 0),
	checkedBy: check.checkedBy ? [...before.checkedBy, check.checkedBy] : before.checkedBy,
	independent: before.independent && check.independent,
	error: check.error ?? before.error,
});

/** The sentences the check called unsupported, with why, as a step saves them. */
export const unsupportedIn = (sentences: readonly SupportSentence[], check: SupportCheck): Unsupported[] =>
	sentences.flatMap(({ id, text }) => {
		const why = check.unsupported.get(id);
		return why === undefined ? [] : [{ text, why }];
	});
