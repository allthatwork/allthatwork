import { describe, expect, it } from "vite-plus/test";
import { resumeRulesSchema } from "./resume-rules";

describe("resume rules", () => {
	it("defaults to no rules and a last page at least 85% full", () => {
		expect(resumeRulesSchema.parse({})).toEqual({
			notes: [],
			rejectedClaims: [],
			headlines: [],
			earliestRole: null,
			wordCaps: [],
			lastPageFill: 0.85,
			approvedWordings: [],
			baseResumeId: null,
		});
	});

	it("reads a rejected claim as a plain phrase unless it says regex", () => {
		const rules = resumeRulesSchema.parse({ rejectedClaims: [{ match: "led a team of 40" }] });
		expect(rules.rejectedClaims).toEqual([{ match: "led a team of 40", regex: false, why: "", instead: "" }]);
	});

	it("refuses a regex that doesn't compile with the iu flags, but takes the same text as a phrase", () => {
		const broken = { match: "managed (\\d+ people", regex: true };
		const result = resumeRulesSchema.safeParse({ rejectedClaims: [broken] });
		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.path).toEqual(["rejectedClaims", 0, "match"]);
		// Valid without u, invalid with it: the build matches with iu.
		expect(resumeRulesSchema.safeParse({ rejectedClaims: [{ match: "\\-", regex: true }] }).success).toBe(false);
		expect(resumeRulesSchema.safeParse({ rejectedClaims: [{ ...broken, regex: false }] }).success).toBe(true);
		expect(
			resumeRulesSchema.safeParse({ rejectedClaims: [{ match: "\\bsaved \\$\\d+M\\b", regex: true }] }).success,
		).toBe(true);
	});

	it("refuses a headline with neither a lane nor a title to match", () => {
		expect(resumeRulesSchema.safeParse({ headlines: [{ headline: "Platform engineer" }] }).success).toBe(false);
		expect(resumeRulesSchema.safeParse({ headlines: [{ lane: " ", headline: "Platform engineer" }] }).success).toBe(
			false,
		);
		expect(
			resumeRulesSchema.parse({ headlines: [{ titleContains: "SRE", headline: "Site reliability engineer" }] })
				.headlines,
		).toEqual([{ lane: null, titleContains: "SRE", headline: "Site reliability engineer" }]);
	});

	it("refuses a last page fill outside 0.5 to 1", () => {
		expect(resumeRulesSchema.safeParse({ lastPageFill: 0.49 }).success).toBe(false);
		expect(resumeRulesSchema.safeParse({ lastPageFill: 1.01 }).success).toBe(false);
		expect(resumeRulesSchema.parse({ lastPageFill: 0.5 }).lastPageFill).toBe(0.5);
		expect(resumeRulesSchema.parse({ lastPageFill: 1 }).lastPageFill).toBe(1);
	});

	it("takes an earliest role only as YYYY-MM", () => {
		expect(resumeRulesSchema.parse({ earliestRole: "2012-03" }).earliestRole).toBe("2012-03");
		for (const earliestRole of ["2012-13", "2012-3", "March 2012"])
			expect(resumeRulesSchema.safeParse({ earliestRole }).success, earliestRole).toBe(false);
	});

	it("caps every string and list", () => {
		const long = (length: number) => "x".repeat(length);
		for (const rules of [
			{ notes: [long(1001)] },
			{ notes: Array.from({ length: 101 }, () => "Keep it short.") },
			{ rejectedClaims: [{ match: long(501) }] },
			{ rejectedClaims: [{ match: "x", why: long(501) }] },
			{ rejectedClaims: Array.from({ length: 201 }, () => ({ match: "x" })) },
			{ headlines: [{ lane: long(101), headline: "x" }] },
			{ headlines: [{ lane: "x", headline: long(301) }] },
			{ wordCaps: [{ section: "summary", words: 2001 }] },
			{ wordCaps: [{ section: "summary", words: 0 }] },
			{ approvedWordings: [long(1001)] },
			{ baseResumeId: long(65) },
		])
			expect(resumeRulesSchema.safeParse(rules).success, JSON.stringify(rules).slice(0, 60)).toBe(false);
	});
});
