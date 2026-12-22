import type { ApplicationForm, FormField } from "../boards/forms";
import type { StepContext, StepResult } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { ModelCall, WrittenBy } from "./model";
import type { Skipped } from "./triage";
import type { Writing } from "./writing";
import type { RunWriters } from "@reactive-resume/ai/build-models";
import type { CareerWorkspace } from "@reactive-resume/schema/career";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { and, eq } from "drizzle-orm";
import { runWriters } from "@reactive-resume/ai/build-models";
import { buildAnswersSystemPrompt } from "@reactive-resume/ai/prompts";
import { db } from "@reactive-resume/db/client";
import { application } from "@reactive-resume/db/schema";
import { claimPattern, numberKey, numbersIn, PLACEHOLDERS } from "@reactive-resume/resume/claim-gate";
import { answerLimit, normalizeAnswerText } from "@reactive-resume/schema/application-answers";
import { buildAnswersReplySchema } from "@reactive-resume/schema/build";
import { WORKSPACE_ANSWERS } from "@reactive-resume/schema/career";
import { promptStory } from "@reactive-resume/utils/knowledge";
import { storyText } from "@reactive-resume/utils/relevance";
import { generateId } from "@reactive-resume/utils/string";
import { secondsToMs } from "@reactive-resume/utils/time";
import { DRAFT_RULES, keepsShape } from "../ai/fix-wording";
import { hasSubmitted } from "../applications/service";
import { BoardError } from "../boards/ats";
import { readApplicationForm } from "../boards/forms";
import { careerService } from "../career/service";
import { unreadable, withinBudget } from "./draft";
import { markedPages } from "./editor";
import { buildError, CONNECTION_UNAVAILABLE } from "./errors";
import { ANSWERS_RERUNS } from "./limits";
import { addUsage, callJson, callWriter } from "./model";
import { isSkipped } from "./reviewed-data";
import { savedWriting, writingPass } from "./writing";

/** What the step saves: the answers for the Apply tab, as the workspace keeps them, and what the note says of the rest. */
export type AnswersOutput = {
	/** The system the form was read from; null when it couldn't be read. */
	ats: ApplicationForm["ats"] | null;
	/** How many fields the form has. */
	fields: number;
	answers: CareerWorkspace["answers"];
	/** The fields left to the user, in the form's order, and why. */
	left: { question: string; why: string }[];
	writing?: Writing;
	writtenBy: WrittenBy[];
	/** Why there are no answers, when the form or the writer's reply couldn't be used. */
	reason: string | null;
};

const WRITER_GONE = "the AI connection chosen for this build is no longer available";
export const SUBMITTED = "the application was already submitted";
const NO_LINK = "the application has no link";
const UNREADABLE_FORM = "this site's form can't be read";
const FORM_GONE = "the posting's form is gone";
const NO_ANSWER_FROM_SITE = "the site didn't answer";
const ANSWERS_UNREADABLE = "the answers could not be read";

const YOUR_DETAILS = "your contact details";
const A_FILE = "a file to upload";
const SELF_IDENTIFICATION = "voluntary self-identification";
const WRITE_LETTER = "write the cover letter in this application";
const OPTIONAL_LETTER = "the cover letter is optional";
const OPTIONS_CUT = "its list of options couldn't be read in full";
const LONG_QUESTION = "the question is too long to save";
const ASKED_TWICE = "the form asks this more than once, and the Apply tab holds one answer for a question";
const UNANSWERED = "the writer sent no answer for it";
const UNREADABLE_ANSWERS =
	"The reply must be one JSON object with answers and left, in the shape asked for: each answer with its field, answer and factIds.";

/** The step's requests count as form answers: the workspace saves an answer only from a request recorded as one. */
const kind = { action: "answer" } as const satisfies ModelCall["kind"];

type Unread = { reason: string };

/** The form, or why it can't be read. Only the run's own abort is thrown on. */
async function readForm(url: string | null, seconds: number, signal: AbortSignal): Promise<ApplicationForm | Unread> {
	if (!url?.trim()) return { reason: NO_LINK };
	try {
		const deadline = AbortSignal.timeout(secondsToMs(seconds));
		const form = await readApplicationForm(url, AbortSignal.any([signal, deadline]));
		return form?.fields.length ? form : { reason: UNREADABLE_FORM };
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof BoardError && error.reason === "not-found") return { reason: FORM_GONE };
		if (error instanceof BoardError && error.reason === "unreachable") return { reason: NO_ANSWER_FROM_SITE };
		return { reason: UNREADABLE_FORM };
	}
}

const words = (list: string) => list.split(" ");
/** Words a label can have around the thing it asks for: "What is your full legal name? *required". */
const AROUND = words(
	"what is s your my the a an please enter provide confirm verify current and or if any different from optional required",
);
/** What the user or the browser fills in: each thing asked for, and the words that can stand around it. */
const CONTACT = [
	{
		things: words("name surname nickname"),
		around: words("first last full middle given family legal preferred candidate applicant"),
	},
	{
		things: words("email mail phone telephone mobile cell contact"),
		around: words(
			"primary personal work home best e address number country area code with including to reach you at on",
		),
	},
	{ things: words("name email phone"), around: words("full contact address number") },
];
const LETTER = {
	things: words("letter"),
	around: words(
		"cover add attach upload paste write type include share submit text here in below resume cv max maximum limit up to of words characters",
	),
};

/** Whether a label asks for one of these things and nothing else. What it says in brackets is a note on how. */
function asksOnlyFor(label: string, { things, around }: { things: readonly string[]; around: readonly string[] }) {
	const said =
		label
			.replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
			.toLowerCase()
			.match(/\p{L}+/gu) ?? [];
	const known = new Set([...things, ...around, ...AROUND]);
	return said.some((word) => things.includes(word)) && said.every((word) => known.has(word));
}

const isChoice = (field: FormField) => field.type === "one" || field.type === "many";

/** Why a field is never sent to the writer, or null when it is. */
function heldBack(field: FormField) {
	if (field.section === "eeo") return SELF_IDENTIFICATION;
	const letter = field.type === "file" ? /cover[\s-]*letter/i.test(field.label) : asksOnlyFor(field.label, LETTER);
	if (letter) return field.required ? WRITE_LETTER : OPTIONAL_LETTER;
	if (field.type === "file") return A_FILE;
	if (CONTACT.some((detail) => asksOnlyFor(field.label, detail))) return YOUR_DETAILS;
	if (field.cut || (isChoice(field) && !field.options.length)) return OPTIONS_CUT;
	if (field.label.length > WORKSPACE_ANSWERS.questionChars) return LONG_QUESTION;
	return null;
}

const tooLong = (label: string, text: string) => {
	const limit = answerLimit(label);
	const size = limit?.kind === "words" ? text.split(/\s+/).filter(Boolean).length : [...text].length;
	if (limit && size > limit.max) return `it is over the limit of ${limit.max} ${limit.kind}`;
	if (text.length > WORKSPACE_ANSWERS.answerChars) return `it is over ${WORKSPACE_ANSWERS.answerChars} characters`;
	return null;
};

type Checks = {
	facts: ReadonlyMap<string, string>;
	/** The numbers any answer may give: the resume's and the preferences'. */
	numbers: ReadonlySet<string>;
	rejectedClaims: SetupOutput["resumeRules"]["rejectedClaims"];
};
/** Asks what the user wants to be paid. Only a fact answers it: the minimum base is a floor, not what they ask for. */
const SALARY = /salar|compensation|remuneration|\b(?:pay|wages?|(?:hourly|daily|day) rate)\b/i;
const numberKeys = (text: string) => numbersIn(text).map(numberKey);

/** Why an answer can't be saved, or null. `parts` is the options it chose, or its text alone. */
function refusalOf(field: FormField, parts: readonly string[], factIds: readonly string[], checks: Checks) {
	const text = parts.join("\n");
	if (!text.trim()) return "it is empty";
	const choice = isChoice(field);
	if (choice && !parts.every((part) => field.options.includes(part)))
		return "it isn't one of the offered options, word for word";
	if (field.type === "one" && parts.length > 1) return "it chooses more than one option for a field that takes one";
	const unknown = factIds.find((id) => !checks.facts.has(id));
	if (unknown !== undefined) return `it cites the fact "${unknown}", which isn't one of the facts given`;
	for (const claim of checks.rejectedClaims)
		if (claimPattern(claim).test(text))
			return `it makes the rejected claim "${claim.match}"${claim.instead ? ` (say instead: ${claim.instead})` : ""}`;
	const long = tooLong(field.label, text);
	if (long) return long;
	const salary = SALARY.test(field.label);
	// An offered option is the form's own text, whatever it holds: only a pay range needs a fact behind it.
	if (choice) return salary && numbersIn(text).length && !factIds.length ? "no fact states the pay it chooses" : null;
	const known = new Set([field.label, ...factIds.map((id) => checks.facts.get(id) ?? "")].flatMap(numberKeys));
	const stated = (key: string) => known.has(key) || (!salary && checks.numbers.has(key));
	const number = numbersIn(text).find((entry) => !stated(numberKey(entry)));
	if (number)
		return salary
			? `no fact states the pay it gives: ${number}`
			: `it has a number that its facts, the resume and the question don't state: ${number}`;
	if (text.includes("\u2014")) return "it has an em dash";
	if (PLACEHOLDERS.some((pattern) => pattern.test(text))) return "it has a placeholder";
	return null;
}

type Answer = CareerWorkspace["answers"][number];
/** A drafted answer, still with every fact its text is checked against. */
type Kept = Answer & { field: FormField; aiOperationIds: string[] };

/**
 * Asks the writer for the answers, and once more for the ones the build refuses or for a reply it can't read. Every
 * field ends in `kept` or in `left` with why, unless no reply could be used at all: then `reason` says why.
 */
async function askWriter({
	userId,
	signal,
	lineup,
	asked,
	message,
	checks,
}: Pick<ModelCall, "userId" | "signal"> & {
	lineup: RunWriters;
	asked: ReadonlyMap<number, FormField>;
	message: Record<string, unknown>;
	checks: Checks;
}) {
	const kept = new Map<number, Kept>();
	const left = new Map<number, string>();
	const refused = new Map<number, { answer: string; why: string }>();
	const writtenBy: WrittenBy[] = [];
	let usage: RunUsage = {};
	let reason: string | null = ANSWERS_UNREADABLE;
	let again: unknown[] | undefined;
	for (let reruns = 0; reruns <= ANSWERS_RERUNS; reruns++) {
		const open = [...asked].filter(([number]) => !kept.has(number) && !left.has(number));
		const fields = open.map(([field, { label, type, required, options }]) => {
			const limit = answerLimit(label);
			return { field, label, type, required, ...(options.length ? { options } : {}), ...(limit ? { limit } : {}) };
		});
		let reply: Awaited<ReturnType<typeof callWriter>>;
		try {
			reply = await callWriter({
				userId,
				system: buildAnswersSystemPrompt,
				content: [{ type: "text", text: JSON.stringify({ fields, ...message, ...(again ? { refused: again } : {}) }) }],
				signal,
				kind,
				lineup,
			});
		} catch (error) {
			signal.throwIfAborted();
			// The answers an earlier reply got right stay.
			if (reason) {
				reason = buildError(error);
				// A finished build has no Retry and no Switch model to send the user to.
				if (reason === CONNECTION_UNAVAILABLE) reason = WRITER_GONE;
			}
			break;
		}
		signal.throwIfAborted();
		if ("pause" in reply) return reply;
		usage = addUsage(usage, reply.usage);
		writtenBy.push(reply.writtenBy);

		let parsed: ReturnType<typeof callJson<typeof buildAnswersReplySchema>>;
		try {
			parsed = callJson(buildAnswersReplySchema, reply.text);
		} catch (error) {
			const { rule, text } = unreadable(error, UNREADABLE_ANSWERS);
			again ??= [{ why: rule, text }];
			continue;
		}
		reason = null;
		for (const { field: number, answer, factIds } of parsed.answers) {
			if (kept.has(number)) continue;
			const field = asked.get(number);
			const lines = [answer].flat();
			const parts = field && isChoice(field) ? [...new Set(lines)] : [lines.join("\n")];
			const text = parts.join("\n");
			const why = field ? refusalOf(field, parts, factIds, checks) : "the form has no such field to answer";
			if (why || !field) {
				refused.set(number, { answer: text, why: why ?? "" });
				continue;
			}
			refused.delete(number);
			// The second reply can answer what the first one left.
			left.delete(number);
			kept.set(number, {
				id: generateId(),
				field,
				question: field.label,
				answer: text,
				factIds: [...new Set(factIds)],
				aiOperationIds: [reply.operationId],
			});
		}
		for (const { field, why } of parsed.left)
			if (asked.has(field) && !kept.has(field)) {
				left.set(field, why || UNANSWERED);
				refused.delete(field);
			}
		if (!refused.size || kept.size + left.size === asked.size) break;
		again = [...refused].map(([field, entry]) => ({ field, ...entry }));
	}
	if (!reason)
		for (const number of asked.keys())
			if (!kept.has(number) && !left.has(number)) {
				const why = refused.get(number)?.why;
				left.set(number, why ? `the build refused its answer: ${why}` : UNANSWERED);
			}
	return { kept, left, writtenBy, usage, reason };
}

/** The AI-writing pass over the long answers. A fix that breaks a check or an answer's paragraphs isn't kept. */
async function polish(
	kept: ReadonlyMap<number, Kept>,
	{
		setup,
		by,
		checks,
		userId,
		signal,
	}: Pick<ModelCall, "userId" | "signal"> & { setup: SetupOutput; by: WrittenBy; checks: Checks },
) {
	const long = new Map(
		[...kept.values()].filter(({ field }) => field.type === "long").map((entry) => [entry.id, entry]),
	);
	const pass = await writingPass({
		texts: [...long.values()].map(({ id, answer, question }) => {
			const limit = answerLimit(question);
			const max = limit?.kind === "characters" ? limit.max : WORKSPACE_ANSWERS.answerChars;
			return { id, text: answer, max: Math.min(max, WORKSPACE_ANSWERS.answerChars) };
		}),
		posting: setup.posting.text,
		rules: setup.resumeRules,
		writtenBy: by,
		kind,
		addedRules: DRAFT_RULES,
		userId,
		signal,
	});
	const texts = pass.texts.map((result) => {
		const entry = long.get(result.id);
		if (!result.changed || !entry) return result;
		const why =
			refusalOf(entry.field, [result.text], entry.factIds, checks) ??
			(keepsShape(entry.answer, result.text) ? null : "it changed the answer's paragraphs or left something out");
		if (why)
			return {
				...result,
				text: entry.answer,
				after: result.before,
				changed: false,
				refusal: `the fix was refused: ${why}`,
			};
		entry.answer = result.text;
		entry.aiOperationIds.push(...pass.operationIds);
		return result;
	});
	return { ...savedWriting({ ...pass, texts }), usage: pass.usage };
}

/**
 * Drafts the answers to the application's form from the facts, and leaves to the user what the record can't answer. It
 * never fails the build: without a readable form or a usable reply it saves why. The answers reach the Apply tab only
 * when the build is delivered (`publish`).
 */
export async function answers({ run, inputs, signal }: StepContext): Promise<StepResult> {
	const setup = inputs.setup as SetupOutput;
	const { userId } = run;
	const [job] = await db
		.select({
			status: application.status,
			activity: application.activity,
			submittedAt: application.submittedAt,
			sentResumeVersionId: application.sentResumeVersionId,
			sentCoverLetterVersionId: application.sentCoverLetterVersionId,
		})
		.from(application)
		.where(and(eq(application.id, run.applicationId ?? ""), eq(application.userId, userId)));
	if (job && hasSubmitted(job)) return { output: { skipped: SUBMITTED } satisfies Skipped };

	const limits = await careerService.aiLimits(userId);
	const form = await readForm(setup.sourceUrl, limits.boardFetchTimeoutSeconds, signal);
	const nothing: AnswersOutput = { ats: null, fields: 0, answers: [], left: [], writtenBy: [], reason: null };
	if ("reason" in form) return { output: { ...nothing, reason: form.reason } };

	// A field's number is its place on the form, from 1.
	const asked = new Map<number, FormField>();
	const held = new Map<number, string>();
	const questions = new Set<string>();
	form.fields.forEach((field, index) => {
		const question = normalizeAnswerText(field.label);
		const why = heldBack(field) ?? (questions.has(question) ? ASKED_TWICE : null);
		questions.add(question);
		if (why) held.set(index + 1, why);
		else asked.set(index + 1, field);
	});
	const outputOf = (kept: ReadonlyMap<number, Kept>, left: ReadonlyMap<number, string>): AnswersOutput => ({
		...nothing,
		ats: form.ats,
		fields: form.fields.length,
		answers: [...kept]
			.sort(([a], [b]) => a - b)
			.map(([, { id, question, answer, factIds, aiOperationIds }]) => ({
				id,
				question,
				answer,
				factIds: factIds.slice(0, WORKSPACE_ANSWERS.facts),
				aiOperationIds,
			})),
		left: form.fields.flatMap(({ label }, index) => {
			const why = left.get(index + 1);
			return why === undefined ? [] : [{ question: label, why }];
		}),
	});
	if (!asked.size) return { output: outputOf(new Map(), held) };

	const posting = setup.posting.text.slice(0, limits.buildPostingChars);
	const facts = withinBudget(
		setup.facts.map(({ id, text, category }) => ({ id, text, category })),
		limits.buildFactChars,
		(fact) => fact.text,
		posting,
	).kept;
	const triaged = inputs.fit_triage as FitOutput | Skipped | null;
	const { pageText } = triaged && !isSkipped(triaged) ? triaged : (inputs.fit_editor as FitOutput);
	const { rejectedClaims, approvedWordings } = setup.resumeRules;
	const { minBase: _floor, ...stated } = setup.preferences;
	const checks: Checks = {
		facts: new Map(facts.map((fact) => [fact.id, fact.text])),
		// Without the minimum base, which no answer states.
		numbers: new Set([...pageText, JSON.stringify(stated)].flatMap(numberKeys)),
		rejectedClaims,
	};
	const drafted = await askWriter({
		userId,
		signal,
		// No switch is offered at this step, but one made earlier holds until the run ends.
		lineup: runWriters(setup.lineup, run.modelOverrides),
		asked,
		checks,
		message: {
			resume: markedPages(pageText),
			posting: { title: setup.role, company: setup.company, text: posting },
			facts,
			stories: withinBudget(setup.stories.map(promptStory), limits.buildStoryChars, storyText, posting).kept,
			preferences: setup.preferences,
			card: { foundBy: setup.card.foundBy, source: setup.card.source, notes: setup.card.notes },
			rules: { rejectedClaims, approvedWordings },
		},
	});
	if ("pause" in drafted) return drafted;
	const { kept, writtenBy, reason } = drafted;
	const by = writtenBy.at(-1);
	const saved = { model: by?.model ?? null, usage: drafted.usage };
	if (reason || !by) return { ...saved, output: { ...outputOf(kept, new Map()), writtenBy, reason } };

	const { writing, usage } = await polish(kept, { setup, by, checks, userId, signal });
	const output = { ...outputOf(kept, new Map([...held, ...drafted.left])), writtenBy, ...(writing ? { writing } : {}) };
	return { output, model: saved.model, usage: addUsage(saved.usage, usage) };
}
