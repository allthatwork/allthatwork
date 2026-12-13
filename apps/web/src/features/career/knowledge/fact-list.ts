/** What the Facts split needs from a fact to place it in the list and tell its history. */
type GroupedFact = { group: string | null };
type RevisedFact = {
	text: string;
	category: string;
	revisions: readonly { text: string; at: string; category?: string | undefined }[];
};

export type FactSection<T> = { path: string | null; facts: T[] };

/**
 * The left pane's sections: one per group path that has a fact here, by full path in the locale's order, then the
 * facts without a group. Facts keep the order they came in within each section.
 */
export function groupFacts<T extends GroupedFact>(facts: readonly T[], locale?: string): FactSection<T>[] {
	const byPath = new Map<string, T[]>();
	const loose: T[] = [];
	for (const fact of facts) {
		if (!fact.group) loose.push(fact);
		else byPath.set(fact.group, [...(byPath.get(fact.group) ?? []), fact]);
	}
	const collator = new Intl.Collator(locale);
	const sections: FactSection<T>[] = [...byPath]
		.toSorted(([a], [b]) => collator.compare(a, b))
		.map(([path, rows]) => ({ path, facts: rows }));
	if (loose.length > 0) sections.push({ path: null, facts: loose });
	return sections;
}

export type FactVersion = { text: string; at: string; category: string | undefined; current: boolean };

/**
 * A fact's wording over time, from what is stored. Each revision holds the wording a correction replaced and when it
 * was replaced, so a version dates from the correction that brought it in. The first wording is the original, shown
 * with the source; the history lists the later ones, newest (the current one) first. Never corrected: no history.
 */
export function factHistory(fact: RevisedFact): { original: string; versions: FactVersion[] } {
	const { revisions } = fact;
	const [first] = revisions;
	if (!first) return { original: fact.text, versions: [] };
	const later = revisions.slice(1).map((revision, index) => ({
		text: revision.text,
		at: revisions[index]?.at ?? first.at,
		category: revision.category,
		current: false,
	}));
	const current = { text: fact.text, at: revisions.at(-1)?.at ?? first.at, category: fact.category, current: true };
	return { original: first.text, versions: [...later, current].toReversed() };
}
