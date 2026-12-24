import type {
	ReportEvent,
	RunFailureCode,
	RunFailureValues,
	RunNoteCode,
	RunSummary,
} from "@reactive-resume/schema/runs";
import { budgetDayIn, budgetUsedUpUntil } from "../ai/errors";
import { LEAP_YEAR } from "../ai/limits";
import {
	baseTooLong,
	CALL_TIMEOUT_PREFIX,
	CONNECTION_UNAVAILABLE,
	DRAFT_UNREADABLE,
	EDITOR_BROKE_RULE,
	EDITOR_UNREADABLE,
	LANES_CHANGED,
	LAYOUT_FAILS,
	lengthMessage,
	NO_FACTS,
	nothingToRemove,
	REVIEW_TIMEOUT,
	SHARED_ID,
	stillTooLong,
	SUPPORT_REFUSED,
	tooShortText,
	TRIAGE_BROKE_RULE,
	TRIAGE_UNREADABLE,
} from "../build/errors";
import { COPY_GONE, COPY_PUBLIC, RESUME_PACKAGE } from "../build/procedure";
import {
	CONNECTION_MISSING,
	INTERVIEW_GONE,
	INTERVIEW_PREP,
	NO_POSTING,
	NO_SENT_RESUME,
	REPLY_UNREADABLE,
	REQUEST_FAILED,
	RESUME_GONE,
	REVIEWED_PDF_CHANGED,
} from "../interview-prep/procedure";
import {
	CONNECTION_CHANGED,
	NO_KNOWLEDGE,
	NO_TARGET_ROLES,
	REPLIES_UNREADABLE,
	SEARCH_CHANGED,
	SEARCH_FAILED,
	SEARCH_TIMED_OUT,
} from "../search/errors";
import { ROLE_SEARCH } from "../search/procedure";
import { OVERRIDES_UNREADABLE } from "./procedure";

// What a run says in English, for the API, MCP and the chat. The web says the same from the codes in the user's language
// (`apps/web/src/features/runs/words.ts`), and its test compares every sentence here with its own.

/** Each procedure's step names, by step key. */
export const STEP_LABELS: Record<string, Record<string, string>> = {
	[RESUME_PACKAGE]: {
		setup: "Save the posting",
		draft: "Draft",
		fit_draft: "Fit the draft",
		mechanical_draft: "Check the draft",
		editor: "Editor",
		fit_editor: "Fit the edited resume",
		mechanical_editor: "Check the edited resume",
		review_1: "Review round 1",
		triage_1: "Triage",
		fit_triage: "Fit the revised resume",
		mechanical_triage: "Check the revised resume",
		review_2: "Review round 2",
		answers: "Application answers",
		finish: "Finish",
	},
	[ROLE_SEARCH]: {
		setup: "Check your preferences",
		find: "Look for new roles",
		shortlist: "Pick which to read",
		read: "Check they're open",
		terms: "Read the terms",
		score: "Score against Knowledge",
		finish: "Finish",
	},
	[INTERVIEW_PREP]: {
		setup: "Read the job",
		review: "Review the resume",
		brief: "Compare with Knowledge",
		finish: "Save the review",
	},
};
const labels = new Map(
	Object.entries(STEP_LABELS).map(([procedure, names]) => [procedure, new Map(Object.entries(names))]),
);
export const stepLabel = (key: string, position: number, procedure: string = RESUME_PACKAGE) =>
	labels.get(procedure)?.get(key) ?? `Step ${position + 1}`;

export const NOTES: Record<RunNoteCode, string> = {
	waiting: "Waiting for the provider limit to reset.",
	"provider-limit": "The provider limit prevented a review.",
	"no-review": "No review was recorded.",
};

const lengthFacts = ({ pages = 0, target = 0, lengthFrom }: RunFailureValues) => ({ pages, target, from: lengthFrom });

/** Every failure's sentence. Every one ends with a full stop: more text follows it on the job and in the report. */
const FAILURES: Record<RunFailureCode, string | ((values: RunFailureValues) => string)> = {
	unknown: "The run could not finish.",
	status: ({ status }) => `Status ${status}.`,
	"request-failed": "The AI request failed. Check your connection and retry the build.",
	"timed-out":
		"The AI request timed out. Raise the time limit for one build call in Settings → AI → AI limits, or use a faster model, then retry this step.",
	"connection-unavailable": CONNECTION_UNAVAILABLE,
	"no-connection": "Add an AI connection and test it, then retry the build.",
	"models-unreadable": OVERRIDES_UNREADABLE,
	"lanes-changed": LANES_CHANGED,
	"copy-unavailable": COPY_GONE,
	"copy-public": COPY_PUBLIC,
	"copy-locked": "This build's resume copy is locked. Unlock it, then retry the build.",
	"copy-changed": "The reviewed resume changed. Start a new build.",
	"posting-closed": "The posting is closed.",
	"application-gone": "The application is gone.",
	"no-resume": "Create a resume for the build to start from.",
	"worker-stopped": "The worker stopped while running this step.",
	"procedure-changed": "The procedure changed since this run started.",
	"procedure-gone": "This run's procedure no longer exists.",
	"package-too-large":
		"The package and earlier results do not fit on this application. Check the targeting note and reviews.",
	"shared-id": `${SHARED_ID} an id, so the build can't tell them apart. Re-create one of them in the resume, then choose Start over.`,
	"draft-unreadable":
		"The model's answer couldn't be read. Retry to ask again. If it keeps failing, choose another model for the writer in Settings and start over.",
	"draft-refused": "The draft failed the claim check.",
	"draft-unsupported":
		"The draft states something your facts don't support. Retry writes a new draft. After changing facts, choose Start over.",
	"editor-unreadable": `${EDITOR_UNREADABLE} Retry to ask the editor for a new reply.`,
	"editor-refused": "The editor made a change that failed the claim check.",
	"triage-unreadable": `${TRIAGE_UNREADABLE} Retry to ask for a new triage reply.`,
	"triage-refused":
		"A triage edit failed the claim check. Retry asks triage again. After changing facts or rules, choose Start over.",
	"review-timeout": "Too few reviews came in after 24 hours. Check your provider limits before retrying.",
	"few-reviewers": "Too few reviewers answered.",
	"no-facts": NO_FACTS,
	"layout-fails": LAYOUT_FAILS,
	"layout-failed": "The resume did not fit after layout adjustments.",
	"base-too-long": (values) => baseTooLong({ ...lengthFacts(values), layoutPages: values.layoutPages ?? 0 }),
	"nothing-to-remove": (values) => nothingToRemove(lengthFacts(values)),
	"still-too-long": (values) => stillTooLong(lengthFacts(values)),
	"still-too-short": (values) => tooShortText({ ...lengthFacts(values), lastPage: `${values.lastPage}%` }),
	"search-connection-changed": CONNECTION_CHANGED,
	"search-no-knowledge": NO_KNOWLEDGE,
	"search-no-target-roles": NO_TARGET_ROLES,
	"search-replies-unreadable": REPLIES_UNREADABLE,
	"search-timed-out": SEARCH_TIMED_OUT,
	"search-changed": SEARCH_CHANGED,
	"search-failed": SEARCH_FAILED,
	"ai-budget": ({ month = 1, day = 1 }) => budgetUsedUpUntil({ month, day }),
	"review-unreadable": REPLY_UNREADABLE,
	"review-request-failed": REQUEST_FAILED,
	"review-no-connection": CONNECTION_MISSING,
	"review-no-resume": NO_SENT_RESUME,
	"review-no-posting": NO_POSTING,
	"review-resume-gone": RESUME_GONE,
	"review-resume-changed": REVIEWED_PDF_CHANGED,
	"review-interview-gone": INTERVIEW_GONE,
};

export function failureText(code: RunFailureCode, values: RunFailureValues = {}) {
	const text = FAILURES[code];
	return typeof text === "string" ? text : text(values);
}

/** The errors saved as the sentence they show. */
const savedAsShown = new Map(
	(
		[
			"request-failed",
			"connection-unavailable",
			"no-connection",
			"models-unreadable",
			"lanes-changed",
			"copy-unavailable",
			"copy-public",
			"copy-locked",
			"posting-closed",
			"application-gone",
			"no-resume",
			"worker-stopped",
			"procedure-changed",
			"procedure-gone",
			"package-too-large",
			"search-connection-changed",
			"search-no-knowledge",
			"search-no-target-roles",
			"search-replies-unreadable",
			"search-timed-out",
			"search-changed",
			"search-failed",
			"review-request-failed",
			"review-no-connection",
			"review-no-resume",
			"review-no-posting",
			"review-resume-gone",
			"review-resume-changed",
			"review-interview-gone",
		] as const
	).map((code) => [failureText(code), code]),
);

function classify(error: string | null): { code: RunFailureCode; values?: RunFailureValues } {
	if (!error) return { code: "unknown" };
	const shown = savedAsShown.get(error);
	if (shown) return { code: shown };
	const status = /^Status ([45]\d\d)$/.exec(error)?.[1];
	if (status) return { code: "status", values: { status: Number(status) } };
	const length = lengthMessage(error);
	if (length) return length;
	const budgetDay = budgetDayIn(error);
	if (budgetDay) return { code: "ai-budget", values: budgetDay };
	// A search's own message names no number of seconds. Older runs saved it with the settings page's old name.
	if (error.startsWith(`${CALL_TIMEOUT_PREFIX}time limit.`)) return { code: "search-timed-out" };
	const few = error.startsWith("Fewer reviewers answered");
	// A short round lists why each reviewer failed, so a reviewer that ran out of time names the limit too.
	if (error.startsWith(CALL_TIMEOUT_PREFIX) || (few && error.includes(CALL_TIMEOUT_PREFIX)))
		return { code: "timed-out" };
	if (error.startsWith(REPLY_UNREADABLE)) return { code: "review-unreadable" };
	if (error.startsWith(EDITOR_UNREADABLE)) return { code: "editor-unreadable" };
	if (error.startsWith(TRIAGE_UNREADABLE)) return { code: "triage-unreadable" };
	if (error.startsWith(TRIAGE_BROKE_RULE)) return { code: "triage-refused" };
	if (error.startsWith("reviewer ") && error.includes(REVIEW_TIMEOUT)) return { code: "review-timeout" };
	if (error.startsWith(EDITOR_BROKE_RULE)) return { code: "editor-refused" };
	if (error.startsWith(SHARED_ID)) return { code: "shared-id" };
	if (
		error.startsWith(DRAFT_UNREADABLE) ||
		// How runs that failed before said it.
		error.startsWith("The claim gate refused the draft twice: The reply must be one JSON object")
	)
		return { code: "draft-unreadable" };
	if (error.startsWith("The claim gate refused")) return { code: "draft-refused" };
	if (error.startsWith(SUPPORT_REFUSED)) return { code: "draft-unsupported" };
	// Runs that failed before the messages above.
	if (error.startsWith("The layout still fails after three fixes:")) return { code: "layout-failed" };
	if (few) return { code: "few-reviewers" };
	if (error.startsWith("The resume copy is no longer")) return { code: "copy-changed" };
	return { code: "unknown" };
}

/** What a failed run says about its error: the code and values the web translates, and the same in English. */
export function failure(error: string | null) {
	const { code, values = null } = classify(error);
	return { code, values, text: failureText(code, values ?? undefined) };
}

/** A saved error in today's words: a search that timed out before the settings page was renamed saved the old name. */
export const savedError = (error: string | null) =>
	classify(error).code === "search-timed-out" ? SEARCH_TIMED_OUT : error;

const roles = (count: number) => `${count} ${count === 1 ? "role" : "roles"}`;
/** A count of zero is left out, except the first. */
const counted = (counts: [number, string][]) =>
	`${counts
		.filter(([count], index) => index === 0 || count > 0)
		.map(([count, what]) => `${count} ${what}`)
		.join(", ")}.`;

/** One line for a finished step. */
export function summaryText(summary: RunSummary): string {
	switch (summary.code) {
		case "skipped":
			return "Skipped.";
		case "posting-saved":
			return "Posting saved.";
		case "draft":
			return { "core-fit": "Core fit.", intersection: "Intersection.", stretch: "Stretch." }[summary.classification];
		case "pages":
			return `Pages: ${summary.pages} of ${summary.target} targeted.`;
		case "terms":
			return `${summary.matched} of ${summary.total} terms matched.`;
		case "edited":
			return summary.changed ? "Revised the draft." : "No changes to the draft.";
		case "reviewers":
			// One connection gives one reviewer, so there is nothing to count it against.
			if (summary.total === 1)
				return `${summary.answered} ${summary.answered === 1 ? "reviewer" : "reviewers"} answered.`;
			return `${summary.answered} of ${summary.total} recorded reviewers answered.`;
		case "answers":
			return summary.drafted
				? `${summary.drafted} ${summary.drafted === 1 ? "answer" : "answers"} drafted.`
				: "No answers drafted.";
		case "note-prepared":
			return "Prepared the targeting note.";
		case "targets":
			return `Looking for ${summary.roles} target ${summary.roles === 1 ? "role" : "roles"}.`;
		case "chosen":
			return summary.roles ? `Chose ${roles(summary.roles)}.` : "No roles to read.";
		case "titles": {
			const { titles, companies, web } = summary;
			return [
				counted([
					[titles, titles === 1 ? "new title" : "new titles"],
					[summary.over, "past the limit"],
					[summary.dropped, "dropped on pay or office days"],
					[companies, companies === 1 ? "company couldn't be read" : "companies couldn't be read"],
				]),
				web ? "" : "Web search was skipped.",
				web?.failed ? `${web.failed} web ${web.failed === 1 ? "search" : "searches"} failed.` : "",
				web?.cutShort ? "Web search was cut short." : "",
			]
				.filter(Boolean)
				.join(" ");
		}
		case "shortlist":
			return counted([
				[summary.picked, "picked"],
				[summary.now, "to read now"],
				[summary.waiting, "waiting for the next search"],
				[summary.missed, "not looked at"],
			]);
		case "opened":
			return counted([
				[summary.open, "open"],
				[summary.closed, "closed"],
				[summary.unchecked, "couldn't be checked"],
				[summary.notOne, "not a posting"],
				[summary.known, "already known"],
			]);
		case "terms-read":
			return counted([
				[summary.read, "read"],
				[summary.kept, "read before"],
				[summary.failed, "failed"],
				[summary.left, "left for the next search"],
			]);
		case "scored":
			return counted([
				[summary.scored, "scored"],
				[summary.leftOut, "left out by a dealbreaker"],
				[summary.failed, "failed"],
				[summary.left, "left for the next search"],
			]);
		case "found":
			return counted([
				[summary.terms, "with terms"],
				[summary.scored, "scored"],
				[summary.good, "at or above your lowest score"],
				[summary.leftOut, "left out by a dealbreaker"],
				[summary.closed, "closed"],
				[summary.failed, "failed"],
				[summary.left, "left for the next search"],
			]);
		case "review-read":
			return `${summary.resume}, ${summary.sent ? "sent" : "edited"} ${dayOfYear(summary)}, and the saved posting`;
		case "reviewers-done":
			return `${summary.done} of ${summary.total} ${summary.total === 1 ? "reviewer is" : "reviewers are"} done`;
		case "review-scores":
			return `Fit ${listed(summary.scores.map((score) => `${score}%`))}`;
	}
}

const dayOfYear = ({ month, day }: { month: number; day: number }) =>
	new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(
		new Date(Date.UTC(LEAP_YEAR, month - 1, day)),
	);
/** "86%, 78% and 90%" */
const listed = (items: string[]) => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(items);

function resetTime(until: Date | string | null, timezone: string) {
	if (!until) return "";
	try {
		const day = (date: Date) => new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(date);
		return (
			" at " +
			new Intl.DateTimeFormat("en-US", {
				timeZone: timezone,
				// Another day is named: a used-up monthly budget starts again weeks from now.
				...(day(new Date(until)) === day(new Date()) ? {} : { month: "short", day: "numeric" }),
				hour: "numeric",
				minute: "2-digit",
				timeZoneName: "short",
			}).format(new Date(until))
		);
	} catch {
		return ` at ${new Date(until).toISOString()}`;
	}
}

type Limit = { provider: string | null; until: Date | string | null };
export const limitText = ({ provider, until }: Limit, timezone: string) =>
	`${provider ?? "The provider"} hit its limit. I'll go on${resetTime(until, timezone)} when the limit resets.`;

/** A build's report, as its message stores it. The web says the same from the event, in the reader's language. */
export function reportText(event: ReportEvent, timezone: string): string {
	if (event.kind === "completed") {
		const { company, resume, targetingNote, rounds } = event;
		const results = [resume ? "a resume" : null, targetingNote ? "the targeting note" : null].filter(Boolean);
		return [
			`The package for ${company} is built${results.length ? `: ${results.join(" and ")}` : ""}.`,
			...rounds.map(
				({ step, passed, answered }) =>
					`${stepLabel(step.key, step.position)}: ${passed} of ${answered} reviewers passed it.`,
			),
		].join(" ");
	}
	const { stopped } = event;
	const step = stopped && stepLabel(stopped.key, stopped.position);
	const from = stopped ? ` from step ${stopped.position + 1}` : "";
	switch (event.kind) {
		case "posting-reply":
			return `You sent the posting. I went on${from}.`;
		case "resume":
		case "retry": {
			const button = event.kind === "retry" ? "Retry" : "Resume";
			return `You pressed ${button} on the application. The ${event.company} build is queued${step ? ` to continue at ${step}` : ""}.`;
		}
		case "failed": {
			const kept = event.kept.map((position) => position + 1);
			const retained = kept.length
				? ` I kept the results of ${kept.length === 1 ? "step" : "steps"} ${kept.join(", ")}.`
				: "";
			// Publication can save a diagnostic note on failure, so don't claim that the card is unchanged.
			return `The ${event.company} build failed${step ? ` at the ${step} step` : ""}. ${failureText(event.failureCode, event.failureValues ?? undefined)} No new package was published.${retained}`;
		}
		case "provider-limit":
			return `The ${event.company} build is paused${step ? ` at ${step}` : ""}. ${limitText(event, timezone)}`;
		case "needs-input":
			return event.posting
				? `I couldn't start the ${event.company} build. Reply with the posting or a public HTTPS link, and I'll go on${from}.`
				: `I couldn't continue the ${event.company} build. This step needs input to continue.`;
	}
}
