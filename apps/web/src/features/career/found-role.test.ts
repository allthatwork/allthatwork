import type { LeftOutReason, NotStated, RoleAssessment } from "@reactive-resume/schema/role-search";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import * as fc from "fast-check";
import { leftOutReasonSchema, notStatedSchema } from "@reactive-resume/schema/role-search";
import { byScore, notStatedText, readingOf, reasonText, scoreOf } from "./found-role";

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});

const assessment = (extra: Partial<RoleAssessment>): RoleAssessment => ({
	status: "scored",
	terms: null,
	openChecked: true,
	termsModel: "fast",
	score: 80,
	textHash: "hash",
	tries: 0,
	at: "2026-12-11T08:00:00.000Z",
	...extra,
});

describe("readingOf and scoreOf", () => {
	it("reads a score only while the reading matches the posting's text and the role is scored", () => {
		expect(scoreOf({ assessment: assessment({}), notStated: [] })).toBe(80);
		expect(scoreOf({ assessment: assessment({ score: 0 }), notStated: [] })).toBe(0);
		// The posting changed since: the API leaves `notStated` out.
		expect(scoreOf({ assessment: assessment({}) })).toBeNull();
		expect(readingOf({ assessment: assessment({}) })).toBeNull();
		// A failed role can still hold an older score.
		expect(scoreOf({ assessment: assessment({ status: "failed" }), notStated: [] })).toBeNull();
		expect(scoreOf({ assessment: assessment({ status: "terms", score: undefined }), notStated: [] })).toBeNull();
		expect(scoreOf({ assessment: null })).toBeNull();
	});

	it("puts the highest score first and leaves roles without one in their order, after the scored ones", () => {
		const role = fc.option(fc.integer({ min: 0, max: 100 }), { nil: null });
		fc.assert(
			fc.property(fc.array(role, { maxLength: 12 }), (scores) => {
				const rows = scores.map((score, index) => ({
					index,
					score,
					...(score === null ? {} : { assessment: assessment({ score }), notStated: [] }),
				}));
				const sorted = rows.toSorted(byScore);
				const scored = scores.filter((score) => score !== null).sort((a, b) => b - a);
				expect(sorted.slice(0, scored.length).map(({ score }) => score)).toEqual(scored);
				const rest = sorted.slice(scored.length);
				expect(rest.map(({ index }) => index)).toEqual(
					rows.filter(({ score }) => score === null).map(({ index }) => index),
				);
			}),
		);
	});
});

describe("notStatedText", () => {
	it("names every term, and leaves out the employer's own page, which has its own line", () => {
		expect(notStatedText(["onCall", "travelPercent"])).toBe("on-call, travel");
		expect(notStatedText(["employerPage"])).toBe("");
		expect(notStatedText([])).toBe("");
		const names = notStatedSchema.options
			.filter((term): term is Exclude<NotStated, "employerPage"> => term !== "employerPage")
			.map((term) => notStatedText([term]));
		expect(names).toEqual([
			"salary",
			"kind of employment",
			"office days",
			"on-call",
			"travel",
			"security clearance",
			"seniority",
			"hiring system",
		]);
	});
});

const broke = (fields: Record<string, unknown>) => ({ kind: "dealbreaker", stated: "The posting's words", ...fields });
const pays = (value: Record<string, unknown>, amount = 160_000, period = "year") =>
	broke({
		dealbreaker: "pay",
		value: { min: null, max: null, currency: "USD", period: "year", ...value },
		limit: { amount, period },
	});

describe("reasonText", () => {
	it.each([
		[pays({ min: 120_000, max: 140_000 }), "Pays up to USD 140,000 a year, your minimum is 160,000"],
		[pays({ min: 140_000 }), "Pays USD 140,000 a year, your minimum is 160,000"],
		[pays({ min: 140_000, max: 140_000 }), "Pays USD 140,000 a year, your minimum is 160,000"],
		[pays({ max: 62.5, period: "hour" }), "Pays up to USD 62.5 an hour, your minimum is 160,000 a year"],
		[pays({ max: 9000, period: "month" }, 10_000, "month"), "Pays up to USD 9,000 a month, your minimum is 10,000"],
		[broke({ dealbreaker: "officeDays", value: 4, limit: 2 }), "4 office days a week, your limit is 2"],
		[broke({ dealbreaker: "officeDays", value: 1, limit: 0 }), "1 office day a week, your limit is 0"],
		[broke({ dealbreaker: "onCall" }), "Round-the-clock on-call"],
		[broke({ dealbreaker: "travelPercent", value: 30, limit: 10 }), "30% travel, your limit is 10%"],
		[broke({ dealbreaker: "employment", value: "contract" }), "Contract role"],
		[broke({ dealbreaker: "employment", value: "internship" }), "Internship"],
		[
			broke({ dealbreaker: "seniority", value: "junior", limit: ["senior", "staff"] }),
			"Junior level, you look for Senior and Staff",
		],
		[broke({ dealbreaker: "clearance" }), "Requires a security clearance"],
		[broke({ dealbreaker: "hiringSystem", stated: "iCIMS" }), "Posted on iCIMS"],
		[{ kind: "score", score: 71, minRoleScore: 80 }, "Scored 71, you show 80 and up"],
	])("%j", (reason, text) => {
		expect(reasonText(leftOutReasonSchema.parse(reason))).toBe(text);
	});

	it("has words for every reason the API can send", () => {
		// One of each reason with every value it can name.
		const [dealbreaker, score] = leftOutReasonSchema.options;
		const kinds = dealbreaker.options.map((option) => option.shape.dealbreaker.value);
		const levels = ["intern", "junior", "mid", "senior", "staff", "principal", "manager", "executive"];
		const employment = ["full-time", "part-time", "contract", "temporary", "internship"];
		const reasons: Record<string, unknown[]> = {
			pay: [pays({ max: 1 })],
			officeDays: [broke({ dealbreaker: "officeDays", value: 5, limit: 1 })],
			onCall: [broke({ dealbreaker: "onCall" })],
			travelPercent: [broke({ dealbreaker: "travelPercent", value: 12.5, limit: 0 })],
			employment: employment.map((value) => broke({ dealbreaker: "employment", value })),
			seniority: levels.map((value) => broke({ dealbreaker: "seniority", value, limit: levels })),
			clearance: [broke({ dealbreaker: "clearance" })],
			hiringSystem: [broke({ dealbreaker: "hiringSystem" })],
		};
		expect(Object.keys(reasons).sort()).toEqual([...kinds].sort());
		const parsed: LeftOutReason[] = [
			...Object.values(reasons)
				.flat()
				.map((reason) => leftOutReasonSchema.parse(reason)),
			score.parse({ kind: "score", score: 0, minRoleScore: 1 }),
		];
		const texts = parsed.map(reasonText);
		for (const text of texts) expect(text).toMatch(/\w/);
		expect(texts.join("\n")).not.toMatch(/undefined|NaN|null/);
		expect(new Set(texts).size).toBe(texts.length);
	});
});
