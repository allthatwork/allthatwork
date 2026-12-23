import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { REVIEW_REMARK_MAX } from "./limits";
import { readReviewRemark, readReviewScore } from "./scores";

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

describe("readReviewRemark", () => {
	const FORMAT = "\n\nFIT: 64%\nINTERVIEW: maybe";

	it("takes the words beside the interview question", () => {
		expect(
			readReviewRemark(
				`## Fit\n\nAbout 64%. Strong made-up platform work.\n\nWould I schedule an interview? Maybe, the made-up scale is never named.${FORMAT}`,
			),
		).toBe("Maybe, the made-up scale is never named.");
	});

	it("adds the reason below a bare answer, on the question's line or under its heading", () => {
		const reason = "The summary never says how large the made-up farm was.";
		expect(readReviewRemark(`Schedule an interview? **Maybe**\n\n${reason}${FORMAT}`)).toBe(`Maybe. ${reason}`);
		expect(readReviewRemark(`## Would I Schedule an Interview?\n\n**No.**\n\n- ${reason}${FORMAT}`)).toBe(
			`No. ${reason}`,
		);
	});

	it("reads the line that decides when the question isn't repeated", () => {
		expect(
			readReviewRemark(
				`The made-up experience is broad.\n\nI would not schedule an interview until the dates are clear.${FORMAT}`,
			),
		).toBe("I would not schedule an interview until the dates are clear.");
	});

	it("falls back to the first line that says something, past headings and labels", () => {
		expect(readReviewRemark(`# Review\n\n**Concerns**\n\n1. The *made-up* certificate has \`no\` date.${FORMAT}`)).toBe(
			"The made-up certificate has no date.",
		);
	});

	it("reads the reason under a label below a bare answer, never the question alone", () => {
		for (const why of ["Why:", "**Why?**", "**Why not yes**", "### Reasons", "My reasoning:"])
			expect(
				readReviewRemark(
					`Would I schedule an interview? Maybe.\n\n${why}\n\n- The made-up scale is missing.\n- Dates are vague.${FORMAT}`,
				),
			).toBe("Maybe. The made-up scale is missing.");
	});

	it("doesn't take the next section's advice for the reason", () => {
		expect(
			readReviewRemark(
				`**Concerns**\n- The made-up scale is missing.\n\n**Interview?** Maybe.\n\n## Resume feedback\n- Keep the first bullet.${FORMAT}`,
			),
		).toBe("Maybe. The made-up scale is missing.");
	});

	it("reads a table's row, and passes over its header and a greeting", () => {
		const table = "| Question | Answer | Note |\n| --- | :-: | --- |\n| Fit | 64% | Broad |";
		expect(
			readReviewRemark(
				`Hi, thanks for sharing this resume.\n\n${table}\n| Interview | Maybe | The made-up scale is missing |${FORMAT}`,
			),
		).toBe("Maybe. The made-up scale is missing.");
		expect(readReviewRemark(`Hello there, happy to help.\n\nThe dates overlap in two made-up jobs.${FORMAT}`)).toBe(
			"The dates overlap in two made-up jobs.",
		);
	});

	it("finds the reason however the answer is laid out, without its question, labels or marks", () => {
		const REASON = "The made-up scale is never named.";
		const open = fc.constantFrom("", "Hi there, here is my take.\n\n", "# Review\n\n", "**Fit:** about 64%\n\n");
		const question = fc.constantFrom(
			"Would I schedule an interview?",
			"## Would I schedule an interview?\n\n",
			"**Interview decision:**",
			"Schedule an interview?",
		);
		const said = fc.constantFrom("Maybe.", "**Maybe**", "No.", "Not yet.", "Probably not");
		const why = fc.constantFrom(" ", "\n", "\n\n", "\n\nWhy:\n", "\n\n**Why:**\n\n", "\n\n### Concerns\n\n");
		const mark = fc.constantFrom("", "- ", "* ", "1. ");
		const rest = fc.constantFrom("", "\n- Dates are vague.", "\n\n## Resume feedback\n\nKeep the first bullet.");
		fc.assert(
			fc.property(open, question, said, why, mark, rest, (o, q, v, w, m, r) => {
				// A list mark only starts a line.
				const answer = `${o}${q} ${v}${w}${w === " " ? "" : m}${REASON}${r}${FORMAT}`;
				const remark = readReviewRemark(answer) ?? "";
				expect(remark).toContain(REASON);
				expect(remark).toMatch(/^(?:Maybe|No|Not yet|Probably not)\b/);
				expect(remark).not.toMatch(/[*#|?]|Why|Concerns|feedback|64%/);
			}),
		);
	});

	it("keeps whole sentences within the limit, and cuts one that is longer at a word", () => {
		const first = "Maybe, because the made-up scale is missing.";
		const long = `It ${"goes on and ".repeat(40)}ends.`;
		expect(readReviewRemark(`Schedule an interview? ${first} ${long}`)).toBe(first);
		const cut = readReviewRemark(`Schedule an interview? Maybe. ${long}`) ?? "";
		expect(cut).toMatch(/^Maybe\. It goes on .*\w…$/);
		expect(cut.length).toBeLessThanOrEqual(REVIEW_REMARK_MAX + 1);
	});

	it("says nothing for an answer that is only its scores, or empty", () => {
		expect(readReviewRemark("FIT: 64%\nINTERVIEW: maybe")).toBeNull();
		expect(readReviewRemark("**Fit:** 64%\n\n**Interview:** maybe")).toBeNull();
		expect(readReviewRemark("")).toBeNull();
	});
});
