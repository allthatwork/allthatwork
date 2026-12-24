import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import { ORPCError } from "@orpc/client";
import { isEqual } from "es-toolkit";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";

/** How many of each list the schema takes. */
export const RULE_LIMITS = {
	notes: 100,
	rejectedClaims: 200,
	headlines: 50,
	approvedWordings: 200,
	wordCaps: 30,
} as const;

/** The rules kept as lists, each edited in its own sheet. */
export type RuleList = keyof typeof RULE_LIMITS;
export type RuleItem<K extends RuleList> = ResumeRules[K][number];
/** One setting or one list: what a save compares and reports as a whole. */
export type RuleKey = keyof ResumeRules;
export type RuleSetting = Exclude<RuleKey, RuleList>;

/** A rule on screen. Its id is given when its list loads, and it's the only way to point at it. */
export type Row<T> = {
	readonly id: string;
	readonly value: T;
	/** Kept in its place, for Undo. */ readonly removed?: true;
};
type Shown = { readonly [K in RuleKey]: K extends RuleList ? readonly Row<RuleItem<K>>[] : ResumeRules[K] };

type RulesState = {
	/** The set as last read or written: what a save says it expects. Undefined until it has loaded. */
	stored: ResumeRules | undefined;
	shown: Shown | undefined;
	/** What was edited here and isn't stored yet. */
	unsaved: ReadonlySet<RuleKey>;
	/** The unsaved ones that changed somewhere else too: never written, and shown until the saved version is loaded. */
	changedElsewhere: ReadonlySet<RuleKey>;
	/** A base resume that reads as none since this page showed it: it went to Trash or was deleted. */
	lostBase: string | null;
	saving: boolean;
	failed: boolean;
	savedAt: number | null;
};

type RulesApi = {
	read: () => Promise<ResumeRules>;
	save: (rules: ResumeRules, expected: ResumeRules) => Promise<unknown>;
	/** Whether a resume the server refused can't be the base any more. */
	isGone: (resumeId: string) => Promise<boolean>;
	onStored: (rules: ResumeRules) => Promise<unknown>;
	onFailed: (error: unknown) => void;
	onBaseRefused: () => void;
	/** Something edited here changed somewhere else, so it isn't written. */
	onChangedElsewhere: () => void;
};

const KEYS = resumeRulesSchema.keyof().options;
const isList = (key: RuleKey): key is RuleList => key in RULE_LIMITS;
const refusedWith = (error: unknown, code: string) => error instanceof ORPCError && error.code === code;

let lastId = 0;
const show = (rules: ResumeRules, key: RuleKey) =>
	isList(key) ? rules[key].map((value) => ({ id: `rule-${++lastId}`, value })) : rules[key];
/** The rows on screen, without the removed ones. */
export const present = <T>(rows: readonly Row<T>[]) => rows.filter((row) => !row.removed);
/** What's on screen for a setting or list, as the API has it. */
const valueOf = (shown: Shown, key: RuleKey) =>
	isList(key) ? present<unknown>(shown[key]).map((row) => row.value) : shown[key];

export type RulesStore = ReturnType<typeof createRulesStore>;

/**
 * The resume rules on one screen. The API replaces the whole set, so every save says which set it was made from and the
 * server refuses it when that isn't the stored one any more. Then the stored set is loaded: an edit whose own setting or
 * list is still as it was goes on top of it, and any other edit isn't written.
 */
export function createRulesStore(api: RulesApi) {
	let state: RulesState = {
		stored: undefined,
		shown: undefined,
		unsaved: new Set(),
		changedElsewhere: new Set(),
		lostBase: null,
		saving: false,
		failed: false,
		savedAt: null,
	};
	const listeners = new Set<() => void>();
	const writable = () => [...state.unsaved].filter((key) => !state.changedElsewhere.has(key));
	const set = (patch: Partial<RulesState>) => {
		state = { ...state, ...patch };
		// A reload can show that the failed save went through after all.
		if (state.failed && writable().length === 0) state = { ...state, failed: false };
		for (const listener of listeners) listener();
	};
	/** Sets sent without an answer: finding one's value stored means that save went through. */
	let unanswered: ResumeRules[] = [];

	/** Takes over what is stored now, keeping what was edited here on screen. */
	const load = (stored: ResumeRules) => {
		const before = state.stored;
		const shown: Record<string, unknown> = { ...state.shown };
		const unsaved = new Set(state.unsaved);
		const changedElsewhere = new Set(state.changedElsewhere);
		for (const key of KEYS) {
			const unchanged = before && isEqual(before[key], stored[key]);
			if (!state.shown || !unsaved.has(key)) {
				if (!unchanged) shown[key] = show(stored, key);
			} else if (isEqual(valueOf(state.shown, key), stored[key])) {
				unsaved.delete(key);
				changedElsewhere.delete(key);
			} else if (!unchanged && !unanswered.some((sent) => isEqual(sent[key], stored[key]))) changedElsewhere.add(key);
		}
		const lostBase = before?.baseResumeId && !stored.baseResumeId ? before.baseResumeId : state.lostBase;
		const more = changedElsewhere.size > state.changedElsewhere.size;
		set({ stored, shown: shown as Shown, unsaved, changedElsewhere, lostBase });
		if (more) api.onChangedElsewhere();
	};

	const without = (keys: ReadonlySet<RuleKey>, key: RuleKey) => new Set([...keys].filter((other) => other !== key));
	/** Drops this screen's version of a setting or list and shows the stored one. */
	const discard = (key: RuleKey) => {
		if (!state.stored || !state.shown) return;
		set({
			shown: { ...state.shown, [key]: show(state.stored, key) },
			unsaved: without(state.unsaved, key),
			changedElsewhere: without(state.changedElsewhere, key),
		});
	};

	const write = async () => {
		const { stored: expected, shown } = state;
		if (!expected || !shown) return;
		const keys = writable();
		const rules: ResumeRules = { ...expected, ...Object.fromEntries(keys.map((key) => [key, valueOf(shown, key)])) };
		if (!isEqual(rules, expected)) {
			unanswered.push(rules);
			try {
				await api.save(rules, expected);
			} catch (error) {
				if (refusedWith(error, "CONFLICT")) {
					const current = await api.read();
					// Refused for a set that reads the same: trying again would never end.
					if (isEqual(current, expected)) throw error;
					load(current);
					unanswered = [];
					return;
				}
				const base = keys.includes("baseResumeId") ? rules.baseResumeId : null;
				if (!refusedWith(error, "BAD_REQUEST") || !base || !(await api.isGone(base))) throw error;
				unanswered.pop();
				discard("baseResumeId");
				set({ lostBase: base });
				return api.onBaseRefused();
			}
			unanswered = [];
		}
		// What was edited again during the save is still unsaved.
		const now = state.shown ?? shown;
		const done = keys.filter((key) => isEqual(valueOf(now, key), rules[key]));
		set({ stored: rules, unsaved: new Set([...state.unsaved].filter((key) => !done.includes(key))) });
		await api.onStored(rules);
	};

	const save = async () => {
		if (state.saving || writable().length === 0) return;
		set({ saving: true, failed: false });
		try {
			while (writable().length > 0) await write();
			set({ saving: false, savedAt: Date.now() });
		} catch (error) {
			set({ saving: false, failed: true });
			api.onFailed(error);
		}
	};

	const edit = (key: RuleKey, value: unknown) => {
		if (!state.shown) return;
		set({ shown: { ...state.shown, [key]: value }, unsaved: new Set([...state.unsaved, key]) });
		void save();
	};
	const rowsOf = <K extends RuleList>(list: K) => (state.shown?.[list] ?? []) as readonly Row<RuleItem<K>>[];
	const has = (list: RuleList, id: string) => present<unknown>(rowsOf(list)).some((row) => row.id === id);
	const isFull = (list: RuleList) => present<unknown>(rowsOf(list)).length >= RULE_LIMITS[list];
	const swap = (list: RuleList, next: Row<unknown>) =>
		edit(
			list,
			rowsOf(list).map((row): Row<unknown> => (row.id === next.id ? next : row)),
		);

	return {
		get: () => state,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		/** Whether a page still shows these rules, and so says itself what isn't saved. */
		isWatched: () => listeners.size > 0,
		save,
		discard,
		/** A fresh copy from a background read. A save under way brings its own. */
		refresh: (stored: ResumeRules) => {
			if (!state.saving) load(stored);
		},
		/** Sets a setting that read as `from` when the user started: one that changed since isn't written over. */
		setSetting: <K extends RuleSetting>(key: K, value: ResumeRules[K], from: ResumeRules[K]) => {
			const now = state.shown?.[key];
			if (now === undefined || Object.is(value, from) || Object.is(value, now)) return;
			if (!Object.is(now, from)) set({ changedElsewhere: new Set([...state.changedElsewhere, key]) });
			if (key === "baseResumeId") set({ lostBase: null });
			edit(key, value);
		},
		/** False when the list is full. */
		add: <K extends RuleList>(list: K, value: RuleItem<K>) => {
			if (isFull(list)) return false;
			edit(list, [...rowsOf(list), { id: `rule-${++lastId}`, value }]);
			return true;
		},
		replace: <K extends RuleList>(list: K, id: string, value: RuleItem<K>) => {
			if (has(list, id)) swap(list, { id, value });
		},
		remove: (list: RuleList, id: string) => {
			const row = present<unknown>(rowsOf(list)).find((entry) => entry.id === id);
			if (row) swap(list, { ...row, removed: true });
		},
		/** Undo of a removal, which only works while the list it came from is still on screen and has room. */
		restore: (list: RuleList, id: string): "restored" | "full" | "reloaded" => {
			const row = rowsOf(list).find((entry) => entry.id === id);
			if (!row) return "reloaded";
			if (isFull(list)) return "full";
			swap(list, { id, value: row.value });
			return "restored";
		},
		/** Puts a row in the place of another one. */
		move: (list: RuleList, id: string, to: string) => {
			if (id === to || !has(list, id) || !has(list, to)) return;
			const rows = [...rowsOf(list)];
			const place = (wanted: string) => rows.findIndex((row) => row.id === wanted);
			const target = place(to);
			edit(list, rows.toSpliced(place(id), 1).toSpliced(target, 0, ...rows.filter((row) => row.id === id)));
		},
	};
}
