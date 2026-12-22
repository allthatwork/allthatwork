import type { BoardPay } from "@reactive-resume/schema/boards";
import type { LeftOutReason, NotStated, RoleAssessment } from "@reactive-resume/schema/role-search";
import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";

// What the AI search made of a found role, in the user's language. The API sends codes and values, never sentences.

type ReadRole = { assessment?: RoleAssessment | null | undefined; notStated?: NotStated[] | undefined };

/**
 * The AI search's reading of a role, or null when there is none for the posting's text as it is now (`notStated` is
 * there only while it is).
 */
export const readingOf = ({ assessment, notStated }: ReadRole) =>
	assessment && notStated ? { ...assessment, notStated } : null;

export type RoleReading = NonNullable<ReturnType<typeof readingOf>>;

/** A role's score out of 100, or null when it has none. */
export function scoreOf(role: ReadRole) {
	const reading = readingOf(role);
	return reading?.status === "scored" ? (reading.score ?? null) : null;
}

/** Scored roles first, the highest score first. The rest are equal. */
export const byScore = (a: ReadRole, b: ReadRole) => (scoreOf(b) ?? -1) - (scoreOf(a) ?? -1);

const termName = (term: Exclude<NotStated, "employerPage">) =>
	({
		pay: t({ context: "Something a job posting doesn't state", message: "salary" }),
		employment: t({ context: "Something a job posting doesn't state", message: "kind of employment" }),
		officeDays: t({ context: "Something a job posting doesn't state", message: "office days" }),
		onCall: t({ context: "Something a job posting doesn't state", message: "on-call" }),
		travelPercent: t({ context: "Something a job posting doesn't state", message: "travel" }),
		clearance: t({ context: "Something a job posting doesn't state", message: "security clearance" }),
		seniority: t({ context: "Something a job posting doesn't state", message: "seniority" }),
		hiringSystem: t({ context: "Something a job posting doesn't state", message: "hiring system" }),
	})[term];

/** "on-call, travel": the terms a posting leaves out, or "" for none. The employer's own page isn't one of them. */
export const notStatedText = (notStated: readonly NotStated[]) =>
	new Intl.ListFormat(i18n.locale, { type: "conjunction", style: "narrow" }).format(
		notStated.filter((term) => term !== "employerPage").map(termName),
	);

type Reason<D> = Extract<LeftOutReason, { dealbreaker: D }>;

const employmentText = (kind: Reason<"employment">["value"]) =>
	({
		"full-time": t`Full-time role`,
		"part-time": t`Part-time role`,
		contract: t`Contract role`,
		temporary: t`Temporary role`,
		internship: t`Internship`,
	})[kind];

const levelName = (level: Reason<"seniority">["value"]) =>
	({
		intern: t({ context: "Level of a role", message: "Intern" }),
		junior: t({ context: "Level of a role", message: "Junior" }),
		mid: t({ context: "Level of a role", message: "Mid" }),
		senior: t({ context: "Level of a role", message: "Senior" }),
		staff: t({ context: "Level of a role", message: "Staff" }),
		principal: t({ context: "Level of a role", message: "Principal" }),
		manager: t({ context: "Level of a role", message: "Manager" }),
		executive: t({ context: "Level of a role", message: "Executive" }),
	})[level];

const amountText = (value: number) => i18n.number(value, { maximumFractionDigits: 2 });

function per(period: BoardPay["period"], amount: string) {
	if (period === "hour") return t`${amount} an hour`;
	if (period === "month") return t`${amount} a month`;
	return t`${amount} a year`;
}

function payText({ value: { min, max, currency, period }, limit }: Reason<"pay">) {
	const pay = per(period, `${currency} ${amountText(max ?? min ?? 0)}`);
	// The period is said once when it is the same.
	const amount = amountText(limit.amount);
	const minimum = period === limit.period ? amount : per(limit.period, amount);
	return max === null || max === min
		? t`Pays ${pay}, your minimum is ${minimum}`
		: t`Pays up to ${pay}, your minimum is ${minimum}`;
}

const percent = (value: number) => i18n.number(value / 100, { style: "percent", maximumFractionDigits: 2 });

/** Why a role was left out, in plain words. */
export function reasonText(reason: LeftOutReason) {
	if (reason.kind === "score") {
		const { score, minRoleScore } = reason;
		return t`Scored ${score}, you show ${minRoleScore} and up`;
	}
	switch (reason.dealbreaker) {
		case "pay":
			return payText(reason);
		case "officeDays": {
			const { value, limit } = reason;
			return plural(value, {
				one: `# office day a week, your limit is ${limit}`,
				other: `# office days a week, your limit is ${limit}`,
			});
		}
		case "onCall":
			return t`Round-the-clock on-call`;
		case "travelPercent": {
			const travel = percent(reason.value);
			const limit = percent(reason.limit);
			return t`${travel} travel, your limit is ${limit}`;
		}
		case "employment":
			return employmentText(reason.value);
		case "seniority": {
			const level = levelName(reason.value);
			const wanted = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(reason.limit.map(levelName));
			return t`${level} level, you look for ${wanted}`;
		}
		case "clearance":
			return t`Requires a security clearance`;
		case "hiringSystem": {
			const system = reason.stated;
			return t`Posted on ${system}`;
		}
	}
}
