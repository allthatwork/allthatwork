import { describe, expect, it } from "vite-plus/test";
import { checkWriting, sentences, wordingsIn } from "./index";
import { LABEL_FROM } from "./limits";

const found = (text: string, ignore = {}) =>
	checkWriting(text, { ignore }).hits.map(({ category, phrase }) => [category, phrase]);
/** A plain filler word, `n` times. */
const plainWords = (n: number) => Array.from({ length: n }, () => "tool").join(" ");

describe("checkWriting", () => {
	it("flags a paragraph of stock wording as many patterns", () => {
		const check = checkWriting(
			"In today's fast-paced world, I leveraged the made-up importer and spearheaded the fictional rollout.",
		);
		expect(check.hits).toEqual([
			{ category: "stock phrase", phrase: "In today's fast-paced world" },
			{ category: "stock word", phrase: "leveraged" },
			{ category: "stock word", phrase: "spearheaded" },
		]);
		expect(check).toMatchObject({ score: 60, label: "many patterns", flagged: false });
	});

	it("scores a plain paragraph 0", () => {
		const text =
			"Built the made-up importer in Go. It reads 40 files a second, and two teams use it every day. Before that, nightly builds took 3.5 hours.";
		expect(checkWriting(text)).toEqual({ score: 0, label: "clean", flagged: false, hits: [] });
		expect(checkWriting("")).toEqual({ score: 0, label: "clean", flagged: false, hits: [] });
	});

	it.each([
		"leverage",
		"Leveraging",
		"spearheads",
		"utilized",
		"utilising",
		"seamless",
		"seamlessly",
		"robust",
		"cutting-edge",
		"cutting edge",
		"passionate",
		"delve",
		"delving",
		"pivotal",
		"transformative",
		"holistically",
	])("finds the stock word %s as a whole word, in any case", (word) => {
		expect(found(`A made-up ${word} tool`)).toEqual([["stock word", word]]);
		expect(found(`A made-up x${word}x tool`)).toEqual([]);
	});

	it("leaves words that only look like one: CPU utilization, a transformer", () => {
		expect(found("Cut CPU utilization by moving the transformer.")).toEqual([]);
	});

	it.each([
		["In today’s fast-paced world, it runs.", "In today’s fast-paced world"],
		["Has a proven track record.", "proven track record"],
		["It plays a crucial role here.", "plays a crucial role"],
		["The queue played a crucial role here.", "played a crucial role"],
		["It's worth noting the queue.", "It's worth noting"],
		["It is worth noting the queue.", "It is worth noting"],
	])("finds the stock phrase in %s", (text, phrase) => {
		expect(found(text)).toEqual([["stock phrase", phrase]]);
	});

	it.each([
		["Built not just the importer but the queue.", "not just the importer but"],
		["Not only did it run 3.5x faster, but it stayed up.", "Not only did it run 3.5x faster, but"],
	])("finds the contrast in %s", (text, phrase) => {
		expect(found(text)).toEqual([["contrast", phrase]]);
	});

	it("doesn't join a contrast across sentences", () => {
		expect(found("It was not just late. But it shipped.")).toEqual([]);
	});

	it.each(["ensuring", "enabling", "showcasing", "highlighting", "fostering"])(
		"finds the closing clause with %s, a weak pattern",
		(word) => {
			const check = checkWriting(`Built the queue, ${word} steady builds.`);
			expect(check.hits).toEqual([{ category: "closing clause", phrase: `, ${word}` }]);
			expect(check).toMatchObject({ score: 10, label: "clean" });
			expect(found(`Built the queue by ${word} steady builds.`)).toEqual([]);
		},
	);

	it("finds an intensifier with no number in its own sentence", () => {
		expect(found("Significantly improved the build.")).toEqual([["empty intensifier", "Significantly improved"]]);
		expect(found("The build improved greatly.")).toEqual([["empty intensifier", "greatly"]]);
		expect(found("Significantly improved the build, by 40%.")).toEqual([]);
		expect(found("Greatly enhanced the build. It took 40 minutes.")).toEqual([
			["empty intensifier", "Greatly enhanced"],
		]);
	});

	it.each(["Moreover", "Furthermore", "Additionally"])("finds the opener %s where a sentence starts only", (word) => {
		expect(found(`Built it. ${word}, it runs.`)).toEqual([["opener", word]]);
		expect(found(`Built it and ${word.toLowerCase()} ran it.`)).toEqual([]);
	});

	it("flags an em dash and a placeholder whatever the score", () => {
		expect(checkWriting("Built the queue \u2014 alone.")).toMatchObject({ score: 10, label: "clean", flagged: true });
		expect(checkWriting("Built the queue at [company].")).toMatchObject({
			score: 40,
			label: "some patterns",
			flagged: true,
			hits: [{ category: "placeholder", phrase: "[company]" }],
		});
		// Two of the gate's patterns match it, and it is one placeholder.
		expect(found("Cut builds by [TBD].")).toEqual([["placeholder", "[TBD]"]]);
		expect(checkWriting(`Built it \u2014 alone. ${plainWords(5000)}`)).toMatchObject({ label: "clean", flagged: true });
	});

	it("checks another language for the em dash and placeholders", () => {
		expect(found("Construyó la herramienta \u2014 solo, en <empresa>.")).toEqual([
			["em dash", "\u2014"],
			["placeholder", "<empresa>"],
		]);
	});

	it("scales the score to 100 words, never up for a short text, and caps it at 100", () => {
		expect(checkWriting("A robust tool").score).toBe(20);
		expect(checkWriting(`robust ${plainWords(99)}`).score).toBe(20);
		expect(checkWriting(`robust ${plainWords(199)}`).score).toBe(10);
		// Punctuation on its own isn't a word.
		expect(checkWriting(`robust ${plainWords(99)} ${"- ".repeat(100)}`).score).toBe(20);
		expect(checkWriting("robust ".repeat(6)).score).toBe(100);
	});

	it("starts each label at its bound", () => {
		expect(LABEL_FROM).toEqual({ some: 20, many: 60 });
		expect(checkWriting(`robust ${plainWords(100)}`)).toMatchObject({ label: "clean" });
		expect(checkWriting("robust")).toMatchObject({ score: 20, label: "some patterns" });
		expect(checkWriting(`robust robust robust ${plainWords(98)}`)).toMatchObject({ label: "some patterns" });
		expect(checkWriting("robust robust robust")).toMatchObject({ score: 60, label: "many patterns" });
	});

	it("leaves the posting's own words, as whole words in any case", () => {
		const text = "Built a robust, seamless queue with a proven track record.";
		const posting = "We want Robust systems, seamlessly run, and a proven\ntrack record.";
		expect(found(text, { posting })).toEqual([["stock word", "seamless"]]);
	});

	it("leaves everything inside an approved wording, and only that", () => {
		const approvedWordings = ["robust queue, ensuring steady builds", " "];
		const text = "Built a robust  queue, ensuring steady builds, and a robust importer.";
		expect(found(text, { approvedWordings })).toEqual([["stock word", "robust"]]);
		expect(found("Built a robust queue.", { approvedWordings })).toEqual([["stock word", "robust"]]);
		expect(wordingsIn(text, approvedWordings)).toEqual(["robust  queue, ensuring steady builds"]);
	});
});

describe("sentences", () => {
	it("ends one at closing punctuation or a line break, not at an abbreviation or inside a number", () => {
		const text = 'Ran v3.5 at Acme Inc. in the U.S. office, e.g. nightly. "Done." Then it stopped!\nNext';
		const parts = sentences(text);
		expect(parts.map((part) => part.text.trim())).toEqual([
			"Ran v3.5 at Acme Inc. in the U.S. office, e.g. nightly.",
			'"Done."',
			"Then it stopped!",
			"Next",
		]);
		expect(parts.map((part) => part.text).join("")).toBe(text);
		for (const part of parts) expect(text.startsWith(part.text, part.start)).toBe(true);
	});
});
