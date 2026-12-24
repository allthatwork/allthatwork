import type { RuleList } from "./rules-store";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import { describe, expect, it } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import fc from "fast-check";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { createRulesStore, present, RULE_LIMITS } from "./rules-store";

const DEFAULTS = resumeRulesSchema.parse({});
const json = (value: unknown) => JSON.stringify(value);

type Fate = "answered" | "answer lost" | "never arrived";

/** The stored set, replaced as the API replaces it, and a log of who changed what. */
function createServer(initial: Partial<ResumeRules>) {
	const server = {
		rules: resumeRulesSchema.parse(initial),
		trashed: new Set<string>(),
		/** What happens to the next saves. */
		fates: [] as Fate[],
		readFails: false,
		saves: 0,
		read: async () => {
			await Promise.resolve();
			if (server.readFails) throw new Error("Offline");
			return server.now();
		},
		/** What a read returns: a base resume in Trash reads as none. */
		now: () => {
			const rules = structuredClone(server.rules);
			return { ...rules, baseResumeId: server.trashed.has(rules.baseResumeId ?? "") ? null : rules.baseResumeId };
		},
		save: async (rules: ResumeRules, expected: ResumeRules, landed: (before: ResumeRules) => void = () => {}) => {
			const fate = server.fates.shift() ?? "answered";
			await Promise.resolve();
			if (fate === "never arrived") throw new Error("Offline");
			server.saves++;
			if (json(resumeRulesSchema.parse(expected)) !== json(server.now())) throw new ORPCError("CONFLICT");
			const next = resumeRulesSchema.safeParse(rules);
			if (!next.success || server.trashed.has(rules.baseResumeId ?? "")) throw new ORPCError("BAD_REQUEST");
			const before = server.now();
			server.rules = structuredClone(next.data);
			landed(before);
			await Promise.resolve();
			if (fate === "answer lost") throw new Error("Offline");
		},
	};
	return server;
}
type Server = ReturnType<typeof createServer>;

const settle = async () => {
	for (let turn = 0; turn < 60; turn++) await Promise.resolve();
};

async function open(server: Server, landed?: (before: ResumeRules) => void) {
	const heard = { failed: 0, baseRefused: 0, changedElsewhere: 0 };
	const store = createRulesStore({
		read: server.read,
		save: (rules, expected) => server.save(rules, expected, landed),
		isGone: async (id) => server.trashed.has(id),
		onStored: async () => {},
		onFailed: () => heard.failed++,
		onBaseRefused: () => heard.baseRefused++,
		onChangedElsewhere: () => heard.changedElsewhere++,
	});
	store.refresh(await server.read());
	const rows = (list: RuleList) => present<unknown>(store.get().shown?.[list] ?? []);
	const id = (list: RuleList, index: number) => rows(list)[index]?.id ?? "none";
	const values = (list: RuleList) => rows(list).map((row) => row.value);
	return { store, heard, rows, id, values };
}

describe("the rules store", () => {
	it("sends the whole set with the one it read, and only what was edited is different", async () => {
		const server = createServer({ notes: ["A"], lastPageFill: 0.6 });
		const { store } = await open(server);
		store.add("notes", "B");
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["A", "B"], lastPageFill: 0.6 });
		expect(store.get()).toMatchObject({ saving: false, failed: false, stored: server.rules });
		expect(store.get().unsaved.size).toBe(0);
	});

	it("puts an edit to an unchanged list on top of what was stored since", async () => {
		const server = createServer({ notes: ["A"], approvedWordings: ["W"] });
		const { store, heard, values } = await open(server);
		server.rules = { ...server.rules, approvedWordings: [], earliestRole: "2018-01" };
		store.add("notes", "B");
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["A", "B"], earliestRole: "2018-01" });
		expect(values("approvedWordings")).toEqual([]);
		expect(heard).toEqual({ failed: 0, baseRefused: 0, changedElsewhere: 0 });
	});

	it("never writes a list that changed elsewhere, and keeps showing the edit until the saved list is loaded", async () => {
		const server = createServer({ notes: ["A"] });
		const { store, heard, values } = await open(server);
		server.rules = { ...server.rules, notes: ["X"] };
		store.add("notes", "B");
		await settle();
		store.add("notes", "C");
		store.setSetting("lastPageFill", 0.7, 0.85);
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["X"], lastPageFill: 0.7 });
		expect(values("notes")).toEqual(["A", "B", "C"]);
		expect([...store.get().changedElsewhere]).toEqual(["notes"]);
		expect(heard.changedElsewhere).toBe(1);
		store.discard("notes");
		expect(values("notes")).toEqual(["X"]);
		store.add("notes", "D");
		await settle();
		expect(server.rules.notes).toEqual(["X", "D"]);
	});

	it("takes a save whose answer was lost as done, also when more was edited since", async () => {
		const server = createServer({ notes: ["A"] });
		const { store, heard } = await open(server);
		server.fates = ["answer lost", "never arrived"];
		store.add("notes", "B");
		await settle();
		expect(store.get().failed).toBe(true);
		store.add("notes", "C");
		await settle();
		await store.save();
		expect(server.rules.notes).toEqual(["A", "B", "C"]);
		expect(store.get()).toMatchObject({ failed: false });
		expect(heard).toMatchObject({ failed: 2, changedElsewhere: 0 });
	});

	it("stops saying Not saved once a reload shows the save went through", async () => {
		const server = createServer({ notes: ["A"] });
		const { store } = await open(server);
		server.fates = ["answer lost"];
		store.add("notes", "B");
		await settle();
		expect(store.get().failed).toBe(true);
		store.refresh(await server.read());
		expect(store.get().unsaved.size).toBe(0);
		expect(store.get().failed).toBe(false);
	});

	it("keeps a row's id through its own saves and gives new ones when the list changed elsewhere", async () => {
		const server = createServer({ notes: ["A", "A"], approvedWordings: ["W"] });
		const { store, id, values } = await open(server);
		const [first, second, wording] = [id("notes", 0), id("notes", 1), id("approvedWordings", 0)];
		store.replace("notes", second, "B");
		await settle();
		store.refresh(await server.read());
		expect([id("notes", 0), id("notes", 1)]).toEqual([first, second]);
		server.rules = { ...server.rules, notes: ["B", "A"] };
		store.refresh(await server.read());
		expect(id("approvedWordings", 0)).toBe(wording);
		store.replace("notes", second, "Never");
		store.remove("notes", first);
		store.move("notes", first, id("notes", 0));
		expect(store.restore("notes", first)).toBe("reloaded");
		await settle();
		expect(values("notes")).toEqual(["B", "A"]);
	});

	it("moves a row to the place of another, past removed ones, and Undo still knows where they were", async () => {
		const headline = (words: string) => ({ lane: null, titleContains: words, headline: words });
		const server = createServer({ headlines: ["A", "B", "C", "D"].map(headline) });
		const { store, id } = await open(server);
		const [a, b, c, d] = [0, 1, 2, 3].map((index) => id("headlines", index)) as [string, string, string, string];
		store.remove("headlines", b);
		store.move("headlines", a, c);
		await settle();
		expect(server.rules.headlines.map((entry) => entry.headline)).toEqual(["C", "A", "D"]);
		store.move("headlines", d, c);
		expect(store.restore("headlines", b)).toBe("restored");
		await settle();
		expect(server.rules.headlines.map((entry) => entry.headline)).toEqual(["B", "D", "C", "A"]);
	});

	it("refuses an addition and an Undo that no longer fit", async () => {
		const notes = Array.from({ length: RULE_LIMITS.notes }, (_, index) => `Rule ${index}`);
		const server = createServer({ notes });
		const { store, id } = await open(server);
		expect(store.add("notes", "One more")).toBe(false);
		const removed = id("notes", 3);
		store.remove("notes", removed);
		expect(store.add("notes", "In its place")).toBe(true);
		expect(store.restore("notes", removed)).toBe("full");
		await settle();
		expect(server.rules.notes).toEqual([...notes.filter((note) => note !== "Rule 3"), "In its place"]);
	});

	it("drops only a base resume that went to Trash, and nothing for any other refusal", async () => {
		const server = createServer({ notes: ["A"] });
		const { store, heard } = await open(server);
		server.trashed.add("copy");
		store.setSetting("baseResumeId", "copy", null);
		store.add("notes", "B");
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["A", "B"] });
		expect(store.get()).toMatchObject({ lostBase: "copy", failed: false });
		expect(heard.baseRefused).toBe(1);
		store.setSetting("baseResumeId", "platform", null);
		store.setSetting("lastPageFill", 9, 0.85);
		await settle();
		expect(store.get()).toMatchObject({ failed: true, shown: { baseResumeId: "platform" } });
		expect(heard.baseRefused).toBe(1);
	});

	it("stops, as a failed save, when the server keeps refusing a set that reads the same", async () => {
		const server = createServer({});
		const { store, heard } = await open(server);
		server.save = async () => {
			throw new ORPCError("CONFLICT");
		};
		store.add("notes", "A");
		await settle();
		expect(store.get()).toMatchObject({ failed: true, saving: false });
		expect(heard.failed).toBe(1);
	});
});

// Two screens and an agent on one stored set, in any order. Every new rule gets words of its own, so one can be
// followed from write to write. Two rules start out the same on purpose.
type Lists = "notes" | "headlines";
type Step =
	| { who: 0 | 1; does: "add" | "replace" | "remove" | "undo" | "move"; list: Lists; at: number }
	| { who: 0 | 1; does: "set"; percent: number }
	| { who: 0 | 1; does: "refresh" }
	| { who: 0 | 1; does: "retry" }
	| { who: 0 | 1; does: "load saved" }
	| { who: "agent"; does: "add" | "remove" | "set"; list: Lists; at: number }
	| { does: "wait"; turns: number }
	| { does: "network"; fate: Fate };

const screen = fc.constantFrom<0 | 1>(0, 1);
const list = fc.constantFrom<"notes" | "headlines">("notes", "headlines");
const at = fc.nat(4);
const step: fc.Arbitrary<Step> = fc.oneof(
	{
		weight: 6,
		arbitrary: fc.record({
			who: screen,
			does: fc.constantFrom("add" as const, "replace" as const, "remove" as const, "undo" as const, "move" as const),
			list,
			at,
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			who: screen,
			does: fc.constant("set" as const),
			percent: fc.integer({ min: 50, max: 100 }),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			who: screen,
			does: fc.constantFrom("refresh" as const, "retry" as const, "load saved" as const),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			who: fc.constant("agent" as const),
			does: fc.constantFrom("add" as const, "remove" as const, "set" as const),
			list,
			at,
		}),
	},
	{ weight: 3, arbitrary: fc.record({ does: fc.constant("wait" as const), turns: fc.integer({ min: 1, max: 12 }) }) },
	{
		weight: 2,
		arbitrary: fc.record({
			does: fc.constant("network" as const),
			fate: fc.constantFrom<Fate>("answer lost", "never arrived"),
		}),
	},
);

const wordsOf = (rules: ResumeRules, name: Lists) =>
	rules[name].map((rule) => (typeof rule === "string" ? rule : rule.headline));
/** What's in `list` more often than in `other`. */
const beyond = (list: string[], other: string[]) => {
	const rest = [...other];
	return list.filter((words) => {
		const found = rest.indexOf(words);
		if (found >= 0) rest.splice(found, 1);
		return found < 0;
	});
};

/** What one screen's user did, as the user knows it: the independent account every write is held against. */
const createUser = () => ({
	added: { notes: new Set<string>(), headlines: new Set<string>() },
	dropped: { notes: new Set<string>(), headlines: new Set<string>() },
	moved: { notes: false, headlines: false },
	typed: new Set<number>(),
	seen: new Set<number>(),
});

/** Every way a write went beyond what its user did. */
function overreach(user: ReturnType<typeof createUser>, before: ResumeRules, after: ResumeRules) {
	const problems: string[] = [];
	for (const name of ["notes", "headlines"] as const) {
		const [old, now] = [wordsOf(before, name), wordsOf(after, name)];
		for (const words of beyond(old, now)) if (!user.dropped[name].has(words)) problems.push(`lost ${words}`);
		for (const words of beyond(now, old)) if (!user.added[name].has(words)) problems.push(`put back ${words}`);
		const kept = (list: string[], other: string[]) => list.filter((words) => words !== "Same" && other.includes(words));
		if (!user.moved[name] && json(kept(old, now)) !== json(kept(now, old))) problems.push(`reordered ${name}`);
	}
	if (before.lastPageFill !== after.lastPageFill) {
		if (!user.typed.has(after.lastPageFill)) problems.push(`set ${after.lastPageFill}`);
		if (!user.seen.has(before.lastPageFill)) problems.push(`wrote over ${before.lastPageFill}, never on this screen`);
	}
	const { notes: _notes, headlines: _headlines, lastPageFill: _fill, ...rest } = before;
	expect(after).toMatchObject(rest);
	return problems;
}

describe("two screens and an agent", () => {
	it("no rule is lost or changed unless someone edited it or its list was reported as changed", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), async (steps) => {
				let made = 0;
				const headline = (words: string) => ({ lane: null, titleContains: words, headline: words });
				const server = createServer({
					notes: ["Same", "Same", "Other"],
					headlines: ["Same", "Other"].map(headline),
					wordCaps: [
						{ section: "summary", words: 60 },
						{ section: "Summary", words: 80 },
					],
					approvedWordings: ["Kept"],
				});
				const problems: string[] = [];
				const enter = async () => {
					const user = createUser();
					const page = await open(server, (before) => problems.push(...overreach(user, before, server.rules)));
					const look = () => user.seen.add(page.store.get().shown?.lastPageFill ?? 0);
					look();
					page.store.subscribe(look);
					return { ...page, user, undo: [] as { list: Lists; id: string }[] };
				};
				const screens = [await enter(), await enter()] as const;

				for (const one of steps) {
					if (one.does === "wait") for (let turn = 0; turn < one.turns; turn++) await Promise.resolve();
					else if (one.does === "network") server.fates.push(one.fate);
					else if (one.who === "agent") {
						if (one.does === "set") server.rules.lastPageFill = (50 + one.at) / 100;
						else if (one.does === "remove") server.rules[one.list].splice(one.at, 1);
						else if (one.list === "notes") server.rules.notes.unshift(`Rule ${++made}`);
						else server.rules.headlines.unshift(headline(`Rule ${++made}`));
					} else {
						const { store, user, undo, id, values } = screens[one.who];
						if (one.does === "refresh") store.refresh(server.now());
						else if (one.does === "retry") void store.save();
						else if (one.does === "load saved") for (const key of store.get().changedElsewhere) store.discard(key);
						else if (one.does === "set") {
							user.typed.add(one.percent / 100);
							store.setSetting("lastPageFill", one.percent / 100, store.get().shown?.lastPageFill ?? 0);
						} else {
							const { list: name, at: index } = one;
							const row = id(name, index);
							const value = values(name)[index] as string | { headline: string } | undefined;
							const words = typeof value === "object" ? value.headline : value;
							if (one.does === "add" || one.does === "replace") {
								const next = `Rule ${++made}`;
								user.added[name].add(next);
								if (one.does === "replace" && words) user.dropped[name].add(words);
								const rule = name === "notes" ? next : headline(next);
								if (one.does === "add") store.add(name, rule);
								else store.replace(name, row, rule);
							} else if (one.does === "remove" && words) {
								user.dropped[name].add(words);
								undo.push({ list: name, id: row });
								store.remove(name, row);
								// Undo is how this user may put these words back.
								user.added[name].add(words);
							} else if (one.does === "move") {
								user.moved[name] = true;
								store.move(name, row, id(name, 0));
							} else if (one.does === "undo") {
								const last = undo.findLast((entry) => entry.list === name);
								if (last) store.restore(name, last.id);
							}
						}
					}
				}
				server.fates = [];
				await settle();
				for (const { store } of screens) await store.save();
				await settle();
				expect(problems).toEqual([]);

				// What a screen shows is what's stored, unless it says it isn't.
				for (const { store, values } of screens) {
					store.refresh(await server.read());
					const { unsaved, changedElsewhere, failed, shown } = store.get();
					expect(failed).toBe(false);
					expect([...unsaved].filter((key) => !changedElsewhere.has(key))).toEqual([]);
					for (const key of ["notes", "headlines"] as const)
						if (!changedElsewhere.has(key)) expect(values(key)).toEqual(server.rules[key]);
					if (!changedElsewhere.has("lastPageFill")) expect(shown?.lastPageFill).toBe(server.rules.lastPageFill);
				}
			}),
			{ numRuns: 500 },
		);
	});
});
