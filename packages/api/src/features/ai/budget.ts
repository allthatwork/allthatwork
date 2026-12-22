import type { AiUsage } from "./usage";
import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { RetryError } from "ai";
import { and, eq, gte, lt, sum } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import { aiRequest, user } from "@reactive-resume/db/schema";
import { env } from "@reactive-resume/env/server";
import { httpStatus } from "@reactive-resume/utils/http-status";
import { serverProviderId } from "../ai-providers/identity";
import { budgetUsedUp } from "./errors";
import { BUDGET_USED_UP_PERCENT, MICROS_PER_USD } from "./limits";

/** What each account may spend in a month on the server's connection, in millionths of a dollar, and the model's prices. */
export type AiBudget = { micros: number; inputUsdPerMillion: number; outputUsdPerMillion: number };

const AI_BUDGET_REACHED = "AI_BUDGET_REACHED";

/** The budget a request counts against, or null: only the server's connection has one, and only when the operator sets it. */
export function budgetFor(usage: Pick<AiUsage, "userId" | "providerId">): AiBudget | null {
	// The server doesn't start with a budget and without both prices.
	if (!env.AI_MONTHLY_BUDGET_USD || !env.AI_INPUT_USD_PER_MILLION || !env.AI_OUTPUT_USD_PER_MILLION) return null;
	if (usage.providerId !== serverProviderId(usage.userId)) return null;
	return {
		micros: Math.round(env.AI_MONTHLY_BUDGET_USD * MICROS_PER_USD),
		inputUsdPerMillion: env.AI_INPUT_USD_PER_MILLION,
		outputUsdPerMillion: env.AI_OUTPUT_USD_PER_MILLION,
	};
}

/** The calendar month a moment is in, in UTC: from `start` up to but not including `end`. */
export const budgetMonth = (now: Date) => ({
	start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
	end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
});

/** Tokens at the operator's prices, in millionths of a dollar (a price per million tokens is that many per token), rounded up. */
export const tokenCost = (tokens: { input: number; output: number }, budget: AiBudget) =>
	Math.ceil(tokens.input * budget.inputUsdPerMillion + tokens.output * budget.outputUsdPerMillion);

/** Rounded down, so only a budget that is used up reads 100. */
export const usedPercent = (spent: number, budget: AiBudget) =>
	Math.min(BUDGET_USED_UP_PERCENT, Math.floor((spent / budget.micros) * BUDGET_USED_UP_PERCENT));

/** What the account's requests of that month count for. Personal connections have no cost, so they add nothing. */
async function spentIn(month: ReturnType<typeof budgetMonth>, userId: string, reader: DbOrTx) {
	const [row] = await reader
		.select({ micros: sum(aiRequest.costMicros).mapWith(Number) })
		.from(aiRequest)
		.where(
			and(eq(aiRequest.userId, userId), gte(aiRequest.createdAt, month.start), lt(aiRequest.createdAt, month.end)),
		);
	return row?.micros ?? 0;
}

/** Refuses once the account's counted cost has reached its budget. The caller holds the user lock. */
export async function assertBudgetLeft(usage: Pick<AiUsage, "userId" | "providerId">, reader: DbOrTx, now: Date) {
	const budget = budgetFor(usage);
	if (!budget) return;
	const month = budgetMonth(now);
	if ((await spentIn(month, usage.userId, reader)) < budget.micros) return;
	const [owner] = await reader.select({ timezone: user.timezone }).from(user).where(eq(user.id, usage.userId));
	const timeZone = owner?.timezone ?? "UTC";
	throw new ORPCError(AI_BUDGET_REACHED, {
		status: httpStatus.tooManyRequests,
		message: budgetUsedUp(month.end, timeZone),
		data: { resetAt: month.end.toISOString(), timeZone },
	});
}

type BudgetError = ORPCError<typeof AI_BUDGET_REACHED, { resetAt: string; timeZone: string }>;

/**
 * The budget error an error is or wraps, or null: a provider's SDK can put its own around what its fetch threw, and the
 * AI SDK puts a `RetryError` around the refusal of a second try.
 */
export function budgetErrorIn(error: unknown): BudgetError | null {
	let current = error;
	while (current instanceof Error) {
		if (current instanceof ORPCError && current.code === AI_BUDGET_REACHED) return current;
		current = RetryError.isInstance(current) ? current.lastError : current.cause;
	}
	return null;
}

/** The budget error of a request that would be sent on the server's connection now, or null while some budget is left. */
export async function usedUpBudget(userId: string) {
	try {
		await assertBudgetLeft({ userId, providerId: serverProviderId(userId) }, db, new Date());
		return null;
	} catch (error) {
		const refused = budgetErrorIn(error);
		if (!refused) throw error;
		return refused;
	}
}

/** How much of this month's budget the account has used, and when it starts again; null without a budget. */
export async function readBudget(userId: string, now = new Date()) {
	const budget = budgetFor({ userId, providerId: serverProviderId(userId) });
	if (!budget) return null;
	const month = budgetMonth(now);
	return { usedPercent: usedPercent(await spentIn(month, userId, db), budget), resetAt: month.end };
}
