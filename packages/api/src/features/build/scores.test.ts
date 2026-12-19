import { describe, expect, it } from "vite-plus/test";
import { readReviewScore } from "./scores";

describe("readReviewScore", () => {
	it("reads the format lines with markdown and a tilde around them", () => {
		expect(readReviewScore("The made-up candidate fits well.\n\n**FIT:** ~72%\nINTERVIEW: Maybe")).toEqual({
			fit: 72,
			verdict: "maybe",
			from: "format-lines",
		});
	});

	it("takes the last of each line, and reads a range as its first number", () => {
		const text = "FIT: 90%\nINTERVIEW: yes\n\nOn reflection:\n_FIT_: 40-45%\n> **INTERVIEW:** **No**";
		expect(readReviewScore(text)).toEqual({ fit: 40, verdict: "no", from: "format-lines" });
	});

	it("reads a fit without a percent sign as a fraction when it is one or less, and rounds", () => {
		expect(readReviewScore("FIT: 0.72\nINTERVIEW: yes").fit).toBe(72);
		expect(readReviewScore("FIT: 62.6%\nINTERVIEW: yes").fit).toBe(63);
	});

	it("ignores the prompt's own template lines and a fit over 100", () => {
		expect(readReviewScore("FIT: <number>%\nINTERVIEW: yes|no|maybe")).toEqual({
			fit: null,
			verdict: null,
			from: null,
		});
		expect(readReviewScore("FIT: 140%\nINTERVIEW: yes")).toMatchObject({ fit: null, from: "fallback" });
	});

	it("refuses a fit over 100 as written, before rounding, so it is no format line", () => {
		expect(readReviewScore("FIT: 100.4%\nINTERVIEW: yes")).toEqual({ fit: null, verdict: "yes", from: "fallback" });
		expect(readReviewScore("FIT: 100.4\nINTERVIEW: yes").from).toBe("fallback");
		expect(readReviewScore("FIT: 100%\nINTERVIEW: yes")).toEqual({ fit: 100, verdict: "yes", from: "format-lines" });
	});

	it("reads digits of any script, as the reference reader does", () => {
		expect(readReviewScore("FIT: \uff17\uff15%\nINTERVIEW: yes")).toEqual({
			fit: 75,
			verdict: "yes",
			from: "format-lines",
		});
		expect(readReviewScore("FIT: \u0667\u0662%\nINTERVIEW: yes")).toEqual({
			fit: 72,
			verdict: "yes",
			from: "format-lines",
		});
		expect(readReviewScore("Fit: about \u0664\u0660-\u0664\u0665%. I would not schedule an interview.")).toEqual({
			fit: 40,
			verdict: "no",
			from: "fallback",
		});
	});

	it("doesn't take a count for a fit line", () => {
		expect(readReviewScore("Fit: 3 of 5 requirements\nINTERVIEW: no").fit).toBeNull();
	});

	it("reads a fit and a verdict from the prose when the lines are missing", () => {
		expect(
			readReviewScore(
				"## Fit Assessment: **~78%**\n\nStrong made-up platform work.\n\n## Would I Schedule an Interview?\n\nYes, a recruiter screen.",
			),
		).toEqual({ fit: 78, verdict: "yes", from: "fallback" });
		expect(readReviewScore("Overall assessment: **55% fit**. I would not schedule an interview yet.")).toEqual({
			fit: 55,
			verdict: "no",
			from: "fallback",
		});
		expect(readReviewScore("Percentage fit: about 60-65%\n\nInterview decision: probably a short screen")).toEqual({
			fit: 60,
			verdict: "maybe",
			from: "fallback",
		});
		// A fit heading with its number on the next line, and a conditional yes.
		expect(readReviewScore("### Percentage fit\n**~58%**\n\nSchedule an interview? Conditional yes.")).toEqual({
			fit: 58,
			verdict: "maybe",
			from: "fallback",
		});
		expect(readReviewScore("| **Interview?** | **No** |\n\n**Match Score:** **48%**")).toEqual({
			fit: 48,
			verdict: "no",
			from: "fallback",
		});
	});

	it("keeps the line it has and reads the other from the prose", () => {
		expect(readReviewScore("I'd consider a short screen.\nFIT: 50%")).toEqual({
			fit: 50,
			verdict: "maybe",
			from: "fallback",
		});
	});

	it("gives neither when the answer states neither", () => {
		expect(readReviewScore("A made-up answer about fonts and margins.")).toEqual({
			fit: null,
			verdict: null,
			from: null,
		});
	});
});
