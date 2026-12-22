import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { RetryError } from "ai";
import fc from "fast-check";
import { serverProviderId } from "../ai-providers/identity";

const env = vi.hoisted(() => ({}) as Record<string, number | undefined>);
vi.mock("@reactive-resume/env/server", () => ({ env }));
vi.mock("@reactive-resume/db/client", () => ({ db: {} }));

const { budgetErrorIn, budgetFor, budgetMonth, tokenCost, usedPercent } = await import("./budget");

const budget = { micros: 5_000_000, inputUsdPerMillion: 0.25, outputUsdPerMillion: 2 };

beforeEach(() => {
	env.AI_MONTHLY_BUDGET_USD = 5;
	env.AI_INPUT_USD_PER_MILLION = 0.25;
	env.AI_OUTPUT_USD_PER_MILLION = 2;
});

describe("which requests count", () => {
	it("is the server's connection, for that account, and only with a budget", () => {
		expect(budgetFor({ userId: "alice", providerId: serverProviderId("alice") })).toEqual(budget);
		expect(budgetFor({ userId: "alice", providerId: "her-own-connection" })).toBeNull();
		env.AI_MONTHLY_BUDGET_USD = undefined;
		expect(budgetFor({ userId: "alice", providerId: serverProviderId("alice") })).toBeNull();
	});
});

describe("the month", () => {
	it.each([
		["2026-12-01T00:00:00.000Z", "2026-12-01", "2027-01-01"],
		["2026-12-31T23:59:59.999Z", "2026-12-01", "2027-01-01"],
		["2027-01-01T00:00:00.000Z", "2027-01-01", "2027-02-01"],
		["2028-02-29T12:00:00.000Z", "2028-02-01", "2028-03-01"],
	])("of %s starts on %s and ends before %s, in UTC", (now, start, end) => {
		expect(budgetMonth(new Date(now))).toEqual({ start: new Date(start), end: new Date(end) });
	});

	it("holds every moment exactly once", () => {
		fc.assert(
			fc.property(fc.date({ min: new Date("2000-01-01"), max: new Date("2100-01-01"), noInvalidDate: true }), (now) => {
				const { start, end } = budgetMonth(now);
				expect(start.getTime()).toBeLessThanOrEqual(now.getTime());
				expect(end.getTime()).toBeGreaterThan(now.getTime());
				expect(budgetMonth(new Date(start.getTime() - 1)).end).toEqual(start);
			}),
		);
	});
});

describe("the cost of tokens", () => {
	it("is in millionths of a dollar, at each price", () => {
		// 1,000,000 input tokens for $0.25 and 500,000 output tokens at $2 a million.
		expect(tokenCost({ input: 1_000_000, output: 500_000 }, budget)).toBe(1_250_000);
	});

	it("rounds up, so it never counts too little", () => {
		expect(tokenCost({ input: 1, output: 0 }, budget)).toBe(1);
		expect(tokenCost({ input: 5, output: 0 }, budget)).toBe(2);
		expect(tokenCost({ input: 0, output: 0 }, budget)).toBe(0);
	});
});

describe("the percentage", () => {
	it.each([
		[0, 0],
		[49_999, 0],
		[2_149_999, 42],
		[4_999_999, 99],
		[5_000_000, 100],
		[7_500_000, 100],
	])("of %i spent is %i", (spent, percent) => expect(usedPercent(spent, budget)).toBe(percent));

	it("reads 100 only when nothing is left, whatever the budget", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 1e12 }), fc.nat({ max: 1e12 }), (micros, spent) => {
				const percent = usedPercent(spent, { ...budget, micros });
				expect(percent === 100).toBe(spent >= micros);
				expect(Number.isInteger(percent) && percent >= 0 && percent <= 100).toBe(true);
			}),
		);
	});
});

describe("the budget error", () => {
	const refused = new ORPCError("AI_BUDGET_REACHED", { status: 429, data: { resetAt: "2027-01-01T00:00:00.000Z" } });

	it("is found as itself and inside what a provider's SDK wraps around it", () => {
		expect(budgetErrorIn(refused)).toBe(refused);
		expect(budgetErrorIn(new Error("Gateway request failed", { cause: new Error("x", { cause: refused }) }))).toBe(
			refused,
		);
	});

	it("is found when it refused a second try, which the AI SDK puts in its own error", () => {
		const retried = new RetryError({
			message: "Failed after 2 attempts",
			reason: "errorNotRetryable",
			errors: [new Error("Status 503"), refused],
		});
		expect(budgetErrorIn(retried)).toBe(refused);
		expect(budgetErrorIn(new Error("x", { cause: retried }))).toBe(refused);
	});

	it("isn't seen in anything else, another 429 included", () => {
		for (const other of [new ORPCError("RATE_LIMIT_EXCEEDED", { status: 429 }), new Error("x"), "x", null, undefined])
			expect(budgetErrorIn(other)).toBeNull();
	});
});
