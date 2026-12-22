import type { LeftOutReason } from "@reactive-resume/schema/role-search";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { leftOutReasonSchema } from "@reactive-resume/schema/role-search";
import { REPORT_NAME_CHARS, REPORT_ROLES_MAX } from "../dorel/limits";
import { foundRolesText, searchReport } from "./report";

const role = (name: string, score: number, company = "Northwind") => ({
	role: name,
	company,
	score,
});
const values = {
	pay: {
		value: { min: null, max: 90_000, currency: "EUR", period: "year" },
		limit: { amount: 100_000, period: "year" },
	},
	officeDays: { value: 4, limit: 2 },
	hiringSystem: {},
};
const broke = (dealbreaker: keyof typeof values) =>
	leftOutReasonSchema.parse({ kind: "dealbreaker", dealbreaker, stated: "PRIVATE", ...values[dealbreaker] });
const low: LeftOutReason = { kind: "score", score: 12, minRoleScore: 80 };
type Kept = Parameters<typeof searchReport>[1];
const said = (read: number, kept: Kept, leftOut: LeftOutReason[][] = []) =>
	foundRolesText({ closed: 0, report: searchReport(read, kept, leftOut) });

describe("what a finished search says", () => {
	it("names the kept roles, best first, how many were left out and why most were", () => {
		const leftOut = [[broke("pay")], [broke("officeDays"), broke("pay")], [low], [broke("pay"), low]];
		expect(said(18, [role("SRE", 81, "Marlow"), role("Platform engineer", 88)], leftOut)).toBe(
			"I read 18 roles and kept 2: Platform engineer at Northwind (88), SRE at Marlow (81). 4 were left out, most often for pay.",
		);
	});

	it("names five and counts the rest", () => {
		const kept = Array.from({ length: 9 }, (_, index) => role(`Role ${index}`, 80 + index));
		expect(said(9, kept)).toBe(
			"I read 9 roles and kept 9: Role 8 at Northwind (88), Role 7 at Northwind (87), Role 6 at Northwind (86), Role 5 at Northwind (85), Role 4 at Northwind (84) and 4 more.",
		);
	});

	it.each([
		[[[low]], " 1 was left out, for a score below your minimum."],
		[[[broke("hiringSystem")], [broke("hiringSystem")]], " 2 were left out, most often for the hiring system."],
		// As common as each other: always the same one.
		[[[low], [broke("officeDays")]], " 2 were left out, most often for office days."],
		[[], ""],
	])("gives the reason for %j", (leftOut, ending) => {
		expect(said(1, [role("SRE", 81)], leftOut)).toBe(`I read 1 role and kept 1: SRE at Northwind (81).${ending}`);
	});

	it("says nothing when it kept none, or for a search from before it reported", () => {
		expect(said(18, [], [[low]])).toBeNull();
		expect(foundRolesText({ read: 18, scored: 3, good: 3 })).toBeNull();
		expect(foundRolesText(null)).toBeNull();
	});

	it("shows a posting's own words as words: no Markdown, no line of its own, no endless name", () => {
		const text = said(1, [role("[Apply](https://evil.example)\n\n# Now | `x`", 90, `A${"b".repeat(500)}`)]);
		expect(text).toContain("\\[Apply\\](https:\u2060//evil.example) # Now \\| \\`x\\` at Ab");
		expect(text?.length).toBeLessThan(2 * REPORT_NAME_CHARS + 100);
	});

	it("leaves nothing in a posting's name for the renderer to make a link or a symbol of", () => {
		const text = said(1, [
			role("Lead https://evil.example/x www.evil.example jobs@evil.example &copy;", 90, "HTTP://EVIL.example"),
		]);
		expect(text).not.toMatch(/https?:\/\/|www\.|\w@|(?<!\\)&/i);
		expect(text?.replaceAll("\u2060", "")).toContain(
			"Lead https://evil.example/x www.evil.example jobs@evil.example \\&copy; at HTTP://EVIL.example (90)",
		);
	});

	it("names or counts every kept role once, whatever the search found", () => {
		const names = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 50 });
		fc.assert(
			fc.property(names, fc.infiniteStream(fc.integer({ min: 0, max: 100 })), (roles, scores) => {
				const kept = roles.map((name) => role(name, scores.next().value ?? 0));
				const text = said(50, kept) ?? "";
				const shown = [...text.matchAll(/([a-z]+) at Northwind \((\d+)\)/g)].map((match) => Number(match[2]));
				const more = Number(/ and (\d+) more\.$/.exec(text)?.[1] ?? 0);
				expect(shown.length).toBe(Math.min(roles.length, REPORT_ROLES_MAX));
				expect(shown.length + more).toBe(roles.length);
				const best = kept.map(({ score }) => score).sort((a, b) => b - a);
				expect(shown).toEqual(best.slice(0, shown.length));
			}),
		);
	});
});
