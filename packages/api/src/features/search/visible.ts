import type { Role } from "./roles";
import type { CareerProfileData } from "@reactive-resume/schema/career";
import type { LeftOutReason, NotStated } from "@reactive-resume/schema/role-search";
import { directoryKey } from "@reactive-resume/schema/directory";
import { checkDealbreakers } from "./dealbreakers";
import { LEFT_OUT_MAX, LEFT_OUT_MS } from "./limits";
import { isPending, knownTerms } from "./roles";

type AssessedRole = Pick<Role, "assessment" | "description" | "pay" | "url">;

type RoleVerdict = { verdict: "shown" } | { verdict: "pending" } | { verdict: "left-out"; reasons: LeftOutReason[] };

/**
 * Whether New roles shows a found role, from what the last AI search saved for it and the settings as they are now. A
 * role nobody has read, one the AI gave no usable answer for and one whose text changed since are shown. One the search
 * found itself is pending until it is scored, unless its terms already leave it out.
 */
export function roleVerdict(row: AssessedRole, profile: CareerProfileData): RoleVerdict {
	const known = knownTerms(row);
	const passes = { verdict: isPending(row.assessment) ? "pending" : "shown" } as const;
	if (!known || known.status === "failed") return passes;
	const reasons: LeftOutReason[] = checkDealbreakers({
		terms: known.terms,
		url: row.url,
		preferences: profile,
	}).failed.map((failed) => ({ kind: "dealbreaker", ...failed }));
	const { minRoleScore } = profile;
	if (known.score !== undefined && known.score < minRoleScore)
		reasons.push({ kind: "score", score: known.score, minRoleScore });
	return reasons.length ? { verdict: "left-out", reasons } : passes;
}

/**
 * The terms a role's posting doesn't state, and the employer's own page when it wasn't found; undefined when its terms
 * aren't known. Pay in a currency the lowest base can't be compared with is still stated.
 */
export function notStated(row: AssessedRole, profile: CareerProfileData): NotStated[] | undefined {
	const known = knownTerms(row);
	if (!known) return undefined;
	const { unknowns } = checkDealbreakers({ terms: known.terms, url: row.url, preferences: profile });
	const terms = known.terms.pay ? unknowns.filter((term) => term !== "pay") : unknowns;
	return known.employerPage === false ? [...terms, "employerPage"] : terms;
}

const TERM_NAMES: Record<NotStated, string> = {
	pay: "pay",
	employment: "kind of employment",
	officeDays: "office days",
	onCall: "on-call",
	travelPercent: "travel",
	clearance: "security clearance",
	seniority: "seniority",
	hiringSystem: "hiring system",
	employerPage: "the employer's own page",
};

/** What Track keeps of a role's score on the application, null for a role without one. */
export function searchAssessment(row: AssessedRole, profile: CareerProfileData) {
	const known = knownTerms(row);
	if (known?.status !== "scored" || known.score === undefined) return null;
	const line = (label: string, items: string[]) => (items.length ? `${label}: ${items.join(" · ")}` : "");
	const missing = (notStated(row, profile) ?? []).map((term) => TERM_NAMES[term]);
	return {
		searchFit: known.score,
		searchAt: new Date(known.at),
		searchNotes: [known.note, line("Gaps", known.gaps ?? []), line("Not stated", missing)].filter(Boolean).join("\n"),
	};
}

/** The company's name, or the posting's site when the search found none. An imported link can be any text. */
export const companyOf = ({ company, url }: Pick<Role, "company" | "url">) =>
	company || URL.parse(url)?.hostname.replace(/^www\./, "") || url;

type LeftOutRow = AssessedRole & Pick<Role, "id" | "role" | "company">;

/** The left-out roles read lately, by company from A to Z, each company's last read first. */
export function leftOutByCompany(leftOut: { row: LeftOutRow; reasons: LeftOutReason[] }[], now = Date.now()) {
	const roles = leftOut
		.flatMap(({ row, reasons }) => {
			const { assessment, id, role, url } = row;
			if (!assessment || now - Date.parse(assessment.at) > LEFT_OUT_MS) return [];
			const { at: readAt, score = null } = assessment;
			return [{ company: companyOf(row), role: { id, role, url, reasons, score, readAt } }];
		})
		.sort((a, b) => Date.parse(b.role.readAt) - Date.parse(a.role.readAt))
		.slice(0, LEFT_OUT_MAX);
	const companies = new Map<string, { company: string; count: number; roles: (typeof roles)[number]["role"][] }>();
	for (const { company, role } of roles) {
		const key = directoryKey(company);
		const entry = companies.get(key) ?? { company, count: 0, roles: [] };
		entry.count = entry.roles.push(role);
		companies.set(key, entry);
	}
	return [...companies.values()].sort((a, b) => a.company.localeCompare(b.company, "en", { sensitivity: "base" }));
}
