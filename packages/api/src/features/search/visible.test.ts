import type { LeftOutReason, RoleAssessment, RoleTerms } from "@reactive-resume/schema/role-search";
import type z from "zod";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import {
	employmentSchema,
	LEFT_OUT_DAYS,
	leftOutReasonSchema,
	senioritySchema,
} from "@reactive-resume/schema/role-search";
import { LEFT_OUT_MAX } from "./limits";
import { textHash } from "./roles";
import { leftOutByCompany, notStated, roleVerdict, searchAssessment } from "./visible";

const silent: RoleTerms = {
	pay: null,
	employment: null,
	officeDays: null,
	onCall: null,
	travelPercent: null,
	clearance: null,
	seniority: null,
};
const says = <T>(value: T, quote = "As posted") => ({ value, quote });
const euros = (max: number) => [{ min: null, max, currency: "EUR", period: "year" as const }];
const settings = (values: z.input<typeof careerProfileDataSchema> = {}) => careerProfileDataSchema.parse(values);
const AT = "2026-12-20T10:00:00.000Z";
const TEXT = "The posting's text";

const row = (assessment: Partial<RoleAssessment> | null, values: object = {}) => ({
	id: "role",
	role: "Platform engineer",
	company: "Harbor Labs",
	url: "https://harborlabs.example/careers/1",
	description: TEXT,
	pay: [] as ReturnType<typeof euros>,
	assessment: assessment && {
		status: "scored" as const,
		terms: silent,
		openChecked: true,
		termsModel: "made-up",
		textHash: textHash(TEXT),
		tries: 0,
		at: AT,
		...assessment,
	},
	...values,
});
const shown = { verdict: "shown" };

describe("roleVerdict", () => {
	// What the posting states, the setting it breaks, and the values the reason carries.
	const breaks: [string, Partial<RoleTerms>, z.input<typeof careerProfileDataSchema>, object][] = [
		[
			"pay",
			{
				pay: says([
					...euros(80_000),
					...euros(90_000),
					...euros(200_000).map((range) => ({ ...range, currency: "USD" })),
				]),
			},
			{ minBase: { amount: 100_000, currency: "EUR", period: "year" } },
			{ value: euros(90_000)[0], limit: { amount: 100_000, period: "year" } },
		],
		["officeDays", { officeDays: says(4) }, { maxOfficeDays: 2 }, { value: 4, limit: 2 }],
		["onCall", { onCall: says("round-the-clock") }, { dealbreakers: { noRoundTheClockOnCall: true } }, {}],
		[
			"travelPercent",
			{ travelPercent: says(40) },
			{ dealbreakers: { maxTravelPercent: 10 } },
			{ value: 40, limit: 10 },
		],
		[
			"employment",
			{ employment: says("contract") },
			{ dealbreakers: { employment: ["full-time"] } },
			{ value: "contract" },
		],
		[
			"seniority",
			{ seniority: says("junior") },
			{ dealbreakers: { seniority: ["senior", "staff"] } },
			{ value: "junior", limit: ["senior", "staff"] },
		],
		["clearance", { clearance: says("required") }, { dealbreakers: { skipClearanceRequired: true } }, {}],
	];

	it.each(breaks)("leaves out a role that breaks %s with what it states, until the setting changes", (...args) => {
		const [dealbreaker, terms, profile, values] = args;
		const role = row({ status: "terms", terms: { ...silent, ...terms } });
		expect(roleVerdict(role, settings(profile))).toEqual({
			verdict: "left-out",
			reasons: [{ kind: "dealbreaker", dealbreaker, stated: "As posted", ...values }],
		});
		expect(roleVerdict(role, settings())).toEqual(shown);
	});

	it("leaves out a role on a hiring system to skip, by its name", () => {
		const role = row({ status: "terms" }, { url: "https://careers-made-up.icims.com/jobs/1" });
		expect(roleVerdict(role, settings({ dealbreakers: { skipHiringSystems: ["icims"] } }))).toEqual({
			verdict: "left-out",
			reasons: [{ kind: "dealbreaker", dealbreaker: "hiringSystem", stated: "iCIMS" }],
		});
	});

	it("leaves out a score below the lowest one kept, and shows it once that is lowered", () => {
		const role = row({ score: 79 });
		expect(roleVerdict(role, settings())).toEqual({
			verdict: "left-out",
			reasons: [{ kind: "score", score: 79, minRoleScore: 80 }],
		});
		expect(roleVerdict(role, settings({ minRoleScore: 79 }))).toEqual(shown);
		expect(roleVerdict(row({ score: 80 }), settings())).toEqual(shown);
		expect(roleVerdict(row({ score: 0 }), settings({ minRoleScore: 1 }))).toMatchObject({ verdict: "left-out" });
	});

	it("names every reason of a scored role that breaks a dealbreaker set since", () => {
		const role = row({ score: 40, terms: { ...silent, officeDays: says(5, "five days on site") } });
		expect(roleVerdict(role, settings({ maxOfficeDays: 1 }))).toEqual({
			verdict: "left-out",
			reasons: [
				{ kind: "dealbreaker", dealbreaker: "officeDays", stated: "five days on site", value: 5, limit: 1 },
				{ kind: "score", score: 40, minRoleScore: 80 },
			],
		});
	});

	const strict = settings({ maxOfficeDays: 0, minRoleScore: 100 });
	const office = { ...silent, officeDays: says(5) };
	it.each([
		["nobody has read", row(null)],
		["the AI gave no usable answer for", row({ status: "failed", terms: null })],
		["whose score failed", row({ status: "failed", terms: office })],
		["whose terms pass, without a score", row({ status: "terms" })],
		["whose text changed since", row({ score: 10, terms: office }, { description: "Another text" })],
	])("shows a role %s", (_name, role) => expect(roleVerdict(role, strict)).toEqual(shown));

	it("keeps a role the search found itself pending until it is scored, unless its terms leave it out", () => {
		const found = { foundBySearch: true };
		const pending = { verdict: "pending" };
		expect(roleVerdict(row({ ...found, status: "waiting", terms: null }), strict)).toEqual(pending);
		expect(roleVerdict(row({ ...found, status: "failed", terms: null }), strict)).toEqual(pending);
		expect(roleVerdict(row({ ...found, status: "failed", terms: office }), strict)).toEqual(pending);
		expect(roleVerdict(row({ ...found, status: "terms" }), strict)).toEqual(pending);
		expect(roleVerdict(row({ ...found, status: "terms", terms: office }), strict)).toMatchObject({
			verdict: "left-out",
		});
		expect(roleVerdict(row({ ...found, score: 100 }), strict)).toEqual(shown);
		expect(roleVerdict(row({ ...found, score: 10 }), strict)).toMatchObject({ verdict: "left-out" });
	});

	it("goes by the pay the job board posts now", () => {
		const profile = settings({ minBase: { amount: 100_000, currency: "EUR", period: "year" } });
		const role = row({ score: 90, terms: { ...silent, pay: says(euros(120_000)) } }, { pay: euros(80_000) });
		expect(roleVerdict(role, profile)).toMatchObject({
			reasons: [{ dealbreaker: "pay", stated: "EUR 80,000 a year" }],
		});
		expect(roleVerdict({ ...role, pay: euros(130_000) }, profile)).toEqual(shown);
	});

	it("doesn't hold pay against a role once its job board stops posting it", () => {
		const profile = settings({ minBase: { amount: 100_000, currency: "EUR", period: "year" } });
		const role = row({ score: 90 }, { pay: euros(80_000) });
		expect(roleVerdict(role, profile)).toMatchObject({ verdict: "left-out" });
		expect(roleVerdict({ ...role, pay: [] }, profile)).toEqual(shown);
		expect(notStated({ ...role, pay: [] }, profile)).toContain("pay");
	});

	it("never leaves out a role over something its posting doesn't state", () => {
		const maybe = <T>(value: fc.Arbitrary<T>) => fc.option(value.map((item) => says(item)));
		const terms: fc.Arbitrary<RoleTerms> = fc.record({
			pay: maybe(fc.integer({ min: 1, max: 200_000 }).map(euros)),
			employment: maybe(fc.constantFrom(...employmentSchema.options)),
			officeDays: maybe(fc.integer({ min: 0, max: 5 })),
			onCall: maybe(fc.constantFrom("none" as const, "shared" as const, "round-the-clock" as const)),
			travelPercent: maybe(fc.integer({ min: 0, max: 100 })),
			clearance: maybe(fc.constantFrom("not-needed" as const, "preferred" as const, "required" as const)),
			seniority: maybe(fc.constantFrom(...senioritySchema.options)),
		});
		const profile = fc.record({
			minBase: fc.record({
				amount: fc.option(fc.integer({ min: 0, max: 200_000 })),
				currency: fc.constantFrom("EUR", "USD"),
				period: fc.constant("year" as const),
			}),
			maxOfficeDays: fc.option(fc.integer({ min: 0, max: 5 })),
			dealbreakers: fc.record({
				employment: fc.uniqueArray(fc.constantFrom(...employmentSchema.options)),
				seniority: fc.uniqueArray(fc.constantFrom(...senioritySchema.options)),
				noRoundTheClockOnCall: fc.boolean(),
				maxTravelPercent: fc.option(fc.integer({ min: 0, max: 100 })),
				skipHiringSystems: fc.constantFrom<string[]>([], ["iCIMS"]),
				skipClearanceRequired: fc.boolean(),
			}),
		});
		fc.assert(
			fc.property(terms, profile, (terms, profile) => {
				const role = row({ status: "terms", terms });
				const verdict = roleVerdict(role, settings(profile));
				const missing = notStated(role, settings(profile)) ?? [];
				const reasons = verdict.verdict === "left-out" ? verdict.reasons : [];
				// What the API returns keeps each reason whole.
				expect(leftOutReasonSchema.array().parse(reasons)).toEqual(reasons);
				for (const reason of reasons) {
					if (reason.kind !== "dealbreaker" || reason.dealbreaker === "hiringSystem")
						throw new Error("Unexpected reason");
					// It comes from words in the posting, and is never one of the things listed as not stated.
					expect(terms[reason.dealbreaker]).not.toBeNull();
					expect(missing).not.toContain(reason.dealbreaker);
				}
				if (Object.values(terms).every((term) => term === null)) expect(verdict).toEqual(shown);
			}),
		);
	});
});

describe("notStated", () => {
	it("lists what the posting leaves out, and is missing for a role whose terms aren't known", () => {
		const role = row({ terms: { ...silent, officeDays: says(0), pay: says(euros(1)) } });
		expect(notStated(role, settings())).toEqual(["onCall", "travelPercent"]);
		expect(notStated(role, settings({ dealbreakers: { seniority: ["senior"] } }))).toContain("seniority");
		// Pay in another currency can't be compared, but it is stated.
		const euroBase = settings({ minBase: { amount: 100_000, currency: "EUR", period: "year" } });
		const dollars = [{ min: null, max: 150_000, currency: "USD", period: "year" as const }];
		expect(notStated(row({ terms: { ...silent, pay: says(dollars) } }), euroBase)).not.toContain("pay");
		expect(notStated(row({}), euroBase)).toContain("pay");
		expect(notStated(row(null), settings())).toBeUndefined();
		expect(notStated(row({ status: "failed", terms: null }), settings())).toBeUndefined();
	});

	it("lists the employer's own page when it wasn't found, on Track's note too", () => {
		const terms = { ...silent, pay: says(euros(1)), officeDays: says(0), onCall: says("none"), travelPercent: says(0) };
		const role = row({ score: 84, note: "Close.", terms: terms as RoleTerms, employerPage: false });
		expect(notStated(role, settings())).toEqual(["employerPage"]);
		expect(searchAssessment(role, settings())?.searchNotes).toBe("Close.\nNot stated: the employer's own page");
	});
});

describe("searchAssessment", () => {
	it("keeps the score, when it was read, the note, the gaps and what isn't stated", () => {
		const role = row({
			score: 84,
			note: "Close to your work.",
			gaps: ["No Rust yet", "No people management"],
			terms: { ...silent, officeDays: says(0), pay: says(euros(1)) },
		});
		expect(searchAssessment(role, settings({ dealbreakers: { skipHiringSystems: ["iCIMS"] } }))).toEqual({
			searchFit: 84,
			searchAt: new Date(AT),
			searchNotes:
				"Close to your work.\nGaps: No Rust yet · No people management\nNot stated: on-call · travel · hiring system",
		});
	});

	it("leaves out a line with nothing in it", () => {
		const terms = { ...silent, pay: says(euros(1)), officeDays: says(0), onCall: says("none"), travelPercent: says(0) };
		const role = row({ score: 84, note: "Close.", gaps: [], terms: terms as RoleTerms });
		expect(searchAssessment(role, settings())?.searchNotes).toBe("Close.");
	});

	it("is null without a score for the text the posting has now", () => {
		expect(searchAssessment(row(null), settings())).toBeNull();
		expect(searchAssessment(row({ status: "terms" }), settings())).toBeNull();
		expect(searchAssessment(row({ status: "failed" }), settings())).toBeNull();
		expect(searchAssessment(row({ score: 90 }, { description: "Another text" }), settings())).toBeNull();
	});
});

describe("leftOutByCompany", () => {
	const now = Date.parse("2026-12-21T00:00:00Z");
	const day = 24 * 60 * 60_000;
	const reasons: LeftOutReason[] = [{ kind: "score", score: 40, minRoleScore: 80 }];
	const left = (id: string, company: string, daysAgo: number, assessment: Partial<RoleAssessment> = {}) => ({
		row: {
			...row({ score: 40, at: new Date(now - daysAgo * day).toISOString(), ...assessment }),
			id,
			company,
			url: `https://www.${id}.example/jobs/1`,
		},
		reasons,
	});

	it("names a role without a company by its link when that is no web address", () => {
		const { row, reasons } = left("imported", "", 1);
		expect(leftOutByCompany([{ row: { ...row, url: "not a link" }, reasons }], now)[0]?.company).toBe("not a link");
	});

	it("groups by company from A to Z, the last read first in each", () => {
		const list = leftOutByCompany(
			[
				left("older", "Zephyr", 9),
				left("unnamed", "", 3),
				left("newer", "zephyr ", 1),
				left("first", "acme", 5, { status: "terms", score: undefined }),
			],
			now,
		);
		expect(list.map(({ company, count, roles }) => [company, count, roles.map((role) => role.id)])).toEqual([
			["acme", 1, ["first"]],
			["unnamed.example", 1, ["unnamed"]],
			["zephyr ", 2, ["newer", "older"]],
		]);
		expect(list[0]?.roles[0]).toEqual({
			id: "first",
			role: "Platform engineer",
			url: "https://www.first.example/jobs/1",
			reasons,
			score: null,
			readAt: new Date(now - 5 * day).toISOString(),
		});
	});

	it("covers the roles read lately, and keeps the last read ones when there are too many", () => {
		const edge = leftOutByCompany([left("in", "A", LEFT_OUT_DAYS), left("out", "A", LEFT_OUT_DAYS + 1)], now);
		expect(edge.flatMap(({ roles }) => roles.map((role) => role.id))).toEqual(["in"]);

		const many = Array.from({ length: LEFT_OUT_MAX + 5 }, (_, n) =>
			left(`role-${n}`, `Company ${n % 7}`, 30 - n / 100),
		);
		const kept = leftOutByCompany(many, now);
		expect(kept.reduce((sum, { count }) => sum + count, 0)).toBe(LEFT_OUT_MAX);
		const ids = new Set(kept.flatMap(({ roles }) => roles.map((role) => role.id)));
		expect(many.slice(0, 5).some(({ row }) => ids.has(row.id))).toBe(false);
	});
});
