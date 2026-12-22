import { LEAP_YEAR } from "./limits";

/** How the text of a used-up budget starts, for the places that keep only messages they know. */
const BUDGET_USED_UP = "You've used this month's AI budget on this server. It starts again on ";

/** Names the day the budget starts again in the account's timezone. */
export const budgetUsedUp = (resetAt: Date, timeZone: string) =>
	`${BUDGET_USED_UP}${new Intl.DateTimeFormat("en-US", { timeZone, month: "long", day: "numeric" }).format(resetAt)}.`;

/** The same from the day alone. */
export const budgetUsedUpUntil = ({ month, day }: { month: number; day: number }) =>
	budgetUsedUp(new Date(Date.UTC(LEAP_YEAR, month - 1, day)), "UTC");

/** The day a saved error says the budget starts again, or null for any other error. */
export function budgetDayIn(error: string) {
	if (!error.startsWith(BUDGET_USED_UP)) return null;
	const [name] = /^[A-Z][a-z]+ \d{1,2}(?=\.)/.exec(error.slice(BUDGET_USED_UP.length)) ?? [];
	const date = new Date(`${name}, ${LEAP_YEAR} UTC`);
	return Number.isNaN(date.getTime()) ? null : { month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
