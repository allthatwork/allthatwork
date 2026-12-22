import { describe, expect, it } from "vite-plus/test";
import { careerProfileDataSchema, careerProfileUpdateSchema, preferencesForAi } from "./career";
import { dealbreakersSchema, roleTermsSchema } from "./role-search";

const off = {
	employment: [],
	seniority: [],
	noRoundTheClockOnCall: false,
	maxTravelPercent: null,
	skipHiringSystems: [],
	skipClearanceRequired: false,
};

describe("dealbreakersSchema", () => {
	it("starts with everything off", () => {
		expect(dealbreakersSchema.parse({})).toEqual(off);
		expect(careerProfileDataSchema.parse({})).toMatchObject({ dealbreakers: off, minRoleScore: 80 });
	});

	it("takes every kind of employment and level, and no other", () => {
		const employment = ["full-time", "part-time", "contract", "temporary", "internship"];
		const seniority = ["intern", "junior", "mid", "senior", "staff", "principal", "manager", "executive"];
		expect(dealbreakersSchema.parse({ employment, seniority })).toEqual({ ...off, employment, seniority });
		expect(dealbreakersSchema.safeParse({ employment: ["1099"] }).success).toBe(false);
		expect(dealbreakersSchema.safeParse({ seniority: ["lead"] }).success).toBe(false);
	});

	it("bounds travel to whole percents from 0 to 100, with null for any", () => {
		for (const maxTravelPercent of [0, 100, null])
			expect(dealbreakersSchema.parse({ maxTravelPercent }).maxTravelPercent).toBe(maxTravelPercent);
		for (const maxTravelPercent of [-1, 101, 12.5])
			expect(dealbreakersSchema.safeParse({ maxTravelPercent }).success).toBe(false);
	});

	it("keeps up to 50 hiring systems of up to 100 characters, trimmed", () => {
		const names = (count: number, length = 5) => Array.from({ length: count }, () => "x".repeat(length));
		expect(dealbreakersSchema.parse({ skipHiringSystems: [" iCIMS "] }).skipHiringSystems).toEqual(["iCIMS"]);
		expect(dealbreakersSchema.safeParse({ skipHiringSystems: names(50, 100) }).success).toBe(true);
		expect(dealbreakersSchema.safeParse({ skipHiringSystems: names(51) }).success).toBe(false);
		expect(dealbreakersSchema.safeParse({ skipHiringSystems: names(1, 101) }).success).toBe(false);
		expect(dealbreakersSchema.safeParse({ skipHiringSystems: ["  "] }).success).toBe(false);
	});
});

describe("the career profile", () => {
	it("bounds the lowest score to whole numbers from 0 to 100", () => {
		for (const minRoleScore of [0, 100])
			expect(careerProfileUpdateSchema.parse({ minRoleScore })).toEqual({ minRoleScore });
		for (const minRoleScore of [-1, 101, 79.5, null])
			expect(careerProfileUpdateSchema.safeParse({ minRoleScore }).success).toBe(false);
	});

	it("leaves both settings out of an update that doesn't send them", () => {
		expect(careerProfileUpdateSchema.parse({ priorities: "Mentoring" })).toEqual({ priorities: "Mentoring" });
	});

	it("leaves both settings out of what the AI reads", () => {
		const read = preferencesForAi(careerProfileDataSchema.parse({ priorities: "Mentoring" }));
		expect(read).toMatchObject({ priorities: "Mentoring" });
		expect(read).not.toHaveProperty("dealbreakers");
		expect(read).not.toHaveProperty("minRoleScore");
	});
});

describe("roleTermsSchema", () => {
	const silent = {
		pay: null,
		employment: null,
		officeDays: null,
		onCall: null,
		travelPercent: null,
		clearance: null,
		seniority: null,
	};
	const accepts = (term: Record<string, unknown>) => roleTermsSchema.safeParse({ ...silent, ...term }).success;

	it("takes null for each term a posting doesn't state, but not a missing one", () => {
		expect(roleTermsSchema.parse(silent)).toEqual(silent);
		for (const term of Object.keys(silent)) expect(accepts({ [term]: undefined }), term).toBe(false);
	});

	it("keeps each stated term with the words it was read from", () => {
		const quote = "As the posting says it";
		const terms = {
			pay: { value: [{ min: 90_000, max: 120_000, currency: "EUR", period: "year" }], quote },
			employment: { value: "contract", quote },
			officeDays: { value: 5, quote },
			onCall: { value: "shared", quote },
			travelPercent: { value: 100, quote },
			clearance: { value: "not-needed", quote },
			seniority: { value: "staff", quote },
		};
		expect(roleTermsSchema.parse(terms)).toEqual(terms);
		for (const [term, { value }] of Object.entries(terms)) {
			expect(accepts({ [term]: { value } }), term).toBe(false);
			expect(accepts({ [term]: { value, quote: " " } }), term).toBe(false);
		}
	});

	it("refuses values out of range", () => {
		expect(accepts({ officeDays: { value: 6, quote: "x" } })).toBe(false);
		expect(accepts({ travelPercent: { value: 101, quote: "x" } })).toBe(false);
		expect(accepts({ onCall: { value: "24x7", quote: "x" } })).toBe(false);
		expect(accepts({ clearance: { value: "secret", quote: "x" } })).toBe(false);
	});
});
