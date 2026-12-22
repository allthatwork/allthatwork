import type { FoundTitle } from "./roles";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { pickedTitles, titleBatches } from "./shortlist";

const found = (title: string, index = 0): Omit<FoundTitle, "id"> => ({
	url: `https://jobs.example.test/${index}`,
	title,
	company: "Harbor Labs",
	place: "Lisbon",
	from: { postingId: `posting-${index}`, companyId: "harbor" },
});
const limits = { searchTitles: 300, actionPostingChars: 12_000 };
const titlesOf = (batches: FoundTitle[][]) => batches.flat().map(({ title }) => title);

describe("titleBatches", () => {
	it("sends every title, in the order found, when they are within the limit", () => {
		const titles = ["Account manager", "Platform engineer", "Chef"];
		const { batches, over } = titleBatches(titles.map(found), ["Platform engineer"], limits);
		expect(titlesOf(batches)).toEqual(titles);
		expect([batches.length, over]).toEqual([1, 0]);
	});

	it("keeps the titles closest to the target roles past the limit, and counts the ones left", () => {
		const others = Array.from({ length: 30 }, (_, index) => found(`Account manager ${index}`, index));
		const { batches, over } = titleBatches([...others, found("Staff platform engineer", 30)], ["Platform engineer"], {
			...limits,
			searchTitles: 20,
		});
		expect(titlesOf(batches)[0]).toBe("Staff platform engineer");
		expect([batches.flat().length, over]).toEqual([20, 11]);
	});

	it("cuts any list into parts within the room for one request, each title once with its own id", () => {
		fc.assert(
			fc.property(
				fc.array(fc.string({ maxLength: 120 }), { maxLength: 60 }),
				fc.integer({ min: 500, max: 3000 }),
				(titles, actionPostingChars) => {
					const { batches } = titleBatches(titles.map(found), [], { ...limits, actionPostingChars });
					expect(titlesOf(batches)).toEqual(titles);
					expect(new Set(batches.flat().map(({ id }) => id)).size).toBe(titles.length);
					for (const batch of batches) {
						const sent = batch.map(({ id, title, company, place }) => JSON.stringify({ id, title, company, place }));
						if (batch.length > 1) expect(sent.join("").length).toBeLessThanOrEqual(actionPostingChars);
					}
				},
			),
		);
	});
});

describe("pickedTitles", () => {
	const batch = ["one", "two", "three"].map((id, index) => ({ ...found(id, index), id }));

	it("keeps the AI's order, once each, and ignores an id that wasn't sent", () => {
		expect(pickedTitles(batch, ["three", "t99", "one", "three"]).map(({ id }) => id)).toEqual(["three", "one"]);
		expect(pickedTitles(batch, [])).toEqual([]);
	});
});
