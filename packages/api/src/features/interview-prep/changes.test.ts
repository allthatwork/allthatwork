import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { changedSince } from "./changes";

const SENT = new Date("2026-11-10T12:00:00.000Z");
const BEFORE = "2026-11-01T12:00:00.000Z";
const AFTER = "2026-11-20T12:00:00.000Z";
const LATER = "2026-11-25T12:00:00.000Z";

const fact = (text: string, revisions: { text: string; at: string }[] = [], createdAt = BEFORE) => ({
	id: "fact",
	text,
	createdAt: new Date(createdAt),
	revisions,
});
const changes = (one: ReturnType<typeof fact>) => changedSince([one], [], SENT).facts;

describe("what changed since the resume was sent", () => {
	it.each([
		{ name: "created after the date", one: fact("Now", [], AFTER), expected: [{ factId: "fact", change: "added" }] },
		{
			name: "created and corrected after it",
			one: fact("Now", [{ text: "First", at: LATER }], AFTER),
			expected: [{ factId: "fact", change: "added" }],
		},
		{
			name: "corrected once after it",
			one: fact("Now", [{ text: "Then", at: AFTER }]),
			expected: [{ factId: "fact", change: "changed", was: "Then" }],
		},
		{
			name: "corrected twice after it: what it said when the resume was sent is the earlier text",
			one: fact("Now", [
				{ text: "Then", at: AFTER },
				{ text: "Between", at: LATER },
			]),
			expected: [{ factId: "fact", change: "changed", was: "Then" }],
		},
		{
			name: "corrected before it and after it",
			one: fact("Now", [
				{ text: "Long ago", at: BEFORE },
				{ text: "Then", at: AFTER },
			]),
			expected: [{ factId: "fact", change: "changed", was: "Then" }],
		},
		{
			name: "corrected and then put back",
			one: fact("Then", [
				{ text: "Then", at: AFTER },
				{ text: "Between", at: LATER },
			]),
			expected: [],
		},
		{ name: "corrected only before it", one: fact("Now", [{ text: "Long ago", at: BEFORE }]), expected: [] },
		// A new category or scope saves a revision with the same text; a new group or switch saves none.
		{ name: "only given another category or scope", one: fact("Now", [{ text: "Now", at: AFTER }]), expected: [] },
		{ name: "only moved to another group, or switched off and on", one: fact("Now"), expected: [] },
	])("a fact $name", ({ one, expected }) => {
		expect(changes(one)).toEqual(expected);
	});

	it("names new stories only", () => {
		const stories = [
			{ id: "old", createdAt: new Date(BEFORE) },
			{ id: "new", createdAt: new Date(AFTER) },
		];
		expect(changedSince([], stories, SENT)).toEqual({ facts: [], storyIds: ["new"] });
	});

	it("agrees with replaying a fact's whole history", () => {
		const words = fc.constantFrom("A", "B", "C");
		fc.assert(
			fc.property(words, fc.array(words, { maxLength: 6 }), fc.integer({ min: 0, max: 14 }), (first, edits, sent) => {
				// The fact is created at 1, and edit n lands at 2n + 3; the resume is sent between two of those moments.
				const at = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
				const texts = [first, ...edits];
				const revisions = edits.map((_, n) => ({ text: texts[n] ?? "", at: at(2 * n + 3).toISOString() }));
				const today = texts.at(-1) ?? "";
				const moment = 2 * Math.floor(sent / 2);
				const then = texts[Math.min(edits.length, Math.floor((moment - 1) / 2))];
				const expected =
					moment < 1
						? [{ factId: "fact", change: "added" }]
						: then === today
							? []
							: [{ factId: "fact", change: "changed", was: then }];
				const one = { id: "fact", text: today, createdAt: at(1), revisions };
				expect(changedSince([one], [], at(moment)).facts).toEqual(expected);
			}),
		);
	});
});
