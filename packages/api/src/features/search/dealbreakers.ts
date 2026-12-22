import type { CareerProfileData } from "@reactive-resume/schema/career";
import type { RoleTerms } from "@reactive-resume/schema/role-search";
import { BOARD_ATS_NAMES } from "@reactive-resume/schema/boards";
import { payAgainst } from "../boards/screen";

/** Each hiring system by name, with the domains its job pages are on. */
const HIRING_SYSTEMS: [name: string, domains: string[]][] = [
	[BOARD_ATS_NAMES.greenhouse, ["greenhouse.io"]],
	[BOARD_ATS_NAMES.ashby, ["ashbyhq.com"]],
	[BOARD_ATS_NAMES.lever, ["lever.co"]],
	["Workday", ["myworkdayjobs.com", "myworkdaysite.com"]],
	["iCIMS", ["icims.com"]],
	["SmartRecruiters", ["smartrecruiters.com"]],
	["Workable", ["workable.com"]],
	["Teamtailor", ["teamtailor.com"]],
	["Recruitee", ["recruitee.com"]],
	["Personio", ["personio.com", "personio.de"]],
	["Taleo", ["taleo.net"]],
	["SuccessFactors", ["successfactors.com", "successfactors.eu", "sapsf.com", "sapsf.eu"]],
	["BambooHR", ["bamboohr.com"]],
];

/** The hiring system a posting's address belongs to, or null when the address doesn't tell. */
export function hiringSystemOf(url: string) {
	const parsed = URL.parse(url);
	if (!parsed) return null;
	const host = parsed.hostname;
	const onDomain = (domain: string) => host === domain || host.endsWith(`.${domain}`);
	const byHost = HIRING_SYSTEMS.find(([, domains]) => domains.some(onDomain))?.[0];
	if (byHost) return byHost;
	// A Greenhouse posting shown on the company's own site carries its Greenhouse job id.
	return /^\d+$/.test(parsed.searchParams.get("gh_jid") ?? "") ? BOARD_ATS_NAMES.greenhouse : null;
}

export type Dealbreaker = keyof RoleTerms | "hiringSystem";

type Verdict = "pass" | "fail" | "unknown";

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Checks a posting's terms against the user's dealbreakers. `failed` names each one the posting breaks, with what it
 * states: the posting's words, or the hiring system's name. `unknowns` names the terms the posting doesn't state: pay,
 * office days, on-call and travel always, the others only when that dealbreaker is set. An unknown is never a fail.
 */
export function checkDealbreakers({
	terms,
	url,
	preferences: { minBase, maxOfficeDays, dealbreakers },
}: {
	terms: RoleTerms;
	url: string;
	preferences: Pick<CareerProfileData, "minBase" | "maxOfficeDays" | "dealbreakers">;
}) {
	const failed: { dealbreaker: Dealbreaker; stated: string }[] = [];
	const unknowns: Dealbreaker[] = [];
	const check = <T>(
		dealbreaker: Dealbreaker,
		term: { value: T; quote: string } | null,
		verdictOf: (value: T) => Verdict,
	) => {
		const verdict = term ? verdictOf(term.value) : "unknown";
		if (verdict === "unknown") unknowns.push(dealbreaker);
		else if (term && verdict === "fail") failed.push({ dealbreaker, stated: term.quote });
	};
	const failWhen = (broken: boolean): Verdict => (broken ? "fail" : "pass");

	check("pay", terms.pay, (pay) => payAgainst(pay, minBase));
	check("officeDays", terms.officeDays, (days) => failWhen(maxOfficeDays !== null && days > maxOfficeDays));
	check("onCall", terms.onCall, (onCall) =>
		failWhen(dealbreakers.noRoundTheClockOnCall && onCall === "round-the-clock"),
	);
	check("travelPercent", terms.travelPercent, (percent) =>
		failWhen(dealbreakers.maxTravelPercent !== null && percent > dealbreakers.maxTravelPercent),
	);
	if (dealbreakers.employment.length)
		check("employment", terms.employment, (kind) => failWhen(!dealbreakers.employment.includes(kind)));
	if (dealbreakers.seniority.length)
		check("seniority", terms.seniority, (level) => failWhen(!dealbreakers.seniority.includes(level)));
	if (dealbreakers.skipClearanceRequired)
		check("clearance", terms.clearance, (clearance) => failWhen(clearance === "required"));
	if (dealbreakers.skipHiringSystems.length) {
		const system = hiringSystemOf(url);
		check("hiringSystem", system === null ? null : { value: system, quote: system }, (name) =>
			failWhen(dealbreakers.skipHiringSystems.some((skipped) => sameName(skipped, name))),
		);
	}
	return { failed, unknowns };
}
