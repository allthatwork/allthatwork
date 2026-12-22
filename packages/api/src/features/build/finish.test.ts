import { expect, it } from "vite-plus/test";
import { fixture } from "../../test-build";
import { noticeText } from "../career/notices";
import { deliveryError, finish } from "./finish";

it("prepares a repeatable summary with skipped reasons, independence and fallback credits before the detail", () => {
	const { setup, draftStep } = fixture(3);
	const skipped = { skipped: "stretch: one review round" };
	const inputs = {
		setup,
		draft: { ...draftStep, writtenBy: { model: "writer", fellBackFrom: [{ connection: { model: "first choice" } }] } },
		review_1: {
			round: 1,
			reviewOnly: true,
			independent: false,
			reviewers: [
				{
					letter: "A",
					model: "one",
					answeredModel: "writer",
					status: "ran",
					fit: 62,
					verdict: "maybe",
					reason: null,
					independent: false,
					sameModelAs: { role: "writer" },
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
			independent: false,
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
		"not independent",
		"At its limit.",
		"Changed after review",
		"## Written by",
		"Draft: writer, after first choice hit its limit",
		"Worth asking the recruiter",
	])
		expect(summary).toContain(text);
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
		independent: true,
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
		draft: draftStep,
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

		**On the page:** The combat work.

		**Left off:** Nothing.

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

it("delivers a finished run whose note is in the wording from before the timezone was saved, but not with other reviews", () => {
	const { setup, draftStep } = fixture(3);
	const row = { letter: "A", model: "one", answeredModel: "one", status: "ran", fit: 64, verdict: "no", reason: null };
	const skipped = { skipped: "stretch: one review round" };
	const deliver = (timezone: string | undefined, change: object) => {
		const inputs = {
			setup: { ...setup, timezone },
			draft: draftStep,
			review_1: { round: 1, reviewOnly: true, independent: true, reviewers: [{ ...row, independent: true }] },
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
