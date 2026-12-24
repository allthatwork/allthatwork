import type { ResumeMeasure } from "@reactive-resume/pdf/measure";
import { describe, expect, it } from "vite-plus/test";
import { applyDraft, writtenWords } from "@reactive-resume/resume/build-draft";
import { fixture, fixtureBase } from "../../test-build";
import { lengthOf, smallestDraft, wordBudget } from "./length";
import { bulletLists } from "./moves";

type Length = ResumeMeasure["checks"]["length"];

/** A one-column base whose only written text is a summary of `words` words. */
const baseOf = (words: number, word = "word") => {
	const base = fixtureBase();
	base.metadata.template = "onyx";
	base.summary.content = `<p>${`${word} `.repeat(words)}</p>`;
	for (const id of ["experience", "projects", "skills"] as const) base.sections[id].items = [];
	return base;
};
const render = (fills: number[], targetPages = 2, minLastPageFill = 0.8): Length => ({
	pass: false,
	pageCount: fills.length,
	targetPages,
	minLastPageFill,
	lastPageFill: fills.at(-1) ?? 0,
	fills,
});

describe("wordBudget", () => {
	// 600 words fill 1.6 - 0.4 = 1.2 pages, so a page holds 500. A last page from 80% to 100% full aims at 90%, and one
	// before it is as full as the base's first, 95%.
	it.each([
		["two pages: 1.85 - 0.4 = 1.45 pages of room", 2, 730],
		["one page: 0.9 - 0.4 = 0.5, less than half of two", 1, 250],
	])("is the room left times the words a page holds, %s", (_name, target, budget) => {
		expect(wordBudget(baseOf(600), render([0.95, 0.65], target), render([0.4], target))).toBe(budget);
	});

	it("aims at the middle of the last page's allowed range, rounded to ten words", () => {
		// 0.95 + 0.85 - 0.4 = 1.4 pages of 500 words; then 1.45 of 505.8 to a page, for 607 words, make 733.5.
		expect(wordBudget(baseOf(600), render([0.95, 0.65]), render([0.4], 2, 0.7))).toBe(700);
		expect(wordBudget(baseOf(607), render([0.95, 0.65]), render([0.4]))).toBe(730);
	});

	it("counts the pages before the last as full as the base's own are, on average", () => {
		// 600 words fill 1.6 - 0.4 = 1.2 pages: 500 to a page. 0.8 + 0.9 - 0.4 = 1.3 pages.
		expect(wordBudget(baseOf(600), render([0.8, 0.8]), render([0.4]))).toBe(650);
		// Of 0.96 and 0.84 it's 0.9: 1000 words fill 2.4 - 0.4 = 2 pages. 2 x 0.9 + 0.9 - 0.4 = 2.3 pages of 500.
		expect(wordBudget(baseOf(1000), render([0.96, 0.84, 0.6], 3), render([0.4], 3))).toBe(1150);
	});

	it("counts them as 95% full for a base of one page", () => {
		// 300 words fill 1 - 0.4 = 0.6 of a page: 500 to a page. 0.95 + 0.9 - 0.4 = 1.45 pages.
		expect(wordBudget(baseOf(300), render([1]), render([0.4]))).toBe(730);
	});

	it("is left out when it can't be worked out", () => {
		const whole = render([0.95, 0.65]);
		const smallest = render([0.4]);
		const columns = baseOf(600);
		columns.metadata.template = "ditto";
		expect(wordBudget(columns, whole, smallest), "two columns").toBeNull();
		expect(wordBudget(baseOf(99), whole, smallest), "a base with almost nothing written").toBeNull();
		expect(wordBudget(baseOf(600, "\u5c65\u6b74\u66f8"), whole, smallest), "words without spaces").toBeNull();
		expect(wordBudget(baseOf(600), smallest, smallest), "a base that fills no more").toBeNull();
		// A one-page target aims at 0.9. 0.9 - 0.8 = 0.1 pages of 600 / 0.8 = 750 words is 75;
		// 0.9 - 0.85 = 0.05 pages of 800 is 40, too little for a bullet.
		expect(wordBudget(baseOf(600), render([0.95, 0.65], 1), render([0.8], 1)), "just enough room").toBeGreaterThan(60);
		expect(wordBudget(baseOf(600), render([0.95, 0.65], 1), render([0.85], 1)), "room for no bullet").toBeNull();
	});

	it.each([1, 2])(
		"fits a real draft of that many words on %i pages",
		async (pageTarget) => {
			const base = fixtureBase();
			base.metadata.template = "onyx";
			// Without the awards and the publications, one page has room for a draft too.
			base.metadata.layout.pages = [
				{ fullWidth: true, main: ["summary", "experience", "projects", "education", "skills"], sidebar: [] },
			];
			const { signal } = new AbortController();
			const { setup: made, draft } = fixture(9, base);
			const setup = { ...made, pageTarget };
			const [whole, smallest] = await Promise.all([
				lengthOf({ signal }, setup, null, base.metadata),
				lengthOf({ signal }, setup, smallestDraft(setup), base.metadata),
			]);
			const budget = whole && smallest && wordBudget(base, whole, smallest);
			if (!budget) throw new Error("No budget");
			// The base's own 307 words fill 1.38 pages.
			expect(writtenWords(base)).toBe(307);
			if (pageTarget === 1) expect(budget).toBeLessThan(307 / 2);
			else expect(budget).toBeGreaterThan(307);
			// One page has no room for every title and skill the base prints: the projects and half the skills stay off it.
			if (pageTarget === 1) Object.assign(draft, { projects: [], skills: draft.skills.slice(0, 3) });
			// Take bullets off, the last first, until the draft holds no more words than the budget.
			const words = () => writtenWords(applyDraft(base, draft)) ?? 0;
			const lists = bulletLists(draft).toReversed();
			while (words() > budget) lists.find((list) => list.bullets.length)?.bullets.pop();
			expect(words()).toBeGreaterThan(budget - 60);
			expect((await lengthOf({ signal }, setup, draft, base.metadata))?.pageCount).toBe(pageTarget);
		},
		60_000,
	);
});
