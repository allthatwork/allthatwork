import type { Dealbreaker, RoleTerms } from "@reactive-resume/schema/role-search";
import type z from "zod";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { employmentSchema, roleTermsSchema, senioritySchema } from "@reactive-resume/schema/role-search";
import { checkDealbreakers, hiringSystemOf } from "./dealbreakers";

const silent: RoleTerms = {
	pay: null,
	employment: null,
	officeDays: null,
	onCall: null,
	travelPercent: null,
	clearance: null,
	seniority: null,
};
const ALWAYS_LISTED = ["pay", "officeDays", "onCall", "travelPercent"];
const OWN_SITE = "https://harborlabs.example/careers/1";
type Settings = z.input<typeof careerProfileDataSchema>;
const check = (settings: Settings, terms: Partial<RoleTerms> = {}, url = OWN_SITE) =>
	checkDealbreakers({ terms: { ...silent, ...terms }, url, preferences: careerProfileDataSchema.parse(settings) });
const says = <T>(value: T, quote = "As posted") => ({ value, quote });
const euros = (min: number | null, max: number | null, currency = "EUR") =>
	says([{ min, max, currency, period: "year" as const }]);

/** Each dealbreaker switched on, with a posting that passes it and one that breaks it. */
const cases: { dealbreaker: Dealbreaker; settings: Settings; pass: Partial<RoleTerms>; fail: Partial<RoleTerms> }[] = [
	{
		dealbreaker: "pay",
		settings: { minBase: { amount: 90_000, currency: "EUR", period: "year" } },
		pass: { pay: euros(70_000, 90_000) },
		fail: { pay: euros(70_000, 89_999) },
	},
	{
		dealbreaker: "officeDays",
		settings: { maxOfficeDays: 2 },
		pass: { officeDays: says(2) },
		fail: { officeDays: says(3) },
	},
	{
		dealbreaker: "onCall",
		settings: { dealbreakers: { noRoundTheClockOnCall: true } },
		pass: { onCall: says("shared") },
		fail: { onCall: says("round-the-clock") },
	},
	{
		dealbreaker: "travelPercent",
		settings: { dealbreakers: { maxTravelPercent: 10 } },
		pass: { travelPercent: says(10) },
		fail: { travelPercent: says(11) },
	},
	{
		dealbreaker: "employment",
		settings: { dealbreakers: { employment: ["full-time"] } },
		pass: { employment: says("full-time") },
		fail: { employment: says("contract") },
	},
	{
		dealbreaker: "seniority",
		settings: { dealbreakers: { seniority: ["senior", "staff"] } },
		pass: { seniority: says("staff") },
		fail: { seniority: says("junior") },
	},
	{
		dealbreaker: "clearance",
		settings: { dealbreakers: { skipClearanceRequired: true } },
		pass: { clearance: says("preferred") },
		fail: { clearance: says("required") },
	},
];

describe("checkDealbreakers", () => {
	it.each(cases)("$dealbreaker: passes, fails, or lists it as not stated", ({ dealbreaker, settings, pass, fail }) => {
		const passed = check(settings, pass);
		expect(passed.failed).toEqual([]);
		expect(passed.unknowns).not.toContain(dealbreaker);

		const broken = check(settings, fail);
		expect(broken.failed).toEqual([expect.objectContaining({ dealbreaker, stated: "As posted" })]);
		expect(broken.unknowns).not.toContain(dealbreaker);

		const unstated = check(settings);
		expect(unstated.failed).toEqual([]);
		expect(unstated.unknowns).toContain(dealbreaker);

		// With the dealbreaker off, the posting that broke it passes.
		expect(check({}, fail).failed).toEqual([]);
	});

	it("rules a contract role out only when contract isn't accepted, and lists a silent posting", () => {
		const contract = { employment: says("contract" as const, "6-month contract") };
		const fullTimeOnly = { dealbreakers: { employment: ["full-time" as const] } };
		expect(check(fullTimeOnly, contract).failed).toEqual([
			{ kind: "dealbreaker", dealbreaker: "employment", stated: "6-month contract", value: "contract" },
		]);
		expect(check({}, contract).failed).toEqual([]);
		expect(check(fullTimeOnly)).toMatchObject({
			failed: [],
			unknowns: expect.arrayContaining(["employment"]),
		});
	});

	it("skips a hiring system by name, ignoring case and outer spaces", () => {
		const skip = (...skipHiringSystems: string[]) => {
			const preferences = careerProfileDataSchema.parse({});
			preferences.dealbreakers.skipHiringSystems = skipHiringSystems;
			return (url: string) => checkDealbreakers({ terms: silent, url, preferences });
		};
		const icims = "https://careers-acme.icims.com/jobs/1/job";
		expect(skip("Taleo", " ICIMS ")(icims).failed).toEqual([
			{ kind: "dealbreaker", dealbreaker: "hiringSystem", stated: "iCIMS" },
		]);
		expect(skip("Taleo")(icims)).toEqual({ failed: [], unknowns: ALWAYS_LISTED });
		expect(skip("iCIMS")(OWN_SITE)).toEqual({ failed: [], unknowns: [...ALWAYS_LISTED, "hiringSystem"] });
		expect(skip()(icims)).toEqual({ failed: [], unknowns: ALWAYS_LISTED });
	});

	it("treats pay in another currency, or with no amount, as not stated", () => {
		const settings: Settings = { minBase: { amount: 90_000, currency: "EUR", period: "year" } };
		for (const pay of [euros(1, 2, "USD"), euros(null, null), says([])]) {
			const result = check(settings, { pay });
			expect(result.failed).toEqual([]);
			expect(result.unknowns).toContain("pay");
		}
	});

	it("reports every dealbreaker a posting breaks", () => {
		const settings = Object.assign({}, ...cases.map((entry) => entry.settings), {
			dealbreakers: Object.assign({}, ...cases.map((entry) => entry.settings.dealbreakers)),
		}) as Settings;
		const terms = Object.assign({}, ...cases.map((entry) => entry.fail)) as RoleTerms;
		const { failed, unknowns } = check(settings, terms);
		expect(failed.map((entry) => entry.dealbreaker)).toEqual(cases.map((entry) => entry.dealbreaker));
		expect(unknowns).toEqual([]);
	});
});

const term = <T>(value: fc.Arbitrary<T>) =>
	fc.option(fc.record({ value, quote: fc.constantFrom("Posted", "In its words") }), { nil: null });
const amount = fc.option(fc.integer({ min: 0, max: 300_000 }), { nil: null });
const currency = fc.constantFrom("EUR", "USD");
const period = fc.constantFrom("hour" as const, "month" as const, "year" as const);
const anyTerms: fc.Arbitrary<RoleTerms> = fc.record({
	pay: term(fc.array(fc.record({ min: amount, max: amount, currency, period }), { maxLength: 3 })),
	employment: term(fc.constantFrom(...employmentSchema.options)),
	officeDays: term(fc.integer({ min: 0, max: 5 })),
	onCall: term(fc.constantFrom("none" as const, "shared" as const, "round-the-clock" as const)),
	travelPercent: term(fc.integer({ min: 0, max: 100 })),
	clearance: term(fc.constantFrom("not-needed" as const, "preferred" as const, "required" as const)),
	seniority: term(fc.constantFrom(...senioritySchema.options)),
});
const anyUrl = fc.constantFrom(
	OWN_SITE,
	"https://jobs.lever.co/acme/1",
	"https://acme.icims.com/jobs/1",
	`${OWN_SITE}?gh_jid=1`,
	"not a link",
);
const anySettings = fc.record({
	minBase: fc.record({ amount, currency, period }),
	maxOfficeDays: fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }),
	dealbreakers: fc.record({
		employment: fc.uniqueArray(fc.constantFrom(...employmentSchema.options)),
		seniority: fc.uniqueArray(fc.constantFrom(...senioritySchema.options)),
		noRoundTheClockOnCall: fc.boolean(),
		maxTravelPercent: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
		skipHiringSystems: fc.uniqueArray(fc.constantFrom("iCIMS", "lever", "Jobvite")),
		skipClearanceRequired: fc.boolean(),
	}),
});

describe("the rules over any posting and settings", () => {
	it("never fails a posting on a term it doesn't state, and lists it when that dealbreaker is set", () => {
		fc.assert(
			fc.property(anyTerms, anyUrl, anySettings, (terms, url, settings) => {
				const { failed, unknowns } = check(settings, roleTermsSchema.parse(terms), url);
				const failures = failed.map((entry) => entry.dealbreaker);
				const { dealbreakers } = settings;
				const set: Record<Dealbreaker, boolean> = {
					pay: true,
					officeDays: true,
					onCall: true,
					travelPercent: true,
					employment: dealbreakers.employment.length > 0,
					seniority: dealbreakers.seniority.length > 0,
					clearance: dealbreakers.skipClearanceRequired,
					hiringSystem: dealbreakers.skipHiringSystems.length > 0,
				};
				const states = { ...terms, hiringSystem: hiringSystemOf(url) };
				for (const name of Object.keys(set) as Dealbreaker[]) {
					if (states[name] === null) {
						expect(failures).not.toContain(name);
						expect(unknowns.includes(name), name).toBe(set[name]);
					}
					// Nothing is both broken and not stated.
					expect(failures.includes(name) && unknowns.includes(name), name).toBe(false);
				}
			}),
		);
	});

	it("never fails a posting on a dealbreaker left at its default", () => {
		const defaults = careerProfileDataSchema.parse({});
		fc.assert(
			fc.property(anyTerms, anyUrl, anySettings, (terms, url, settings) => {
				expect(check({}, terms, url).failed).toEqual([]);
				// The same with only that one left at its default and the others set.
				const reset: [Dealbreaker, Settings][] = [
					["pay", { ...settings, minBase: defaults.minBase }],
					["officeDays", { ...settings, maxOfficeDays: defaults.maxOfficeDays }],
					...(
						[
							["onCall", "noRoundTheClockOnCall"],
							["travelPercent", "maxTravelPercent"],
							["employment", "employment"],
							["seniority", "seniority"],
							["clearance", "skipClearanceRequired"],
							["hiringSystem", "skipHiringSystems"],
						] as const
					).map(([name, field]): [Dealbreaker, Settings] => [
						name,
						{ ...settings, dealbreakers: { ...settings.dealbreakers, [field]: defaults.dealbreakers[field] } },
					]),
				];
				for (const [name, withDefault] of reset)
					expect(check(withDefault, terms, url).failed.map((entry) => entry.dealbreaker)).not.toContain(name);
			}),
		);
	});
});

describe("hiringSystemOf", () => {
	it.each([
		["Greenhouse", "https://job-boards.greenhouse.io/acme/jobs/1"],
		["Greenhouse", "https://boards.eu.greenhouse.io/acme/jobs/1"],
		["Ashby", "https://jobs.ashbyhq.com/acme/1"],
		["Lever", "https://jobs.eu.lever.co/acme/1"],
		["Workday", "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Berlin/Engineer_R1"],
		["Workday", "https://wd3.myworkdaysite.com/recruiting/acme/Careers/job/1"],
		["iCIMS", "https://careers-acme.icims.com/jobs/1/engineer/job"],
		["SmartRecruiters", "https://jobs.smartrecruiters.com/Acme/1-engineer"],
		["Workable", "https://apply.workable.com/acme/j/1/"],
		["Teamtailor", "https://acme.teamtailor.com/jobs/1"],
		["Recruitee", "https://acme.recruitee.com/o/engineer"],
		["Personio", "https://acme.jobs.personio.de/job/1"],
		["Personio", "https://acme.jobs.personio.com/job/1"],
		["Taleo", "https://acme.taleo.net/careersection/2/jobdetail.ftl?job=1"],
		["SuccessFactors", "https://career5.successfactors.eu/career?company=acme"],
		["SuccessFactors", "https://career4.successfactors.com/career?company=acme"],
		["SuccessFactors", "https://career10.sapsf.com/career?company=acme"],
		["SuccessFactors", "https://career2.sapsf.eu/career?company=acme"],
		["BambooHR", "https://acme.bamboohr.com/careers/1"],
	])("reads %s from %s", (name, url) => {
		expect(hiringSystemOf(url)).toBe(name);
		expect(hiringSystemOf(url.toUpperCase())).toBe(name);
	});

	it("reads Greenhouse from a posting on the company's own site by its job id", () => {
		expect(hiringSystemOf("https://harborlabs.example/jobs?gh_jid=8771512002")).toBe("Greenhouse");
		expect(hiringSystemOf("https://harborlabs.example/jobs?gh_jid=")).toBeNull();
	});

	it("says nothing for a company's own site, a lookalike address or text that isn't a link", () => {
		for (const url of [
			OWN_SITE,
			"https://noticims.com/jobs/1",
			"https://icims.com.example/jobs/1",
			"https://harborlabs.example/?from=jobs.lever.co",
			"jobs.lever.co/acme",
			"",
		])
			expect(hiringSystemOf(url), url).toBeNull();
	});
});
