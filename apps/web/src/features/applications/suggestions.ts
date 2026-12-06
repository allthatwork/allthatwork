import type { ApplicationSummary } from "./types";
import { FOUND_BY_IN_APP_SEARCH } from "@reactive-resume/schema/applications/data";

export const FOUND_ON_PRESETS = ["Greenhouse", "Ashby", "Lever", "LinkedIn", "Indeed", "Company website", "Other"];
export const FOUND_BY_PRESETS = ["Me", "Referral", "Recruiter", FOUND_BY_IN_APP_SEARCH];

type PickValues = (application: ApplicationSummary) => (string | null | undefined)[];

export function suggestValues(
	applications: ApplicationSummary[],
	pick: PickValues,
	presets: readonly string[] = [],
): string[] {
	const counts = new Map<string, { value: string; count: number }>();
	for (const application of applications) {
		for (const raw of pick(application)) {
			const value = raw?.trim();
			if (!value) continue;
			const key = value.toLowerCase();
			const seen = counts.get(key);
			if (seen) seen.count += 1;
			else counts.set(key, { value, count: 1 });
		}
	}
	const used = [...counts.values()]
		.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
		.map((entry) => entry.value);
	return [...used, ...presets.filter((preset) => !counts.has(preset.toLowerCase()))];
}

export const foundOnSuggestions = (applications: ApplicationSummary[]) =>
	suggestValues(applications, (application) => [application.source], FOUND_ON_PRESETS);

export const foundBySuggestions = (applications: ApplicationSummary[]) =>
	suggestValues(applications, (application) => [application.foundBy], FOUND_BY_PRESETS);

export function parseFit(text: string): number | null | undefined {
	const value = text.trim().replace(/%$/, "").trim();
	if (!value) return null;
	if (!/^\d{1,3}$/.test(value)) return undefined;
	const fit = Number(value);
	return fit <= 100 ? fit : undefined;
}
