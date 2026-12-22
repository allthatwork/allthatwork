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
