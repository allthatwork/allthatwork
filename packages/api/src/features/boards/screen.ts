import type { BoardPay } from "@reactive-resume/schema/boards";
import type { CareerProfileData } from "@reactive-resume/schema/career";
import { matchOpportunity } from "../career/matching";
import { ONSITE_OFFICE_DAYS, PERIODS_PER_YEAR, WORD_DAYS } from "./limits";

export type ScreenPreferences = Pick<
	CareerProfileData,
	"targetRoles" | "excludeTitles" | "locations" | "minBase" | "maxOfficeDays"
>;

export type ScreenedPosting = {
	title: string;
	location: string;
	remote: boolean;
	workplace: string | null;
	pay: BoardPay[];
	description: string;
};

export const hasExcludedWord = (title: string, excludeTitles: string[]) =>
	matchOpportunity(title, excludeTitles).matches.length > 0;

export function passesTitleAndPlace(posting: ScreenedPosting, preferences: ScreenPreferences) {
	if (matchOpportunity(posting.title, preferences.targetRoles).matches.length === 0) return false;
	if (hasExcludedWord(posting.title, preferences.excludeTitles)) return false;
	if (!preferences.locations.length) return true;
	const place = [posting.location, posting.remote ? "Remote" : ""].join(" ");
	return matchOpportunity(place, preferences.locations).matches.length > 0;
}

const statedPay = (pay: BoardPay[]) => pay.filter((range) => (range.max ?? range.min) !== null);
const yearlyTop = (range: BoardPay) => (range.max ?? range.min ?? 0) * PERIODS_PER_YEAR[range.period];

/** The posted range that pays the most in a currency, if one does. */
export const topPay = (pay: BoardPay[], currency: string) =>
	statedPay(pay)
		.filter((range) => range.currency === currency)
		.sort((a, b) => yearlyTop(b) - yearlyTop(a))
		.at(0);

/** Whether posted pay reaches the minimum. Unknown when no amount is posted, or none in the minimum's currency. */
export function payAgainst(pay: BoardPay[], minBase: ScreenPreferences["minBase"]) {
	if (!statedPay(pay).length) return "unknown";
	if (minBase.amount === null || minBase.amount <= 0) return "pass";
	const top = topPay(pay, minBase.currency);
	if (!top) return "unknown";
	return yearlyTop(top) >= minBase.amount * PERIODS_PER_YEAR[minBase.period] ? "pass" : "fail";
}

export const payReaches = (pay: BoardPay[], minBase: ScreenPreferences["minBase"]) =>
	payAgainst(pay, minBase) !== "fail";

const DAYS = String.raw`([1-5]|one|two|three|four|five)`;
const OFFICE_DAYS = [
	new RegExp(
		String.raw`\b${DAYS}\s*(?:days?|x)\s*(?:a|per|each|/)\s*week\s*(?:in|at|from)\s*(?:the|our|an?)?\s*(?:office|on-?site)`,
		"i",
	),
	new RegExp(String.raw`\b${DAYS}\s*(?:days?|x)\s*(?:a|per|each|/)\s*week\s*(?:in-office|on-?site)`, "i"),
	new RegExp(String.raw`\b(?:in[- ]office|on-?site|in the office)\s*${DAYS}\s*days?`, "i"),
	new RegExp(String.raw`\b${DAYS}\s*(?:office|in-office|on-?site)\s*days?`, "i"),
];

export function officeDaysStated(posting: Pick<ScreenedPosting, "workplace" | "description" | "location">) {
	for (const pattern of OFFICE_DAYS) {
		const found = pattern.exec(posting.description)?.[1]?.toLowerCase();
		if (found) return WORD_DAYS[found] ?? Number(found);
	}
	if (posting.workplace === "onsite") return ONSITE_OFFICE_DAYS;
	if (posting.workplace === "hybrid" || /\bhybrid\b/i.test(posting.location)) return 1;
	if (posting.workplace === "remote") return 0;
	return null;
}

export function passesPayAndOffice(posting: ScreenedPosting, preferences: ScreenPreferences) {
	if (!payReaches(posting.pay, preferences.minBase)) return false;
	if (preferences.maxOfficeDays === null) return true;
	const stated = officeDaysStated(posting);
	return stated === null || stated <= preferences.maxOfficeDays;
}

export const passesScreen = (posting: ScreenedPosting, preferences: ScreenPreferences) =>
	passesTitleAndPlace(posting, preferences) && passesPayAndOffice(posting, preferences);
