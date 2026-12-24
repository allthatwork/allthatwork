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
	/** Kept in its place, for Undo. */
	readonly removed?: true;
};
type Shown = { readonly [K in RuleKey]: K extends RuleList ? readonly Row<RuleItem<K>>[] : ResumeRules[K] };

type RulesState = {
	/** The set as last read or written: what a save says it expects. Undefined until it has loaded. */
	stored: ResumeRules | undefined;
	shown: Shown | undefined;
	/** The edits that aren't sent: the server's refusal, or null when the same thing changed somewhere else too. */
	blocked: ReadonlyMap<RuleKey, unknown>;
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
	onFailed: (error: unknown) => void;
	onBaseRefused: () => void;
	/** Saving is over and some edits are still blocked. */
	onBlocked: () => void;
};

/** How often in a row a save is made again because the rules changed in between. */
const CONFLICT_RETRIES = 3;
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
 * server refuses it when that isn't the stored one any more. After a refusal or a lost answer the stored set is read
 * again before anything else is sent, or called saved: an edit whose own setting or list is still as it was goes on top
 * of it, and any other edit isn't sent.
 */
export function createRulesStore(api: RulesApi) {
	let state: RulesState = {
		stored: undefined,
		shown: undefined,
		blocked: new Map(),
		lostBase: null,
		saving: false,
		failed: false,
		savedAt: null,
	};
	/** The last set sent, until a read or an answer says what is stored now. */
	let attempt: ResumeRules | null = null;
	/** The sets sent whose answer was lost, while they may still be what's stored, or become it. */
	let unanswered: ResumeRules[] = [];
	const listeners = new Set<() => void>();
	const isEdited = (key: RuleKey) =>
		state.stored !== undefined && state.shown !== undefined && !isEqual(valueOf(state.shown, key), state.stored[key]);
	const waiting = () => KEYS.filter((key) => isEdited(key) && !state.blocked.has(key));
	const isSettled = () => !attempt && unanswered.length === 0;
	const isDone = () => isSettled() && waiting().length === 0;
	const set = (patch: Partial<RulesState>) => {
		state = { ...state, ...patch };
		state.blocked = new Map([...state.blocked].filter(([key]) => isEdited(key)));
		if (isDone()) state.failed = false;
		for (const listener of listeners) listener();
	};

	/** Takes over what is stored now. What was edited here stays on screen, and is still sent if a set of ours is stored. */
	const load = (stored: ResumeRules, ours = unanswered) => {
		const before = state.stored;
		const shown: Record<string, unknown> = { ...state.shown };
		const blocked = new Map(state.blocked);
		let { lostBase } = state;
		for (const key of KEYS) {
			if (before && isEqual(before[key], stored[key])) continue;
			const wasSent = [attempt, ...unanswered].some((sent) => sent && !isEqual(sent[key], before?.[key]));
			if (!wasSent && !isEdited(key)) {
				if (key === "baseResumeId" && before?.[key] && !stored[key]) lostBase = before[key];
				shown[key] = show(stored, key);
			} else if (!ours.some((sent) => isEqual(sent[key], stored[key]))) blocked.set(key, null);
		}
		attempt = null;
		// They were made from the set before, so once another one is stored the server refuses them.
		if (ours !== unanswered || !isEqual(before, stored)) unanswered = [];
		set({ stored, shown: shown as Shown, blocked, lostBase });
	};

	/** Drops this screen's version of a setting or list and shows the stored one. */
	const discard = (key: RuleKey) => {
		const { stored, shown } = state;
		if (!stored || !shown) return;
		// Nor is it written again when a lost save turns out to have changed it.
		unanswered = unanswered.map((sent) => ({ ...sent, [key]: stored[key] }));
		set({ shown: { ...shown, [key]: show(stored, key) } });
	};

	/** Sent on its own, this one was still refused. A newer version on screen gets its own try. */
	const refuse = async (key: RuleKey, sent: ResumeRules, error: unknown) => {
		const base = key === "baseResumeId" ? sent[key] : null;
		const isGone = base !== null && (await api.isGone(base));
		if (!state.shown || !isEqual(valueOf(state.shown, key), sent[key])) return;
		if (!isGone) return set({ blocked: new Map([...state.blocked, [key, error]]) });
		discard(key);
		set({ lostBase: base });
		api.onBaseRefused();
	};

	const write = async () => {
		let conflicts = 0;
		// After a refusal, one at a time: that tells which one the server won't take.
		let most = KEYS.length;
		while (!isDone()) {
			if (attempt) load(await api.read());
			const { stored, shown } = state;
			const keys = waiting().slice(0, most);
			const [key] = keys;
			// With nothing to send, a lost answer is still settled by a save: the server makes it wait for the lost one.
			if (!stored || !shown || (!key && isSettled())) continue;
			const sent: ResumeRules = { ...stored, ...Object.fromEntries(keys.map((one) => [one, valueOf(shown, one)])) };
			attempt = sent;
			try {
				await api.save(sent, stored);
			} catch (error) {
				const isConflict = refusedWith(error, "CONFLICT");
				if (isConflict && conflicts++ < CONFLICT_RETRIES) continue;
				if (!key || !refusedWith(error, "BAD_REQUEST")) {
					if (!isConflict) unanswered.push(sent);
					throw error;
				}
				attempt = null;
				if (keys.length === 1) await refuse(key, sent, error);
				most = 1;
				continue;
			}
			conflicts = 0;
			load(sent, [sent]);
		}
	};
	const save = async () => {
		if (state.saving) return;
		if (!isDone()) {
			set({ saving: true, failed: false });
			try {
				await write();
				set({ saving: false, savedAt: Date.now() });
			} catch (error) {
				set({ saving: false, failed: true });
				api.onFailed(error);
			}
		}
		if (state.blocked.size > 0) api.onBlocked();
	};

	/** An edit made from a value that isn't the one on screen any more is stale: it's shown, but not sent. */
	const edit = (key: RuleKey, value: unknown, isStale = false) => {
		if (!state.shown) return;
		const blocked = new Map(state.blocked);
		if (isStale) blocked.set(key, null);
		// What the server refused gets another try once it's edited.
		else if (blocked.get(key)) blocked.delete(key);
		set({ shown: { ...state.shown, [key]: value }, blocked });
		void save();
	};
	const rowsOf = (list: RuleList): readonly Row<unknown>[] => state.shown?.[list] ?? [];
	const rowOf = (list: RuleList, id: string) => present(rowsOf(list)).find((row) => row.id === id);
	const isFull = (list: RuleList) => present(rowsOf(list)).length >= RULE_LIMITS[list];
	const swap = (list: RuleList, next: Row<unknown>) => {
		const rows = rowsOf(list).map((row) => (row.id === next.id ? next : row));
		edit(list, rows);
	};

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
		/** A fresh copy from a background read. A save that isn't settled reads its own: this one may be from before it. */
		refresh: (stored: ResumeRules) => {
			if (!state.saving && isSettled()) load(stored);
		},
		/** Sets a setting that read as `from` when the user started: one that changed since isn't written over. */
		setSetting: <K extends RuleSetting>(key: K, value: ResumeRules[K], from: ResumeRules[K]) => {
			const now = state.shown?.[key];
			if (now === undefined || Object.is(value, from) || Object.is(value, now)) return;
			if (key === "baseResumeId") set({ lostBase: null });
			edit(key, value, !Object.is(now, from));
		},
		/** False when the list is full. */
		add: <K extends RuleList>(list: K, value: RuleItem<K>) => {
			if (isFull(list)) return false;
			edit(list, [...rowsOf(list), { id: `rule-${++lastId}`, value }]);
			return true;
		},
		replace: <K extends RuleList>(list: K, id: string, value: RuleItem<K>) => {
			if (rowOf(list, id)) swap(list, { id, value });
		},
		remove: (list: RuleList, id: string) => {
			const row = rowOf(list, id);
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
			const rows = rowsOf(list);
			const target = rows.findIndex((row) => row.id === to);
			const moving = rowOf(list, id);
			if (moving && target >= 0) edit(list, rows.filter((row) => row !== moving).toSpliced(target, 0, moving));
		},
	};
}
