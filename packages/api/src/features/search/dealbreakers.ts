import type { CareerProfileData } from "@reactive-resume/schema/career";
import type { BrokenDealbreaker, Dealbreaker, RoleTerms } from "@reactive-resume/schema/role-search";
import { BOARD_ATS_NAMES } from "@reactive-resume/schema/boards";
import { payAgainst, topPay } from "../boards/screen";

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

/** What a term breaks, `false` when it breaks nothing, or "unknown" when the posting's words don't tell. */
type Verdict = Without<BrokenDealbreaker, "kind" | "stated"> | false | "unknown";
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Checks a posting's terms against the user's dealbreakers. `failed` names each one the posting breaks, with what it
 * states, as its own words (or the hiring system's name) and as the value read from them, and the setting it breaks.
 * `unknowns` names the terms the posting doesn't state: pay, office days, on-call and travel always, the others only
 * when that dealbreaker is set. An unknown is never a fail.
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
	const failed: BrokenDealbreaker[] = [];
	const unknowns: Dealbreaker[] = [];
	const check = <T>(
		dealbreaker: Dealbreaker,
		term: { value: T; quote: string } | null,
		verdictOf: (value: T) => Verdict,
	) => {
		const verdict = term ? verdictOf(term.value) : "unknown";
		if (verdict === "unknown") unknowns.push(dealbreaker);
		else if (term && verdict) failed.push({ kind: "dealbreaker", ...verdict, stated: term.quote });
	};
	const { maxTravelPercent, employment, seniority } = dealbreakers;

	check("pay", terms.pay, (pay) => {
		const verdict = payAgainst(pay, minBase);
		if (verdict !== "fail") return verdict === "unknown" && verdict;
		const { amount, currency, period } = minBase;
		const value = topPay(pay, currency);
		return !!value && amount !== null && { dealbreaker: "pay", value, limit: { amount, period } };
	});
	check(
		"officeDays",
		terms.officeDays,
		(value) =>
			maxOfficeDays !== null && value > maxOfficeDays && { dealbreaker: "officeDays", value, limit: maxOfficeDays },
	);
	check(
		"onCall",
		terms.onCall,
		(onCall) => dealbreakers.noRoundTheClockOnCall && onCall === "round-the-clock" && { dealbreaker: "onCall" },
	);
	check(
		"travelPercent",
		terms.travelPercent,
		(value) =>
			maxTravelPercent !== null &&
			value > maxTravelPercent && { dealbreaker: "travelPercent", value, limit: maxTravelPercent },
	);
	if (employment.length)
		check(
			"employment",
			terms.employment,
			(value) => !employment.includes(value) && { dealbreaker: "employment", value },
		);
	if (seniority.length)
		check(
			"seniority",
			terms.seniority,
			(value) => !seniority.includes(value) && { dealbreaker: "seniority", value, limit: seniority },
		);
	if (dealbreakers.skipClearanceRequired)
		check("clearance", terms.clearance, (clearance) => clearance === "required" && { dealbreaker: "clearance" });
	if (dealbreakers.skipHiringSystems.length) {
		const system = hiringSystemOf(url);
		check(
			"hiringSystem",
			system === null ? null : { value: system, quote: system },
			(name) =>
				dealbreakers.skipHiringSystems.some((skipped) => sameName(skipped, name)) && { dealbreaker: "hiringSystem" },
		);
	}
	return { failed, unknowns };
}
