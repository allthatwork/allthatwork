import { afterEach, describe, expect, it, vi } from "vite-plus/test";
// @vitest-environment happy-dom
import fc from "fast-check";
import {
	groupByDay,
	joinPages,
	openingConversation,
	pushedOut,
	readOlder,
	readLastConversation,
	writeLastConversation,
	yesterdayKey,
} from "./conversations";

type Row = { id: string; lastMessageAt: Date; archivedAt: Date | null; scope: "career" | "application" | "document" };
const row = (id: string, at: string, extra: Partial<Row> = {}): Row => ({
	id,
	lastMessageAt: new Date(at),
	archivedAt: null,
	scope: "career",
	...extra,
});

// The account's day, here Los Angeles, whatever this machine's zone is.
const dayIn = (timeZone: string) => (date: Date) =>
	new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

describe("groupByDay", () => {
	it("puts rows under one heading per day in the account's time zone, newest day and newest row first", () => {
		const rows = [
			row("monday-noon", "2026-12-14T20:00:00Z"),
			// 03:30 UTC on the 18th is still the evening of the 17th in Los Angeles.
			row("wednesday-night", "2026-12-18T03:30:00Z"),
			row("thursday-morning", "2026-12-18T17:00:00Z"),
			row("wednesday-morning", "2026-12-17T16:00:00Z"),
		];
		const days = groupByDay(rows, dayIn("America/Los_Angeles"));
		expect(days.map((day) => [day.day, day.threads.map((thread) => thread.id)])).toEqual([
			["12/18/2026", ["thursday-morning"]],
			["12/17/2026", ["wednesday-night", "wednesday-morning"]],
			["12/14/2026", ["monday-noon"]],
		]);
		// In UTC the late one belongs to the 18th.
		expect(groupByDay(rows, dayIn("UTC"))[0]?.threads.map((thread) => thread.id)).toEqual([
			"thursday-morning",
			"wednesday-night",
		]);
	});

	it("gives no headings for no rows", () => {
		expect(groupByDay([], dayIn("UTC"))).toEqual([]);
	});
});

describe("yesterdayKey", () => {
	const la = dayIn("America/Los_Angeles");
	it("is the day before, on an ordinary day", () => {
		expect(yesterdayKey(new Date("2026-12-17T19:30:00Z"), la)).toBe("12/16/2026");
	});
	it("is the day before just after a 23-hour day, where 24 hours back is two days ago", () => {
		// 00:30 on March 15, 2027 in Los Angeles; March 14 had 23 hours.
		const now = new Date("2027-03-15T07:30:00Z");
		expect(la(new Date(now.getTime() - 86_400_000))).toBe("03/13/2027");
		expect(yesterdayKey(now, la)).toBe("03/14/2027");
	});
	it("is the day before just after a 25-hour day", () => {
		// 00:30 on November 8, 2027 in Los Angeles; November 7 had 25 hours.
		expect(yesterdayKey(new Date("2027-11-08T08:30:00Z"), la)).toBe("11/07/2027");
	});
});

describe("the conversation the page opens on", () => {
	const threads = [
		row("newest", "2026-12-18T10:00:00Z"),
		row("older", "2026-12-16T10:00:00Z"),
		row("archived", "2026-12-17T10:00:00Z", { archivedAt: new Date("2026-12-17T11:00:00Z") }),
		row("resume", "2026-12-18T12:00:00Z", { scope: "document" }),
		row("job", "2026-12-15T10:00:00Z", { scope: "application" }),
	];

	it("is the one you were last in while it is live", () => {
		expect(openingConversation(threads, "older")).toBe("older");
		expect(openingConversation(threads, "job")).toBe("job");
	});

	it("is the newest live one that opens on the page when the last one was archived or deleted", () => {
		expect(openingConversation(threads, "archived")).toBe("newest");
		// Deleted: gone from the list.
		expect(openingConversation(threads, "deleted-since")).toBe("newest");
		expect(openingConversation(threads, null)).toBe("newest");
	});

	it("never opens a resume or letter conversation here: those open in their editor", () => {
		expect(openingConversation(threads, "resume")).toBe("newest");
		expect(openingConversation([threads[3] as Row], null)).toBeNull();
	});

	it("is a new chat when there is no live conversation", () => {
		expect(openingConversation([], null)).toBeNull();
		expect(openingConversation([threads[2] as Row], "archived")).toBeNull();
	});
});

describe("the last conversation, kept per account", () => {
	afterEach(() => {
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it("is kept under dorel-last:<account> and read back for that account only", () => {
		writeLastConversation("account-1", "thread-a");
		writeLastConversation("account-2", "thread-b");
		expect(localStorage.getItem("dorel-last:account-1")).toBe("thread-a");
		expect(readLastConversation("account-1")).toBe("thread-a");
		expect(readLastConversation("account-2")).toBe("thread-b");
		expect(readLastConversation("account-3")).toBeNull();
	});

	it("falls back to nothing when storage is blocked", () => {
		vi.spyOn(localStorage, "getItem").mockImplementation(() => {
			throw new DOMException("blocked", "SecurityError");
		});
		vi.spyOn(localStorage, "setItem").mockImplementation(() => {
			throw new DOMException("blocked", "SecurityError");
		});
		expect(() => writeLastConversation("account-1", "thread-a")).not.toThrow();
		expect(readLastConversation("account-1")).toBeNull();
	});
});

describe("the list in pages", () => {
	const at = (id: string, minute: number) => ({ id, lastMessageAt: new Date(minute * 60_000) });

	it("tells a row pushed off a full page from a deleted one, and keeps none of a page that isn't full", () => {
		const before = [at("c", 3), at("b", 2), at("a", 1)];
		expect(pushedOut(before, [at("d", 4), at("c", 3), at("b", 2)], 3).map((row) => row.id)).toEqual(["a"]);
		// b was deleted and an older one moved up.
		expect(pushedOut(before, [at("c", 3), at("a", 1), at("z", 0)], 3)).toEqual([]);
		expect(pushedOut(before, [at("c", 3), at("b", 2)], 3)).toEqual([]);
		expect(pushedOut([], [], 3)).toEqual([]);
	});

	it("shows every conversation once, in order, however chats start, get a message or are deleted between presses, here or elsewhere", async () => {
		const step = fc.oneof(
			{ weight: 3, arbitrary: fc.constant({ kind: "older" as const, at: 0 }) },
			{ weight: 1, arbitrary: fc.constant({ kind: "new" as const, at: 0 }) },
			{ weight: 1, arbitrary: fc.record({ kind: fc.constant("message" as const), at: fc.nat(30) }) },
			{ weight: 1, arbitrary: fc.record({ kind: fc.constant("delete" as const), at: fc.nat(30) }) },
			// Another tab's: this list doesn't hear about it for its older rows.
			{ weight: 2, arbitrary: fc.record({ kind: fc.constant("gone" as const), at: fc.nat(30) }) },
		);
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 14 }),
				fc.integer({ min: 1, max: 5 }),
				fc.integer({ min: 2, max: 4 }),
				fc.array(step, { maxLength: 25 }),
				async (count, max, size, steps) => {
					let clock = count;
					let server = Array.from({ length: count }, (_, index) => at(`t${index}`, count - index));
					let first = server.slice(0, max);
					let older: typeof server = [];
					const refresh = () => {
						const next = server.slice(0, max);
						older = joinPages(pushedOut(first, next, max), older);
						first = next;
					};
					const load = async () => {
						const page = await readOlder(joinPages(first, older), size, async (offset) =>
							server.slice(offset, offset + size),
						);
						older = joinPages(older, page);
						return page.length === size;
					};
					for (const { kind, at: index } of steps) {
						const shown = joinPages(first, older);
						const target = shown[index % Math.max(1, shown.length)];
						if (kind === "older") await load();
						if (kind === "new") server = [at(`n${++clock}`, clock), ...server];
						if (kind === "message" && target)
							server = [at(target.id, ++clock), ...server.filter((row) => row.id !== target.id)];
						if (kind === "gone" && target) server = server.filter((row) => row.id !== target.id);
						if (kind === "delete" && target) {
							server = server.filter((row) => row.id !== target.id);
							older = older.filter((row) => row.id !== target.id);
						}
						refresh();
					}
					while (await load());
					const kept = new Set(server.map((row) => row.id));
					const shown = joinPages(first, older).filter((row) => kept.has(row.id));
					expect(shown.toSorted((a, b) => +b.lastMessageAt - +a.lastMessageAt).map((row) => row.id)).toEqual(
						server.map((row) => row.id),
					);
				},
			),
		);
	});
});
