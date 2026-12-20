import { expect, it } from "vite-plus/test";
import { fixture } from "../../test-build";
import { noticeText } from "../career/notices";
import { finish } from "./finish";

it("prepares a repeatable summary with skipped reasons, independence and fallback credits before the detail", () => {
	const { setup, draftStep } = fixture(3);
	const skipped = { skipped: "stretch: one review round" };
	const inputs = {
		setup,
		draft: { ...draftStep, writtenBy: { model: "writer", fellBackFrom: [{ connection: { model: "first choice" } }] } },
		review_1: {
			round: 1,
			reviewOnly: true,
			independent: false,
			reviewers: [
				{
					letter: "A",
					model: "one",
					answeredModel: "writer",
					status: "ran",
					fit: 62,
					verdict: "maybe",
					reason: null,
					independent: false,
					sameModelAs: { role: "writer" },
				},
				{
					letter: "B",
					model: "two",
					answeredModel: null,
					status: "limited",
					fit: null,
					verdict: null,
					reason: "At its limit.",
					independent: true,
				},
			],
		},
		triage_1: skipped,
		review_2: skipped,
	};
	const { output } = finish(inputs);
	expect(finish(structuredClone(inputs)).output).toEqual(output);
	expect(output.targetingReviews).toEqual([
		{
			round: 1,
			reviewer: "A",
			model: "writer",
			status: "ran",
			fit: 62,
			verdict: "maybe",
			reason: null,
			independent: false,
		},
		{
			round: 1,
			reviewer: "B",
			model: "two",
			status: "skipped",
			fit: null,
			verdict: "",
			reason: "At its limit.",
			independent: true,
		},
	]);
	const summary = output.targetingNotes.split("## The role")[0];
	for (const text of [
		"Classification",
		"Primary lane",
		"## Reviews (round 1)",
		"not independent",
		"At its limit.",
		"Changed after review",
		"## Written by",
		"Draft: writer, after first choice hit its limit",
		"Worth asking the recruiter",
	])
		expect(summary).toContain(text);
});

it("names the job in both notifications and explains the failure", () => {
	const job = { company: "Fictional Arcade", role: "Engineer" };
	expect(noticeText({ ...job, type: "build-done" })).toEqual({
		title: "Your Fictional Arcade resume package is ready",
		body: "Fictional Arcade · Engineer",
	});
	expect(noticeText({ ...job, type: "build-failed", reason: "Try again." })).toEqual({
		title: "Your Fictional Arcade resume build failed",
		body: "Fictional Arcade · Engineer\nTry again.",
	});
});
