type DatedFact = {
	id: string;
	text: string;
	createdAt: Date;
	/** Its earlier texts, each with the time it was replaced. */
	revisions: readonly { text: string; at: string }[];
};

/** A fact added since the date, or one that read differently (`was`) on it. */
export type FactChange = { factId: string } & ({ change: "added" } | { change: "changed"; was: string });

/**
 * What changed in Knowledge since a date, from the stored history alone. A fact's text on that date is its earliest
 * revision replaced after it, so a fact corrected and put back hasn't changed. `updatedAt` is never read: moving a fact
 * or switching it on or off moves it. A story keeps no history, so only new ones are known.
 */
export function changedSince(
	facts: readonly DatedFact[],
	stories: readonly { id: string; createdAt: Date }[],
	since: Date,
): { facts: FactChange[]; storyIds: string[] } {
	return {
		facts: facts.flatMap((fact): FactChange[] => {
			if (fact.createdAt > since) return [{ factId: fact.id, change: "added" }];
			const [first] = fact.revisions
				.filter((revision) => new Date(revision.at) > since)
				.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
			return first && first.text !== fact.text ? [{ factId: fact.id, change: "changed", was: first.text }] : [];
		}),
		storyIds: stories.filter((story) => story.createdAt > since).map((story) => story.id),
	};
}
