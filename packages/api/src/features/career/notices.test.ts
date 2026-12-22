import { expect, it } from "vite-plus/test";
import { noticeText } from "./notices";

const acme = { id: "a", company: "Acme", role: "Platform engineer", closed: true };
const northwind = { id: "b", company: "Northwind", role: "Site reliability engineer", closed: false };
const harbor = { id: "c", company: "Harbor", role: "Engineer", closed: false, building: true };

it("names one closed posting, and says what happened to its application", () => {
	expect(noticeText({ type: "postings-closed", applications: [acme] })).toEqual({
		title: "Acme's posting closed",
		body: "Acme · Platform engineer · closed as No response",
	});
});

it("counts more, with a line for each", () => {
	expect(noticeText({ type: "postings-closed", applications: [acme, northwind, harbor] })).toEqual({
		title: "3 postings closed",
		body: [
			"Acme · Platform engineer · closed as No response",
			"Northwind · Site reliability engineer · you applied, so it stays open",
			"Harbor · Engineer · its resume is being built, so it stays open",
		].join("\n"),
	});
});

it.each([
	[undefined, "Read and scored by Dorel. Review them before tracking any."],
	[1, "Read and scored by Dorel. Review them before tracking any. 1 more was left out."],
	[5, "Read and scored by Dorel. Review them before tracking any. 5 more were left out."],
])("says who scored an AI search's roles, with %s left out", (leftOut, body) => {
	expect(noticeText({ type: "opportunities", count: 3, query: "", source: "role-search", leftOut })).toEqual({
		title: "3 new roles to review",
		body,
	});
});

it("names the watched companies an AI search couldn't check", () => {
	const notice = { type: "opportunities" as const, count: 1, query: "", source: "role-search" as const, leftOut: 1 };
	expect(noticeText({ ...notice, failed: ["Acme", "Harbor"] }).body).toBe(
		"Read and scored by Dorel. Review them before tracking any. 1 more was left out. Couldn't check Acme, Harbor this time.",
	);
});

it("keeps the words of the notices from schedules", () => {
	expect(noticeText({ type: "opportunities", count: 1, query: "Design" })).toEqual({
		title: "1 new role to review",
		body: "Found by your search for “Design”. Review them before tracking any.",
	});
	expect(noticeText({ type: "opportunities", count: 2, query: "", source: "boards", failed: ["Acme"] }).body).toBe(
		"From the companies you watch. Review them before tracking any. Couldn't check Acme this time.",
	);
});
