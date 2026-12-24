import type { ResumeRules } from "@reactive-resume/schema/resume-rules";

/** The rules kept as lists, each edited in its own sheet. */
export type RuleList = "notes" | "rejectedClaims" | "headlines" | "approvedWordings" | "wordCaps";
export type RuleItem<K extends RuleList> = ResumeRules[K][number];

/**
 * One edit, written as what it does to a set of rules rather than as the set it leads to. A save applies it to the set
 * stored at that moment, so rules this page hasn't seen yet stay as they are.
 */
export type RulesChange = {
	apply: (rules: ResumeRules) => ResumeRules;
	/** Set by an edit of Start from: the chosen resume, or null for none. A refused save drops only that choice. */
	base?: string | null;
};

export const sameRule = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const onList = <K extends RuleList>(list: K, edit: (items: RuleItem<K>[]) => RuleItem<K>[]): RulesChange => ({
	apply: (rules) => ({ ...rules, [list]: edit(rules[list] as RuleItem<K>[]) }),
});

/** Where the item is now: its old place if it's still there, otherwise the first one like it, or -1. */
const find = <T>(items: T[], item: T, index: number) =>
	sameRule(items[index], item) ? index : items.findIndex((other) => sameRule(other, item));

const section = (item: unknown) =>
	typeof item === "object" && item !== null && "section" in item ? String(item.section).toLowerCase() : null;

/** A section has one limit: whether the two items are limits for the same one. */
const sameSection = (a: unknown, b: unknown) => section(a) !== null && section(a) === section(b);

export const setRules = (patch: Partial<Omit<ResumeRules, RuleList>>): RulesChange => ({
	apply: (rules) => ({ ...rules, ...patch }),
	...(patch.baseResumeId === undefined ? {} : { base: patch.baseResumeId }),
});

/** Adds a new item at the end. A limit takes the place of one set elsewhere for the same section. */
export const addRule = <K extends RuleList>(list: K, item: RuleItem<K>) =>
	onList(list, (items) => [...items.filter((other) => !sameSection(other, item)), item]);

/** Puts a removed item back where it was. A section that got a new limit since keeps the new one. */
export const restoreRule = <K extends RuleList>(list: K, item: RuleItem<K>, index: number) =>
	onList(list, (items) =>
		items.some((other) => sameSection(other, item)) ? items : items.toSpliced(Math.min(index, items.length), 0, item),
	);

/** An item removed elsewhere in the meantime comes back as edited, since the edit is the newer choice. */
export const replaceRule = <K extends RuleList>(list: K, item: RuleItem<K>, index: number, next: RuleItem<K>) =>
	onList(list, (items) => {
		const at = find(items, item, index);
		const edited = at === -1 ? [...items, next] : items.with(at, next);
		return edited.filter((other) => other === next || !sameSection(other, next));
	});

export const removeRule = <K extends RuleList>(list: K, item: RuleItem<K>, index: number) =>
	onList(list, (items) => {
		const at = find(items, item, index);
		return at === -1 ? items : items.toSpliced(at, 1);
	});

/** Puts the items in the given order. Items it doesn't name, added elsewhere, stay after the ones it does. */
export const arrangeRules = <K extends RuleList>(list: K, order: RuleItem<K>[]) =>
	onList(list, (items) => {
		const rest = [...items];
		const arranged = order.flatMap((item) => {
			const at = find(rest, item, -1);
			return at === -1 ? [] : rest.splice(at, 1);
		});
		return [...arranged, ...rest];
	});
