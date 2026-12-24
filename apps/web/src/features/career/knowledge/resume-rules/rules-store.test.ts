import type { RuleKey, RuleList, RulesStore } from "./rules-store";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import { describe, expect, it } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import fc from "fast-check";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { createRulesStore, present, RULE_LIMITS } from "./rules-store";

const DEFAULTS = resumeRulesSchema.parse({});
const KEYS = resumeRulesSchema.keyof().options;
const json = (value: unknown) => JSON.stringify(value);

type Fate = "answered" | "answer lost" | "never arrived";

/** The stored set, replaced as the API replaces it. `step` is where a request waits on its way there and back. */
function createServer(initial: Partial<ResumeRules>, step: () => Promise<void> = () => Promise.resolve()) {
	const server = {
		rules: resumeRulesSchema.parse(initial),
		trashed: new Set<string>(),
		/** What happens to the next requests. */
		fates: [] as Fate[],
		saves: 0,
		/** What a read returns: a base resume in Trash reads as none. */
		now: () => {
			const rules = structuredClone(server.rules);
			return { ...rules, baseResumeId: server.trashed.has(rules.baseResumeId ?? "") ? null : rules.baseResumeId };
		},
		request: async <T>(act: () => T) => {
			const fate = server.fates.shift() ?? "answered";
			await step();
			if (fate === "never arrived") throw new Error("Offline");
			let answer: () => T;
			try {
				const result = act();
				answer = () => result;
			} catch (error) {
				answer = () => {
					throw error;
				};
			}
			await step();
			if (fate === "answer lost") throw new Error("Offline");
			return answer();
		},
		read: () => server.request(server.now),
		save: (rules: ResumeRules, expected: ResumeRules, landed: () => void = () => {}) =>
			server.request(() => {
				server.saves++;
				if (json(resumeRulesSchema.parse(expected)) !== json(server.now())) throw new ORPCError("CONFLICT");
				const next = resumeRulesSchema.safeParse(rules);
				if (!next.success || server.trashed.has(rules.baseResumeId ?? "")) throw new ORPCError("BAD_REQUEST");
				server.rules = structuredClone(next.data);
				landed();
			}),
	};
	return server;
}
type Server = ReturnType<typeof createServer>;

const settle = async (turns = 60) => {
	for (let turn = 0; turn < turns; turn++) await Promise.resolve();
};

async function open(server: Server) {
	const heard = { failed: 0, baseRefused: 0, blocked: 0 };
	const store = createRulesStore({
		read: () => server.read(),
		save: (rules, expected) => server.save(rules, expected),
		isGone: async (id) => server.trashed.has(id),
		onStored: async () => {},
		onFailed: () => heard.failed++,
		onBaseRefused: () => heard.baseRefused++,
		onBlocked: () => heard.blocked++,
	});
	store.refresh(server.now());
	return { store, heard, ...onScreen(store) };
}
/** What a screen shows, as the API would have it, and the rows' ids. */
function onScreen(store: RulesStore) {
	const rows = (list: RuleList) => present<unknown>(store.get().shown?.[list] ?? []);
	const id = (list: RuleList, index: number) => rows(list)[index]?.id ?? "none";
	const values = (list: RuleList) => rows(list).map((row) => row.value);
	return { id, values };
}

describe("the rules store", () => {
	it("sends the whole set with the one it read, and only what was edited is different", async () => {
		const server = createServer({ notes: ["A"], lastPageFill: 0.6 });
		const { store } = await open(server);
		store.add("notes", "B");
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["A", "B"], lastPageFill: 0.6 });
		expect(store.get()).toMatchObject({ saving: false, failed: false, stored: server.rules });
	});

	it("puts an edit to an unchanged list on top of what was stored since", async () => {
		const server = createServer({ notes: ["A"], approvedWordings: ["W"] });
		const { store, heard, values } = await open(server);
		server.rules = { ...server.rules, approvedWordings: [], earliestRole: "2018-01" };
		store.add("notes", "B");
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["A", "B"], earliestRole: "2018-01" });
		expect(values("approvedWordings")).toEqual([]);
		expect(heard).toEqual({ failed: 0, baseRefused: 0, blocked: 0 });
	});

	it("never writes a list that changed elsewhere, and keeps showing the edit until the saved list is loaded", async () => {
		const server = createServer({ notes: ["A"] });
		const { store, values } = await open(server);
		server.rules = { ...server.rules, notes: ["X"] };
		store.add("notes", "B");
		await settle();
		store.add("notes", "C");
		store.setSetting("lastPageFill", 0.7, 0.85);
		await settle();
		expect(server.rules).toEqual({ ...DEFAULTS, notes: ["X"], lastPageFill: 0.7 });
		expect(values("notes")).toEqual(["A", "B", "C"]);
		expect([...store.get().blocked]).toEqual([["notes", null]]);
		store.discard("notes");
		expect(values("notes")).toEqual(["X"]);
		store.add("notes", "D");
		await settle();
		expect(server.rules.notes).toEqual(["X", "D"]);
	});

	it("reads the rules again after a lost answer, before it sends or says anything", async () => {
		const server = createServer({ notes: ["A"] });
		const { store, heard } = await open(server);
		server.fates = ["answer lost", "never arrived"];
		store.add("notes", "B");
		await settle();
		expect(store.get().failed).toBe(true);
		// A background read may be from before the save, so it settles nothing.
		store.refresh({ ...server.now(), notes: ["A"] });
		expect(store.get().failed).toBe(true);
		store.add("notes", "C");
		await settle();
		expect(store.get().failed).toBe(true);
		await store.save();
		expect(server.rules.notes).toEqual(["A", "B", "C"]);
		expect(server.saves).toBe(2);
		expect(store.get()).toMatchObject({ failed: false, stored: server.rules });
		expect(heard).toMatchObject({ failed: 2, blocked: 0 });
	});

	it("finds out that a save went through without sending it again", async () => {
		const server = createServer({ notes: ["A"] });
		const { store } = await open(server);
		server.fates = ["answer lost"];
		store.add("notes", "B");
		await settle();
		await store.save();
		expect(server.saves).toBe(1);
		expect(store.get()).toMatchObject({ failed: false, stored: server.rules });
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
		expect(server.rules).toMatchObject({ baseResumeId: "platform", lastPageFill: 0.85 });
		expect([...store.get().blocked.keys()]).toEqual(["lastPageFill"]);
		expect(store.get()).toMatchObject({ failed: false, shown: { lastPageFill: 9 } });
		expect(heard.baseRefused).toBe(1);
		store.setSetting("lastPageFill", 0.9, 9);
		await settle();
		expect(server.rules.lastPageFill).toBe(0.9);
		expect(store.get().blocked.size).toBe(0);
	});

	it("stops, as a failed save, when the server keeps refusing a set that reads the same", async () => {
		const server = createServer({});
		const { store, heard } = await open(server);
		server.save = async () => {
			server.saves++;
			throw new ORPCError("CONFLICT");
		};
		store.add("notes", "A");
		await settle();
		expect(server.saves).toBe(4);
		expect(store.get()).toMatchObject({ failed: true, saving: false });
		expect(heard.failed).toBe(1);
	});
});

// Two screens and an agent on one stored set, in any order. Requests wait on their way to the server and back until a
// step lets one go on, so anything can happen in between. Each screen has a user who keeps their own account of what
// they did, and every write is held against it.
const LISTS = ["notes", "headlines", "wordCaps"] as const;
type List = (typeof LISTS)[number];
type Step =
	| { who: 0 | 1; does: "add" | "replace" | "remove" | "undo" | "move"; list: List; at: number }
	| { who: 0 | 1; does: "fill"; at: number }
	| { who: 0 | 1; does: "base"; at: number }
	| { who: 0 | 1; does: "refresh" }
	| { who: 0 | 1; does: "retry" }
	| { who: 0 | 1; does: "load saved" }
	| { who: "agent"; does: "add"; list: List; at: number }
	| { who: "agent"; does: "remove"; list: List; at: number }
	| { who: "agent"; does: "put back"; key: RuleKey; at: number }
	| { who: "agent"; does: "fill"; at: number }
	| { who: "agent"; does: "base"; at: number }
	| { who: "agent"; does: "trash"; at: number }
	| { does: "let go"; at: number }
	| { does: "network"; fate: Fate };

const who = fc.constantFrom<0 | 1>(0, 1);
const agent = fc.constant("agent" as const);
const list = fc.constantFrom(...LISTS);
const at = fc.nat(5);
const step: fc.Arbitrary<Step> = fc.oneof(
	{ weight: 9, arbitrary: fc.record({ does: fc.constant("let go" as const), at }) },
	{
		weight: 6,
		arbitrary: fc.record({
			who,
			does: fc.constantFrom("add" as const, "replace" as const, "remove" as const, "undo" as const, "move" as const),
			list,
			at,
		}),
	},
	{ weight: 2, arbitrary: fc.record({ who, does: fc.constantFrom("fill" as const, "base" as const), at }) },
	{
		weight: 3,
		arbitrary: fc.record({
			who,
			does: fc.constantFrom("refresh" as const, "retry" as const, "load saved" as const),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({ who: agent, does: fc.constantFrom("add" as const, "remove" as const), list, at }),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			who: agent,
			does: fc.constant("put back" as const),
			key: fc.constantFrom<RuleKey>(...LISTS, "lastPageFill", "baseResumeId"),
			at,
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			who: agent,
			does: fc.constantFrom("fill" as const, "base" as const, "trash" as const),
			at,
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			does: fc.constant("network" as const),
			fate: fc.constantFrom<Fate>("answer lost", "never arrived"),
		}),
	},
);

/** 9 is a value the server refuses. */
const FILLS = [0.5, 0.6, 0.7, 0.8, 0.9, 9];
const RESUMES = ["one", "two", "three"];
const isList = (key: RuleKey): key is List => LISTS.some((name) => name === key);

/** How many of each rule there are more of in `to` than in `from`; fewer counts below zero. */
function difference(from: readonly unknown[], to: readonly unknown[]) {
	const counts = new Map<string, number>();
	for (const rule of from) counts.set(json(rule), (counts.get(json(rule)) ?? 0) - 1);
	for (const rule of to) counts.set(json(rule), (counts.get(json(rule)) ?? 0) + 1);
	return [...counts].filter(([, count]) => count !== 0);
}

/** One screen, and its user's own account: what they still expect to see stored, and what the server last told them. */
function createUser(server: Server, problems: string[], onChange: () => void) {
	/** Rules put in (above zero) or taken out (below) that no write has brought yet: each one counts once. */
	const owed = { notes: new Map<string, number>(), headlines: new Map(), wordCaps: new Map() } as Record<
		List,
		Map<string, number>
	>;
	const chosen = { lastPageFill: new Set<string>(), baseResumeId: new Set<string>() };
	const moved = new Set<List>();
	/** What is stored as far as this screen can know: its last write that landed, or its last read. */
	let known = server.now();
	let attempt: { from: ResumeRules; sent: ResumeRules; owed: typeof owed; hasLanded: boolean } | null = null;

	const owe = (name: List, rule: string, count: number) => {
		const left = (owed[name].get(rule) ?? 0) + count;
		if (left === 0) owed[name].delete(rule);
		else owed[name].set(rule, left);
	};
	const pay = (name: List, from: ResumeRules, to: ResumeRules, sign: 1 | -1) => {
		for (const [rule, count] of difference(from[name], to[name])) owe(name, rule, -count * sign);
	};

	const landed = () => {
		const now = server.now();
		for (const key of KEYS) {
			if (json(now[key]) === json(known[key])) continue;
			if (key === "lastPageFill" || key === "baseResumeId") {
				if (!chosen[key].has(json(now[key]))) problems.push(`set ${key} to ${json(now[key])}, which nobody chose`);
			} else if (isList(key)) {
				for (const [rule, count] of difference(known[key], now[key])) {
					const expected = attempt?.owed[key].get(rule) ?? 0;
					if (Math.sign(count) !== Math.sign(expected) || Math.abs(count) > Math.abs(expected))
						problems.push(`${count} of ${rule} in ${key}, where its user made it ${expected}`);
				}
				// Rules that say the same can't be told apart, so only the others show an order.
				const isOne = (rules: string[], rule: string) => rules.filter((other) => other === rule).length === 1;
				const only = (rules: string[], others: string[]) =>
					rules.filter((rule) => isOne(rules, rule) && isOne(others, rule));
				const [before, after] = [known[key].map(json), now[key].map(json)];
				if (!moved.has(key) && json(only(before, after)) !== json(only(after, before)))
					problems.push(`reordered ${key}`);
				pay(key, known, now, 1);
			} else problems.push(`changed ${key}, which has no edits here`);
		}
		if (attempt) attempt = { ...attempt, from: known, sent: now, hasLanded: true };
		known = now;
		onChange();
	};

	/** A read answers whether the last save without an answer went through. */
	const learn = (rules: ResumeRules) => {
		for (const name of LISTS) {
			if (attempt && json(attempt.from[name]) !== json(attempt.sent[name])) {
				// Back to how it was: nobody can tell that from a save that never arrived, so it's still to be done.
				if (attempt.hasLanded && json(rules[name]) === json(attempt.from[name]))
					pay(name, attempt.from, attempt.sent, -1);
				if (!attempt.hasLanded && json(rules[name]) === json(attempt.sent[name]))
					pay(name, attempt.from, attempt.sent, 1);
			}
			if (json(rules[name]) === json(screen.values(name))) owed[name].clear();
		}
		attempt = null;
		known = rules;
	};

	const store = createRulesStore({
		read: async () => {
			const rules = await server.read();
			learn(rules);
			return rules;
		},
		save: async (rules, expected) => {
			attempt = { from: known, sent: rules, owed: structuredClone(owed), hasLanded: false };
			try {
				await server.save(rules, expected, landed);
				attempt = null;
			} catch (error) {
				if (error instanceof ORPCError && error.code === "BAD_REQUEST") attempt = null;
				throw error;
			}
		},
		isGone: async (id) => server.trashed.has(id),
		onStored: async () => {},
		onFailed: () => {},
		onBaseRefused: () => {
			const last = [...chosen.baseResumeId].at(-1) ?? "none";
			if (!server.trashed.has(JSON.parse(last) as string)) problems.push(`dropped ${last}, which isn't in Trash`);
		},
		onBlocked: () => {},
	});
	const screen = onScreen(store);
	store.refresh(server.now());

	const removed: { list: List; id: string; rule: string }[] = [];
	return {
		store,
		...screen,
		edit: (does: "add" | "replace" | "remove" | "undo" | "move", name: List, index: number, rule: never) => {
			const id = screen.id(name, index);
			const old = screen.values(name)[index];
			// Noted first: an edit is sent at once.
			if (does === "add") {
				owe(name, json(rule), 1);
				if (!store.add(name, rule)) owe(name, json(rule), -1);
			}
			if (does === "undo") {
				const last = removed.findLastIndex((entry) => entry.list === name);
				const [undone] = last < 0 ? [] : removed.splice(last, 1);
				if (undone) {
					owe(name, undone.rule, 1);
					if (store.restore(name, undone.id) !== "restored") owe(name, undone.rule, -1);
				}
			}
			if (old === undefined) return;
			if (does === "move") {
				moved.add(name);
				store.move(name, id, screen.id(name, 0));
			} else if (does === "replace") {
				owe(name, json(old), -1);
				owe(name, json(rule), 1);
				store.replace(name, id, rule);
			} else if (does === "remove") {
				owe(name, json(old), -1);
				removed.push({ list: name, id, rule: json(old) });
				store.remove(name, id);
			}
		},
		/** Once the user's own edits make a list read as stored, nothing is left to bring, and an Undo after that is new. */
		even: (name: List) => {
			if (json(screen.values(name)) === json(known[name])) owed[name].clear();
		},
		choose: <K extends "lastPageFill" | "baseResumeId">(key: K, value: ResumeRules[K]) => {
			const from = store.get().shown?.[key] as unknown as ResumeRules[K];
			chosen[key].delete(json(value));
			chosen[key].add(json(value));
			store.setSetting(key, value, from);
		},
		refresh: () => {
			const before = store.get();
			const rules = server.now();
			const shown = LISTS.map((name) => json(screen.values(name)));
			store.refresh(rules);
			if (store.get() === before) return;
			for (const [index, name] of LISTS.entries()) if (json(rules[name]) === shown[index]) owed[name].clear();
			known = rules;
		},
		loadSaved: () => {
			for (const key of store.get().blocked.keys()) {
				store.discard(key);
				if (isList(key)) owed[key].clear();
			}
		},
		/** When nothing is on its way and nothing failed, all that isn't reported as not saved must be stored. */
		check: () => {
			const { saving, failed, blocked, shown } = store.get();
			for (const name of LISTS)
				if (owed[name].size > 0 && json(screen.values(name)) === json(known[name]))
					problems.push(`dropped an edit of ${name}`);
			if (saving || failed || !shown) return;
			for (const key of KEYS) {
				const value = isList(key) || Array.isArray(shown[key]) ? screen.values(key as RuleList) : shown[key];
				if (!blocked.has(key) && json(value) !== json(known[key]))
					problems.push(`says Saved with ${key} ${json(value)}, but ${json(known[key])} is stored`);
			}
			// What's on screen is what's stored, so nothing is left to bring.
			for (const key of ["lastPageFill", "baseResumeId"] as const) if (!blocked.has(key)) chosen[key].clear();
			for (const name of LISTS) if (!blocked.has(name)) owed[name].clear();
		},
	};
}

const START: Partial<ResumeRules> = {
	notes: ["Same", "Same", "Other"],
	headlines: ["Same", "Other"].map((headline) => ({ lane: null, titleContains: headline, headline })),
	// Two limits for one section, which this screen can't make itself.
	wordCaps: [
		{ section: "summary", words: 60 },
		{ section: "Summary", words: 80 },
	],
	approvedWordings: ["Kept"],
	earliestRole: "2015-01",
	baseResumeId: "one",
};

async function run(steps: Step[]) {
	const requests: (() => void)[] = [];
	const server = createServer(START, () => new Promise((resolve) => requests.push(resolve)));
	const history = [server.now()];
	const problems: string[] = [];
	let made = 0;
	const create = (name: List) => {
		const words = `Rule ${++made}`;
		if (name === "notes") return words;
		return name === "headlines"
			? { lane: null, titleContains: words, headline: words }
			: { section: "skills", words: made };
	};
	const remember = () => history.push(structuredClone(server.rules));
	const users = [createUser(server, problems, remember), createUser(server, problems, remember)] as const;
	const goOn = async (index: number) => {
		requests.splice(index % Math.max(requests.length, 1), 1)[0]?.();
		await settle(25);
		for (const user of users) user.check();
	};
	const drain = async () => {
		for (let turn = 0; turn < 200 && requests.length > 0; turn++) await goOn(0);
	};

	for (const one of steps) {
		if (one.does === "network") server.fates.push(one.fate);
		else if (one.does === "let go") await goOn(one.at);
		else if (one.who === "agent") {
			if (one.does === "trash") {
				const id = RESUMES[one.at % RESUMES.length] as string;
				if (!server.trashed.delete(id)) server.trashed.add(id);
			} else {
				if (one.does === "add") (server.rules[one.list] as unknown[]).unshift(create(one.list));
				else if (one.does === "remove") server.rules[one.list].splice(one.at, 1);
				else if (one.does === "fill") server.rules.lastPageFill = FILLS[one.at % 5] as number;
				else if (one.does === "base") server.rules.baseResumeId = RESUMES[one.at % RESUMES.length] ?? null;
				else {
					const earlier = history.at(-1 - (one.at % history.length)) as ResumeRules;
					server.rules = { ...server.rules, [one.key]: structuredClone(earlier[one.key]) };
				}
				remember();
			}
		} else {
			const user = users[one.who];
			if (one.does === "refresh") user.refresh();
			else if (one.does === "retry") void user.store.save();
			else if (one.does === "load saved") user.loadSaved();
			else if (one.does === "fill") user.choose("lastPageFill", FILLS[one.at] as number);
			else if (one.does === "base") user.choose("baseResumeId", RESUMES[one.at] ?? null);
			else {
				user.edit(one.does, one.list, one.at, create(one.list) as never);
				user.even(one.list);
			}
			await settle(25);
			for (const each of users) each.check();
		}
	}
	server.fates = [];
	await drain();
	for (const { store } of users)
		for (let turn = 0; turn < 3 && store.get().failed; turn++) {
			void store.save();
			await drain();
		}
	for (const user of users) {
		user.refresh();
		user.check();
		const { failed, saving, blocked } = user.store.get();
		if (failed || saving) problems.push("never finished");
		for (const name of LISTS)
			if (!blocked.has(name) && json(user.values(name)) !== json(server.rules[name]))
				problems.push(`shows another ${name}`);
	}
	return problems;
}

describe("two screens and an agent", () => {
	it("no rule is lost or changed unless someone edited it or its list was reported as changed", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 60, size: "max" }), async (steps) => {
				expect(await run(steps)).toEqual([]);
			}),
			{ numRuns: 10000 },
		);
	}, 30_000);

	it("takes an Undo as a new edit once the screen reads as stored again", async () => {
		const letGo: Step = { does: "let go", at: 0 };
		const steps: Step[] = [
			{ who: 1, does: "add", list: "headlines", at: 0 },
			letGo,
			{ who: 0, does: "add", list: "notes", at: 0 },
			letGo,
			letGo,
			letGo,
			{ does: "network", fate: "answer lost" },
			letGo,
			letGo,
			letGo,
			{ who: "agent", does: "remove", list: "notes", at: 0 },
			letGo,
			{ who: 0, does: "fill", at: 0 },
			letGo,
			letGo,
			{ who: 0, does: "remove", list: "notes", at: 0 },
			{ who: 0, does: "undo", list: "notes", at: 0 },
			{ who: 0, does: "add", list: "notes", at: 0 },
		];
		expect(await run(steps)).toEqual([]);
	});
});
