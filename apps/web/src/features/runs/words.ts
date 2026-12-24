import type { Build } from "./queries";
import type { ReportEvent } from "@reactive-resume/schema/runs";
import { i18n } from "@lingui/core";
import { plural, select, t } from "@lingui/core/macro";
import { serverBudgetText } from "@/libs/error-message";

// What a run says, in the user's language. The server sends each text as a code with its values and as an English
// sentence. A code this version doesn't know shows that sentence, so every function ends with it. The messages are the
// server's sentences word for word (`packages/api/src/features/runs/words.ts`); `words.test.ts` compares them.

type Step = Build["steps"][number];
type Waiting = Extract<Build["display"]["pause"], { kind: "needs-input" }>;
type Failed = Pick<Build["display"], "failure" | "failureCode" | "failureValues">;

function buildStep(key: string) {
	switch (key) {
		case "setup":
			return t`Save the posting`;
		case "draft":
			return t({ context: "Step of a resume build", message: "Draft" });
		case "fit_draft":
			return t`Fit the draft`;
		case "mechanical_draft":
			return t`Check the draft`;
		case "editor":
			return t({ context: "Step of a resume build", message: "Editor" });
		case "fit_editor":
			return t`Fit the edited resume`;
		case "mechanical_editor":
			return t`Check the edited resume`;
		case "review_1":
			return t`Review round 1`;
		case "triage_1":
			return t`Triage`;
		case "fit_triage":
			return t`Fit the revised resume`;
		case "mechanical_triage":
			return t`Check the revised resume`;
		case "review_2":
			return t`Review round 2`;
		case "answers":
			return t`Application answers`;
		case "finish":
			return t`Finish`;
		default:
			return null;
	}
}

function searchStep(key: string) {
	switch (key) {
		case "setup":
			return t`Check your preferences`;
		case "find":
			return t`Look for new roles`;
		case "shortlist":
			return t`Pick which to read`;
		case "read":
			return t`Check they're open`;
		case "terms":
			return t`Read the terms`;
		case "score":
			return t`Score against Knowledge`;
		case "finish":
			return t`Finish`;
		default:
			return null;
	}
}

function reviewStep(key: string) {
	switch (key) {
		case "setup":
			return t`Read the job`;
		case "review":
			return t`Review the resume`;
		case "brief":
			return t`Compare with Knowledge`;
		case "finish":
			return t`Save the review`;
		default:
			return null;
	}
}

const stepNames: Partial<Record<string, (key: string) => string | null>> = {
	"resume-package": buildStep,
	"role-search": searchStep,
	"interview-prep": reviewStep,
};

/** A step's name. Two procedures can share a key, so it takes the run's procedure too. */
export function stepName(procedure: string, step: { key: string | null; position: number; label: string }) {
	const { key, position, label } = step;
	const known = key === null ? null : stepNames[procedure]?.(key);
	const number = position + 1;
	// The server names a step it has no name for by its position.
	return known ?? (label === `Step ${number}` ? t`Step ${number}` : label);
}

export const stepNameOf = ({ procedure }: Pick<Build, "procedure">, { key, position, display }: Step) =>
	stepName(procedure, { key, position, label: display.label });

/** A count of zero is left out, except the first. */
const counted = (counts: [number, string][]) =>
	`${counts
		.filter(([count], index) => index === 0 || count > 0)
		.map(([, text]) => text)
		.join(", ")}.`;

/** "86%, 78% and 90%". The server's English has no comma before "and", so American English takes the British list. */
export const percentages = (values: number[]) =>
	new Intl.ListFormat(i18n.locale === "en-US" ? "en-GB" : i18n.locale, { type: "conjunction" }).format(
		values.map((score) => t`${score}%`),
	);

/** What a step did. */
export function stepSummary({ summary, summaryCode: did }: Pick<Step["display"], "summary" | "summaryCode">) {
	switch (did?.code) {
		case "skipped":
			return t`Skipped.`;
		case "posting-saved":
			return t`Posting saved.`;
		case "draft":
			switch (did.classification) {
				case "core-fit":
					return t`Core fit.`;
				case "intersection":
					return t`Intersection.`;
				case "stretch":
					return t`Stretch.`;
				default:
					return summary;
			}
		case "pages": {
			const { pages, target } = did;
			return t`Pages: ${pages} of ${target} targeted.`;
		}
		case "terms": {
			const { matched, total } = did;
			return t`${matched} of ${total} terms matched.`;
		}
		case "edited":
			return did.changed ? t`Revised the draft.` : t`No changes to the draft.`;
		case "reviewers": {
			const { answered, total } = did;
			// One connection gives one reviewer, so there is nothing to count it against.
			if (total === 1)
				return plural(answered, { one: `${answered} reviewer answered.`, other: `${answered} reviewers answered.` });
			return t`${answered} of ${total} recorded reviewers answered.`;
		}
		case "answers": {
			const { drafted } = did;
			return drafted
				? plural(drafted, { one: `${drafted} answer drafted.`, other: `${drafted} answers drafted.` })
				: t`No answers drafted.`;
		}
		case "note-prepared":
			return t`Prepared the targeting note.`;
		case "targets": {
			const { roles } = did;
			return plural(roles, {
				one: `Looking for ${roles} target role.`,
				other: `Looking for ${roles} target roles.`,
			});
		}
		case "chosen": {
			const { roles } = did;
			return roles
				? plural(roles, { one: `Chose ${roles} role.`, other: `Chose ${roles} roles.` })
				: t`No roles to read.`;
		}
		case "titles": {
			const { titles, over, dropped, companies, web } = did;
			const failed = web?.failed ?? 0;
			return [
				counted([
					[titles, plural(titles, { one: `${titles} new title`, other: `${titles} new titles` })],
					[over, t`${over} past the limit`],
					[dropped, t`${dropped} dropped on pay or office days`],
					[
						companies,
						plural(companies, {
							one: `${companies} company couldn't be read`,
							other: `${companies} companies couldn't be read`,
						}),
					],
				]),
				web ? "" : t`Web search was skipped.`,
				failed ? plural(failed, { one: `${failed} web search failed.`, other: `${failed} web searches failed.` }) : "",
				web?.cutShort ? t`Web search was cut short.` : "",
			]
				.filter(Boolean)
				.join(" ");
		}
		case "shortlist": {
			const { picked, now, waiting, missed } = did;
			return counted([
				[picked, t`${picked} picked`],
				[now, t`${now} to read now`],
				[waiting, t`${waiting} waiting for the next search`],
				[missed, t`${missed} not looked at`],
			]);
		}
		case "opened": {
			const { open, closed, unchecked, notOne, known } = did;
			return counted([
				[open, t`${open} open`],
				[closed, t`${closed} closed`],
				[unchecked, t`${unchecked} couldn't be checked`],
				[notOne, t`${notOne} not a posting`],
				[known, t`${known} already known`],
			]);
		}
		case "terms-read": {
			const { read, kept, failed, left } = did;
			return counted([
				[read, t`${read} read`],
				[kept, t`${kept} read before`],
				[failed, t`${failed} failed`],
				[left, t`${left} left for the next search`],
			]);
		}
		case "scored": {
			const { scored, leftOut, failed, left } = did;
			return counted([
				[scored, t`${scored} scored`],
				[leftOut, t`${leftOut} left out by a dealbreaker`],
				[failed, t`${failed} failed`],
				[left, t`${left} left for the next search`],
			]);
		}
		case "found": {
			const { terms, scored, good, leftOut, closed, failed, left } = did;
			return counted([
				[terms, t`${terms} with terms`],
				[scored, t`${scored} scored`],
				[good, t`${good} at or above your lowest score`],
				[leftOut, t`${leftOut} left out by a dealbreaker`],
				[closed, t`${closed} closed`],
				[failed, t`${failed} failed`],
				[left, t`${left} left for the next search`],
			]);
		}
		case "review-read": {
			const { resume, sent, month, day } = did;
			// Any leap year: only the day shows.
			const date = new Intl.DateTimeFormat(i18n.locale, { month: "short", day: "numeric", timeZone: "UTC" }).format(
				Date.UTC(2000, month - 1, day),
			);
			return sent
				? t`${resume}, sent ${date}, and the saved posting`
				: t`${resume}, edited ${date}, and the saved posting`;
		}
		case "reviewers-done": {
			const { done, total } = did;
			return plural(total, {
				one: `${done} of ${total} reviewer is done`,
				other: `${done} of ${total} reviewers are done`,
			});
		}
		case "review-scores": {
			const scores = percentages(did.scores);
			return t`Fit ${scores}`;
		}
		default:
			return summary;
	}
}

/** Why a reviewer has no answer. */
export function reviewerNote({ note, noteCode }: Pick<Step["display"]["members"][number], "note" | "noteCode">) {
	switch (noteCode) {
		case "waiting":
			return t`Waiting for the provider limit to reset.`;
		case "provider-limit":
			return t`The provider limit prevented a review.`;
		case "no-review":
			return t`No review was recorded.`;
		default:
			return note;
	}
}

/** Why a run failed, with what to do about it. */
export function failureText({ failure, failureCode, failureValues }: Failed) {
	const { status, pages, target, layoutPages, lastPage, lengthFrom = "account", month, day } = failureValues ?? {};
	switch (failureCode) {
		case "unknown":
			return t`The run could not finish.`;
		case "status":
			return status === undefined ? failure : t`Status ${status}.`;
		case "request-failed":
			return t`The AI request failed. Check your connection and retry the build.`;
		case "timed-out":
			return t`The AI request timed out. Raise the time limit for one build call in Settings → AI → AI limits, or use a faster model, then retry this step.`;
		case "connection-unavailable":
			return t`This step's AI connection is no longer available. Choose another model, or fix the connection in Settings → AI and retry.`;
		case "no-connection":
			return t`Add an AI connection and test it, then retry the build.`;
		case "models-unreadable":
			return t`The models chosen for this run can't be read. Start the build over.`;
		case "lanes-changed":
			return t`The lanes changed during the build. Check the application's lanes and your preferences before retrying.`;
		case "copy-unavailable":
			return t`This build's resume copy is unavailable or its link changed. Restore the copy and its link, or start a new build.`;
		case "copy-public":
			return t`This resume copy is public. The build can continue only on a private copy.`;
		case "copy-locked":
			return t`This build's resume copy is locked. Unlock it, then retry the build.`;
		case "copy-changed":
			return t`The reviewed resume changed. Start a new build.`;
		case "posting-closed":
			return t`The posting is closed.`;
		case "application-gone":
			return t`The application is gone.`;
		case "no-resume":
			return t`Create a resume for the build to start from.`;
		case "worker-stopped":
			return t`The worker stopped while running this step.`;
		case "procedure-changed":
			return t`The procedure changed since this run started.`;
		case "procedure-gone":
			return t`This run's procedure no longer exists.`;
		case "package-too-large":
			return t`The package and earlier results do not fit on this application. Check the targeting note and reviews.`;
		case "shared-id":
			return t`Two entries of the base resume share an id, so the build can't tell them apart. Re-create one of them in the resume, then choose Start over.`;
		case "draft-unreadable":
			return t`The model's answer couldn't be read. Retry to ask again. If it keeps failing, choose another model for the writer in Settings and start over.`;
		case "draft-refused":
			return t`The draft failed the claim check.`;
		case "draft-unsupported":
			return t`The draft states something your facts don't support. Retry writes a new draft. After changing facts, choose Start over.`;
		case "editor-unreadable":
			return t`The editor's reply couldn't be read. Retry to ask the editor for a new reply.`;
		case "editor-refused":
			return t`The editor made a change that failed the claim check.`;
		case "triage-unreadable":
			return t`Triage's reply couldn't be read. Retry to ask for a new triage reply.`;
		case "triage-refused":
			return t`A triage edit failed the claim check. Retry asks triage again. After changing facts or rules, choose Start over.`;
		case "review-timeout":
			return t`Too few reviews came in after 24 hours. Check your provider limits before retrying.`;
		case "few-reviewers":
			return t`Too few reviewers answered.`;
		case "no-facts":
			return t`This build has no facts to write from. Add or import some in Career → Knowledge, or switch on the ones you have, then choose Start over.`;
		case "layout-fails":
			return t`The layout still fails after three tries. The targeting note says which check. Retry asks again.`;
		case "layout-failed":
			return t`The resume did not fit after layout adjustments.`;
		case "search-connection-changed":
			return t`The AI connection changed since this search started. Start a new search.`;
		case "search-no-knowledge":
			return t`Add facts to Knowledge first, so roles can be scored.`;
		case "search-no-target-roles":
			return t`Add target roles in Preferences first.`;
		case "search-replies-unreadable":
			return t`The AI's replies couldn't be read. Choose another model, then start a new search.`;
		case "search-timed-out":
			return t`The AI didn't finish within the time limit. Raise "Time limit for Fit, Apply and other actions" in Settings → AI → AI limits, or use a faster model, then start a new search.`;
		case "search-changed":
			return t`The AI search changed since this one started. Start a new search.`;
		case "search-failed":
			return t`The AI search couldn't finish. Try again.`;
		case "ai-budget":
			// Any leap year: only the day shows.
			return month === undefined || day === undefined
				? failure
				: serverBudgetText({ resetAt: new Date(Date.UTC(2000, month - 1, day)).toISOString(), timeZone: "UTC" });
		case "review-unreadable":
			return t`The review's reply couldn't be read twice.`;
		case "review-request-failed":
			return t`The AI request failed. Check your connection and retry the review.`;
		case "review-no-connection":
			return t`Add an AI connection and test it, then retry the review.`;
		case "review-no-resume":
			return t`No sent resume is saved for this application. Pick the resume you sent to review it.`;
		case "review-no-posting":
			return t`Add the job posting to this application first.`;
		case "review-resume-gone":
			return t`The resume you picked is gone. Pick another one.`;
		case "review-resume-changed":
			return t`The resume's picture or fonts changed while it was being reviewed. Start the review again.`;
		case "review-interview-gone":
			return t`The interview is no longer on this application. Start the review again.`;
	}
	// The rest are about the resume's length and need its page counts.
	if (pages === undefined || target === undefined) return failure;
	switch (failureCode) {
		case "base-too-long": {
			const long = t`The resume this build starts from can't get shorter than ${plural(pages, { one: `${pages} page`, other: `${pages} pages` })}, and its length is set to ${target}. Set Resume length to ${pages} in ${select(lengthFrom, { resume: "the base resume's Design → Page", other: "Settings → Preferences" })}, or shorten that resume, then choose Start over.`;
			return layoutPages && layoutPages > target
				? `${long} ${t`Its layout has ${layoutPages} pages: Design → Page → Pages and sections merges them.`}`
				: long;
		}
		case "nothing-to-remove":
			return t`The resume runs to ${plural(pages, { one: `${pages} page`, other: `${pages} pages` })} with nothing left this build may remove, and its length is set to ${target}. Raise Resume length in ${select(lengthFrom, { resume: "the base resume's Design → Page", other: "Settings → Preferences" })}, or shorten the parts a build doesn't change, such as education, custom sections and the sidebar. Then choose Start over.`;
		case "still-too-long":
			return t`The resume still runs to ${plural(pages, { one: `${pages} page`, other: `${pages} pages` })} after three tries, and its length is set to ${target}. Retry asks again. Or raise Resume length in ${select(lengthFrom, { resume: "the base resume's Design → Page", other: "Settings → Preferences" })} and choose Start over.`;
		case "still-too-short":
			return lastPage === undefined
				? failure
				: t`The resume is still too short after three tries: ${plural(pages, { one: `${pages} page`, other: `${pages} pages` })} for a length of ${target}, the last page ${lastPage}% full. Retry asks again. Or add facts in Career → Knowledge or lower Resume length in ${select(lengthFrom, { resume: "the base resume's Design → Page", other: "Settings → Preferences" })}, then choose Start over.`;
		default:
			return failure;
	}
}

/** What a paused run needs from the user. */
export function pauseText({ kind, posting, explanation }: Waiting) {
	if (kind !== "needs-input") return explanation;
	return posting
		? t`Paste the posting text or a public HTTPS link that opens without signing in.`
		: t`This step needs input to continue.`;
}

/** The name of a step in a report, which only a build writes with an event. */
const reportStep = ({ key, position }: { key: string; position: number }) =>
	stepName("resume-package", { key, position, label: `Step ${position + 1}` });

function stoppedText(event: Exclude<ReportEvent, { kind: "completed" }>, when: (time: string) => string) {
	const step = event.stopped && reportStep(event.stopped);
	const number = event.stopped && event.stopped.position + 1;
	if (event.kind === "posting-reply")
		return number === null
			? [t`You sent the posting. I went on.`]
			: [t`You sent the posting. I went on from step ${number}.`];
	const { company } = event;
	switch (event.kind) {
		case "resume":
		case "retry":
			return [
				event.kind === "retry" ? t`You pressed Retry on the application.` : t`You pressed Resume on the application.`,
				step ? t`The ${company} build is queued to continue at ${step}.` : t`The ${company} build is queued.`,
			];
		case "failed": {
			const { failureCode, failureValues, kept } = event;
			const count = kept.length;
			// Narrow gives "1, 2, 3" in English, as the stored text has it. The "unit" type writes 123 in Chinese.
			const steps = new Intl.ListFormat(i18n.locale, { type: "conjunction", style: "narrow" }).format(
				kept.map((position) => String(position + 1)),
			);
			return [
				step ? t`The ${company} build failed at the ${step} step.` : t`The ${company} build failed.`,
				failureText({ failure: null, failureCode, failureValues }),
				t`No new package was published.`,
				count > 0 &&
					plural(count, {
						one: `I kept the results of step ${steps}.`,
						other: `I kept the results of steps ${steps}.`,
					}),
			];
		}
		case "provider-limit": {
			const { provider, until } = event;
			const time = until && when(until);
			return [
				step ? t`The ${company} build is paused at ${step}.` : t`The ${company} build is paused.`,
				provider ? t`${provider} hit its limit.` : t`The provider hit its limit.`,
				time ? t`I'll go on at ${time} when the limit resets.` : t`I'll go on when the limit resets.`,
			];
		}
		case "needs-input":
			if (!event.posting) return [t`I couldn't continue the ${company} build.`, t`This step needs input to continue.`];
			return [
				t`I couldn't start the ${company} build.`,
				number === null
					? t`Reply with the posting or a public HTTPS link, and I'll go on.`
					: t`Reply with the posting or a public HTTPS link, and I'll go on from step ${number}.`,
			];
	}
}

/**
 * A build's report from what its message recorded (`when` writes the reset time). Null when a part of it can't be said,
 * such as a failure without the values its sentence needs: the message then shows its stored text.
 */
export function reportText(event: ReportEvent, when: (time: string) => string) {
	if (event.kind !== "completed") {
		const sentences = stoppedText(event, when);
		return sentences.includes(null) ? null : sentences.filter(Boolean).join(" ");
	}
	const { company, resume, targetingNote, rounds } = event;
	const results = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format([
		...(resume ? [t({ context: "What a resume build delivered", message: "a resume" })] : []),
		...(targetingNote ? [t({ context: "What a resume build delivered", message: "the targeting note" })] : []),
	]);
	return [
		results ? t`The package for ${company} is built: ${results}.` : t`The package for ${company} is built.`,
		...rounds.map(({ step: { key, position }, passed, answered }) => {
			const step = reportStep({ key, position });
			return t`${step}: ${passed} of ${answered} reviewers passed it.`;
		}),
	].join(" ");
}
