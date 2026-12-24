import { expect, it } from "vite-plus/test";
import { fixture } from "../../test-build";
import { noticeText } from "../career/notices";
import { deliveryError, finish } from "./finish";

it("prepares a repeatable summary with skipped reasons and fallback credits before the detail", () => {
	const { setup, draftStep } = fixture(3);
	const skipped = { skipped: "stretch: one review round" };
	const inputs = {
		setup,
		draft: { ...draftStep, writtenBy: { model: "writer", fellBackFrom: [{ connection: { model: "first choice" } }] } },
		review_1: {
			round: 1,
			reviewOnly: true,
			reviewers: [
				{
					letter: "A",
					model: "one",
					answeredModel: "writer",
					status: "ran",
					fit: 62,
					verdict: "maybe",
					reason: null,
					independent: true,
				},
				{
					letter: "B",
					model: "two",
					answeredModel: null,
					status: "limited",
					fit: null,
					verdict: null,
					reason: "At its limit.",
					independent: true,
				},
			],
		},
		triage_1: skipped,
		review_2: skipped,
	};
	const { output } = finish(inputs);
	expect(finish(structuredClone(inputs)).output).toEqual(output);
	expect(output.targetingReviews).toEqual([
		{
			round: 1,
			reviewer: "A",
			model: "writer",
			status: "ran",
			fit: 62,
			verdict: "maybe",
			reason: null,
			independent: true,
		},
		{
			round: 1,
			reviewer: "B",
			model: "two",
			status: "skipped",
			fit: null,
			verdict: "",
			reason: "At its limit.",
			independent: true,
		},
	]);
	const summary = output.targetingNotes.split("## The role")[0];
	for (const text of [
		"Classification",
		"Primary lane",
		"## Reviews (round 1)",
		"At its limit.",
		"Changed after review",
		"## Written by",
		"Draft: writer, after first choice hit its limit",
		"Worth asking the recruiter",
	])
		expect(summary).toContain(text);
	expect(output.targetingNotes).not.toMatch(/independent/i);
});

it("writes the note of a run saved before the AI-writing pass and the support check without a word about either", () => {
	const { setup, draftStep, draft, long } = fixture(3);
	const by = draftStep.writtenBy;
	const fit = (tries: number) => ({
		draft,
		measure: { checks: { length: { pageCount: 2, targetPages: 2, lastPageFill: 0.9 } } },
		moves: [],
		tries,
		writtenBy: tries ? [by] : [],
	});
	const checks = {
		ats: { score: 91, counts: { warning: 1 }, ignored: 0 },
		jobMatch: { total: 8, matched: 5, coverage: 0.625 },
		gaps: ["kafka"],
		lexicalMisses: [],
	};
	const review = (round: number, reviewOnly: boolean) => ({
		round,
		reviewOnly,
		reviewers: [
			{
				letter: "A",
				model: "one",
				answeredModel: "one",
				status: "ran",
				fit: 64,
				verdict: "maybe",
				reason: null,
				independent: true,
			},
		],
	});
	// "leveraged" would be flagged today: a step that ran before the pass says nothing about it.
	const text = "Made-up result 0: leveraged a queue.";
	const inputs = {
		setup,
		// The writer listed the facts itself then, before the fit steps moved any.
		draft: { ...draftStep, targeting: { ...draftStep.targeting, leftOff: "The mentoring." } },
		fit_draft: fit(0),
		mechanical_draft: checks,
		editor: {
			seen: "text",
			visual: "pass",
			problems: [],
			findings: [{ rating: "high", bulletId: long[1]?.id, finding: "A duty." }],
			rewrites: [{ bulletId: long[0]?.id, text, factIds: long[0]?.factIds }],
			swap: null,
			projects: [],
			requirements: [],
			gaps: [],
			changed: true,
			writtenBy: by,
		},
		fit_editor: fit(1),
		mechanical_editor: checks,
		review_1: review(1, false),
		triage_1: {
			changed: true,
			findings: [{ id: "f1", finding: "Vague.", letters: [], kind: "rule-break", done: "fixed", why: "It was." }],
			edits: [{ finding: "f1", bulletId: long[0]?.id, text, factIds: [], change: "Named the queue." }],
			dropped: [],
			writtenBy: by,
		},
		fit_triage: fit(2),
		mechanical_triage: checks,
		review_2: review(2, true),
	};
	const { output } = finish(inputs);
	expect(output.targetingNotes).toMatchInlineSnapshot(`
		"# Targeting note: Gameplay Engineer at Fictional Arcade

		- **Posting:** https://jobs.example.test/fictional-arcade/1
		- **Posting saved:** read 2026-12-18
		- **Classification:** core-fit. Gameplay systems are the role.
		- **Primary lane:** Gameplay

		## Reviews (round 1)

		| Reviewer | Model | Fit | Interview |
		| --- | --- | --- | --- |
		| A | one | 64% | maybe |

		| Finding | Raised by | Kind | Done | Why |
		| --- | --- | --- | --- | --- |
		| Vague. | none | rule break | fixed | It was. |

		**Changed after review:**
		- Named the queue.

		## Reviews (round 2)

		Review only: nothing triages this round.

		| Reviewer | Model | Fit | Interview |
		| --- | --- | --- | --- |
		| A | one | 64% | maybe |

		**Why the reviews stopped:** round 2 reviewed the changed resume.

		## Written by

		- Draft: model-w
		- Editor: model-w
		- Fit after editing: model-w
		- Triage: model-w
		- Fit after triage: model-w

		**Worth asking the recruiter:** nothing for now.

		## The role

		Builds combat systems.

		## Three central requirements

		| Requirement | Evidence | Scope | Coverage |
		| --- | --- | --- | --- |

		## Requirement table

		| Requirement | Origin | In Knowledge | Evidence | Resume wording | On the page |
		| --- | --- | --- | --- | --- | --- |
		| Combat systems | posting | supported | "Architected and implemented core combat system including hit…" | combat system | partial |

		| Preference check | Status | Note |
		| --- | --- | --- |

		## Keyword map

		| Posting term | Resume wording | Present |
		| --- | --- | --- |

		## Selection and fit

		**On the page:** "Lead gameplay programmer on an unannounced AAA action-adventure…"; "Architected and implemented core combat system including hit…"; "Developed custom editor tools in C++ that reduced…"; "Optimized rendering pipeline and gameplay systems to maintain…"; "Collaborated with designers and QA to resolve gameplay…"; "Made-up result 0: rebuilt the fictional asset pipeline…"; "Made-up result 1: rebuilt the fictional asset pipeline…"; "Made-up result 2: rebuilt the fictional asset pipeline…"; "Solo developer for a narrative-driven 2D platformer built…"; "Created and maintain an open-source dialogue system for…"; "Regular participant in Ludum Dare and Global Game…"

		**Left off:** "Mentored two made-up junior developers through their first…"; "Built Harbor Tiles, a made-up level editor plugin,…"

		### Projects

		- Echoes of the Void (Indie Game): on the page. Made-up reason.
		- Open Source: Unity Dialogue Framework: on the page. Made-up reason.
		- Game Jam Participation: on the page. Made-up reason.

		## Gaps

		None.

		## Mechanical checks

		- ATS checks: score 91 (0 errors, 1 warning, 0 notes).
		- Job match: 5 of 8 posting terms (63% weighted).
		- Real gaps (not on the page): kafka.
		- Lexical misses (on the page, the matcher missed them): none.

		## Page check

		**The pages were read as text.** Result: pass.

		**Length:** 2 pages for a target of 2, the last page 90% full.

		**Fit of the draft:** 0 bullets removed and 0 added in 0 tries.
		**Fit after the editor:** 0 bullets removed and 0 added in 1 try.
		**Fit after triage:** 0 bullets removed and 0 added in 2 tries.

		## Editor pass

		| Rating | Bullet | Finding |
		| --- | --- | --- |
		| high | Made-up result 1: rebuilt the fictional asset pipeline for a made-up studio so that every nightly build of the imaginary game finished before the morning standup, with the importer, the cooker, the packager and the uploader each rewritten to stream their work instead of waiting for the step before it to finish. | A duty. |

		**Rewrites:**
		- "Made-up result 0: rebuilt the fictional asset pipeline for a made-up studio so that every nightly build of the imaginary game finished before the morning standup, with the importer, the cooker, the packager and the uploader each rewritten to stream their work instead of waiting for the step before it to finish." now reads "Made-up result 0: leveraged a queue."

		**Project swap:** none.
		"
	`);
	const saved = new Map<string, unknown>([...Object.entries(inputs), ["finish", structuredClone(output)]]);
	expect(deliveryError(saved, { targetingReviews: [], targetingNotes: null })).toBeNull();
});

it("delivers a finished run whose note is in an older wording, but not with other reviews", () => {
	const { setup, draftStep } = fixture(3);
	const row = { letter: "A", model: "one", answeredModel: "one", status: "ran", fit: 64, verdict: "no", reason: null };
	const skipped = { skipped: "stretch: one review round" };
	const deliver = (timezone: string | undefined, change: object, leftOff: unknown = [], older: object = {}) => {
		const inputs = {
			setup: { ...setup, timezone, ...older },
			draft: { ...draftStep, targeting: { ...draftStep.targeting, leftOff } },
			review_1: { round: 1, reviewOnly: true, reviewers: [{ ...row, independent: true }] },
			triage_1: skipped,
			review_2: skipped,
		};
		const saved = { ...inputs, finish: { ...finish(inputs).output, ...change } };
		return deliveryError(new Map(Object.entries(saved)), { targetingReviews: [], targetingNotes: null });
	};
	const refused = "The saved package no longer matches its reviews.";
	const old = { targetingNotes: "- **Posting saved:** read 2026-12-18T10:00:00.000Z\n| Combat systems | f-2 |" };
	expect(deliver(undefined, old)).toBeNull();
	expect(deliver(undefined, { ...old, targetingReviews: [] })).toBe(refused);
	expect(deliver(undefined, { ...old, targetingPrimaryLane: "Tools" })).toBe(refused);
	expect(deliver("UTC", {})).toBeNull();
	expect(deliver("UTC", old)).toBe(refused);
	// So can a run drafted when the writer listed the facts itself.
	expect(deliver("UTC", old, "The mentoring.")).toBeNull();
	expect(deliver("UTC", { ...old, targetingReviews: [] }, "The mentoring.")).toBe(refused);
	// And one set up when a note still called a review by the writer's model not independent.
	const lineup = { ...setup.lineup, fallbackSkipsOwnReview: true };
	const labelled = { targetingNotes: "The review was not independent: reviewer A ran the writer's model." };
	expect(deliver("UTC", labelled, [], { lineup })).toBeNull();
	expect(deliver("UTC", { ...labelled, targetingReviews: [] }, [], { lineup })).toBe(refused);
	expect(deliver("UTC", labelled)).toBe(refused);
	// So can a run set up when the note still quoted facts with their Markdown.
	expect(deliver("UTC", old, [], { projectOrder: undefined })).toBeNull();
	expect(deliver("UTC", { ...old, targetingReviews: [] }, [], { projectOrder: undefined })).toBe(refused);
});

it("counts the note's rounds from 1 on a job with four saved rounds, and the rows on from them", () => {
	const { setup, draftStep } = fixture(3);
	const row = { letter: "A", model: "one", answeredModel: "one", status: "ran", fit: 64, verdict: "no", reason: null };
	const review = (round: number, reviewOnly: boolean) => ({
		round,
		reviewOnly,
		reviewers: [{ ...row, independent: true }],
	});
	const changed = { changed: true, findings: [], edits: [], dropped: [] };
	const earlier = Array.from({ length: 4 }, (_, n) => ({
		round: n + 1,
		reviewer: "A",
		model: "one",
		independent: true,
		status: "ran" as const,
		fit: 60,
		verdict: "no",
		reason: null,
	}));
	const notes = "## Reviews (round 4)";
	const outputs = (triage_1: object, review_2: object) => ({
		setup: { ...setup, timezone: "UTC" },
		draft: draftStep,
		review_1: review(5, false),
		triage_1,
		review_2,
	});
	const unchanged = { skipped: "round 5's triage changed nothing" };
	for (const [inputs, rounds, stopped] of [
		[outputs(changed, review(6, true)), [5, 6], "round 2 reviewed the changed resume"],
		[outputs(unchanged, unchanged), [5], "round 1's triage changed nothing"],
	] as const) {
		const { output } = finish(inputs);
		expect(output.targetingReviews.map((entry) => entry.round)).toEqual(rounds);
		const headings = output.targetingNotes.match(/(?<=^## Reviews \(round )\d+/gm);
		expect(headings).toEqual(rounds.map((_, n) => String(n + 1)));
		expect(output.targetingNotes).toContain(`**Why the reviews stopped:** ${stopped}.`);
		const deliver = (targetingNotes: string) =>
			deliveryError(new Map(Object.entries({ ...inputs, finish: { ...output, targetingNotes } })), {
				targetingReviews: earlier,
				targetingNotes: notes,
			});
		expect(deliver(output.targetingNotes)).toBeNull();
		// A run that finished before the note counted its own rounds, and is only now delivered.
		const before = output.targetingNotes
			.replace("Reviews (round 1)", "Reviews (round 5)")
			.replace("Reviews (round 2)", "Reviews (round 6)")
			.replace("stopped:** round 1", "stopped:** round 5")
			.replace("stopped:** round 2", "stopped:** round 6");
		expect(before).not.toBe(output.targetingNotes);
		expect(deliver(before)).toBeNull();
		expect(deliver(before.replace("round 5", "round 7"))).toBe("The saved package no longer matches its reviews.");
	}
});

it("finishes and delivers a run saved before the page was checked for the keyword map", () => {
	const { setup, draftStep, draft } = fixture(3);
	const row = { letter: "A", model: "one", answeredModel: "one", status: "ran", fit: 64, verdict: "no", reason: null };
	const skipped = { skipped: "round 5's triage changed nothing" };
	const keywords = [{ term: "monitoring, logging, and alerting", wording: "monitors and logs", present: true }];
	const fit = {
		draft,
		pageText: ["Ran made-up monitors and logs."],
		measure: { checks: { length: { pageCount: 2, targetPages: 2, lastPageFill: 0.9 } } },
		moves: [],
		tries: 0,
		writtenBy: [],
	};
	const inputs = {
		setup: { ...setup, timezone: "UTC" },
		draft: { ...draftStep, targeting: { ...draftStep.targeting, keywords } },
		fit_draft: fit,
		// Saved without `unnamed`.
		mechanical_draft: { ats: { error: "a" }, jobMatch: { error: "b" }, gaps: [], lexicalMisses: [] },
		fit_editor: fit,
		review_1: { round: 5, reviewOnly: false, reviewers: [{ ...row, independent: true }] },
		triage_1: skipped,
		review_2: skipped,
	};
	const { output } = finish(inputs);
	const now = "| monitoring, logging, and alerting | monitors and logs | in other words |";
	expect(output.targetingNotes).toContain(now);
	const deliver = (targetingNotes: string, change: object = {}) =>
		deliveryError(new Map(Object.entries({ ...inputs, finish: { ...output, targetingNotes, ...change } })), {
			targetingReviews: [],
			targetingNotes: null,
		});
	expect(deliver(output.targetingNotes)).toBeNull();
	// The note as it was composed then, with the writer's own word, and one from before the rounds were counted too.
	const before = output.targetingNotes.replace(now, now.replace("in other words", "yes"));
	const oldRounds = before.replace("Reviews (round 1)", "Reviews (round 5)").replace("round 1's", "round 5's");
	const refused = "The saved package no longer matches its reviews.";
	for (const note of [before, oldRounds]) {
		expect(deliver(note)).toBeNull();
		expect(deliver(note, { targetingReviews: [] })).toBe(refused);
	}
	expect(deliver(output.targetingNotes.replace(now, now.replace("in other words", "no")))).toBe(refused);
});

it("names the job in both notifications and explains the failure", () => {
	const job = { company: "Fictional Arcade", role: "Engineer" };
	expect(noticeText({ ...job, type: "build-done" })).toEqual({
		title: "Your Fictional Arcade resume package is ready",
		body: "Fictional Arcade · Engineer",
	});
	expect(noticeText({ ...job, type: "build-failed", reason: "Try again." })).toEqual({
		title: "Your Fictional Arcade resume build failed",
		body: "Fictional Arcade · Engineer\nTry again.",
	});
});
