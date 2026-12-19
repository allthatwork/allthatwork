import type { NoteOutputs } from "./note";
import { describe, expect, it } from "vite-plus/test";
import { composeTargetingNote } from "./note";

// Saved outputs as the steps leave them, for a made-up person and employer.
const outputs = {
	setup: {
		role: "Platform Engineer",
		company: "Fictional Robotics",
		sourceUrl: "https://jobs.example.test/fictional/1",
		posting: { text: "", source: null, savedAt: "2026-12-17T09:00:00.000Z", readAt: "2026-12-18T10:00:00.000Z" },
		card: { foundBy: "A made-up search agent", source: "Made-up board", searchNotes: null, notes: null },
	},
	draft: {
		leftOut: { facts: 4, stories: 1 },
		targeting: {
			classification: "intersection",
			classificationWhy: "Platform work with a data side.",
			primaryLane: "Platform",
			secondaryLane: "Data",
			role: "Runs the build farm and its pipelines.",
			centralRequirements: [
				{ requirement: "Build farm at scale", factIds: ["f1", "f2"], scope: "paid", coverage: "direct" },
				{ requirement: "Kubernetes", factIds: ["f3"], scope: "both", coverage: "direct" },
				{ requirement: "Rust | Go", factIds: [], scope: "not-recorded", coverage: "open" },
			],
			requirements: [
				{
					requirement: "Kubernetes",
					origin: "posting",
					knowledge: "supported",
					factIds: ["f3"],
					wording: "Moved 40 services to Kubernetes.",
					onPage: "supported",
				},
			],
			preferenceChecks: [
				{ check: "On-call", status: "unknown", note: "The posting doesn't say." },
				{ check: "Office days", status: "met", note: "" },
				{ check: "Travel", status: "not-met", note: "" },
			],
			recruiterQuestion: "How is on-call shared?",
			keywords: [{ term: "build farm", wording: "build farm", present: true }],
			onPage: "The build farm work.",
			leftOff: "The book club.",
			projects: [
				{ name: "Harbor Scheduler", onPage: true, why: "Shows scheduling." },
				{ name: "Tidepool Tracker", onPage: false, why: "Unrelated." },
			],
			gaps: ["Rust isn't in Knowledge."],
			postingConcerns: ["The posting asks for a clearance."],
		},
	},
} as unknown as NoteOutputs;

describe("composeTargetingNote", () => {
	it("writes the header with the lanes and a line per concern and per check not met, then the sections in order", () => {
		expect(composeTargetingNote(outputs)).toBe(`# Targeting note: Platform Engineer at Fictional Robotics

- **Posting:** https://jobs.example.test/fictional/1
- **Posting saved:** 2026-12-17T09:00:00.000Z
- **Source:** Made-up board, found by A made-up search agent
- **Classification:** intersection. Platform work with a data side.
- **Primary lane:** Platform
- **Secondary lane:** Data
- Hey, note this: The posting asks for a clearance.
- Hey, note this: On-call is unknown. The posting doesn't say.
- Hey, note this: Travel is not met.

## The role

Runs the build farm and its pipelines.

## Three central requirements

| Requirement | Evidence | Scope | Coverage |
| --- | --- | --- | --- |
| Build farm at scale | f1, f2 | paid | direct |
| Kubernetes | f3 | both | direct |
| Rust \\| Go | none | not-recorded | open |

## Requirement table

| Requirement | Origin | In Knowledge | Evidence | Resume wording | On the page |
| --- | --- | --- | --- | --- | --- |
| Kubernetes | posting | supported | f3 | Moved 40 services to Kubernetes. | supported |

| Preference check | Status | Note |
| --- | --- | --- |
| On-call | unknown | The posting doesn't say. |
| Office days | met |   |
| Travel | not met |   |

**Worth asking the recruiter:** How is on-call shared?

## Keyword map

| Posting term | Resume wording | Present |
| --- | --- | --- |
| build farm | build farm | yes |

## Selection and fit

**On the page:** The build farm work.

**Left off:** The book club.

Left out by the AI limits, as the least related to the posting: facts 4, stories 1.

### Projects

- Harbor Scheduler: on the page. Shows scheduling.
- Tidepool Tracker: left off. Unrelated.

## Gaps

- Rust isn't in Knowledge.
`);
	});

	it("falls back to when setup read a pasted posting, and leaves out what's empty", () => {
		const note = composeTargetingNote({
			setup: {
				...outputs.setup,
				sourceUrl: null,
				posting: { ...outputs.setup.posting, savedAt: null },
				card: { ...outputs.setup.card, source: null, foundBy: null },
			},
			draft: {
				...outputs.draft,
				leftOut: { facts: 0, stories: 0 },
				targeting: {
					...outputs.draft.targeting,
					secondaryLane: null,
					postingConcerns: [],
					preferenceChecks: [],
					projects: [],
					gaps: [],
				},
			},
		} as NoteOutputs);
		expect(note).toContain(
			"- **Posting:** pasted into the application\n- **Posting saved:** read 2026-12-18T10:00:00.000Z\n- **Classification:**",
		);
		expect(note).not.toMatch(/Secondary lane|Hey, note this|Left out by the AI limits/);
		expect(note).toContain("### Projects\n\nNo projects in Knowledge.");
		expect(note).toContain("## Gaps\n\nNone.\n");
	});

	it("adds the mechanical checks, the page check and the editor pass once those steps ran, from the latest fit", () => {
		const length = (pageCount: number, lastPageFill: number) => ({
			checks: { length: { pageCount, targetPages: 2, lastPageFill } },
		});
		const draft = {
			experience: [{ id: "e1", bullets: [{ id: "b1", text: "Ran the made-up farm.", factIds: ["f1"] }], roles: [] }],
			projects: [],
		};
		const note = composeTargetingNote({
			...outputs,
			setup: {
				...outputs.setup,
				base: { sections: { projects: { items: [{ id: "p1", name: "Harbor Scheduler" }] } } },
			},
			fit_draft: { draft, measure: length(3, 0.2), moves: [{ remove: "b2" }, { remove: "b3" }], tries: 1 },
			mechanical_draft: {
				ats: { error: "never shown" },
				jobMatch: { error: "never shown" },
				gaps: [],
				lexicalMisses: [],
			},
			editor: {
				seen: "text",
				visual: "fail",
				problems: ["page 2: the made-up awards sit alone"],
				findings: [{ rating: "high", bulletId: "b1", finding: "A duty, not a result." }],
				rewrites: [{ bulletId: "b1", text: "Ran the made-up farm for 40 teams.", factIds: ["f1"] }],
				swap: { out: "p1", in: { id: "p2", name: "Tidepool Tracker", bullets: [] }, why: "Closer to the posting." },
				projects: [{ name: "Tidepool Tracker", onPage: true, why: "Data work." }],
				requirements: [{ n: 0, onPage: "partial" }],
				gaps: ["How many teams used the farm?"],
				changed: true,
			},
			fit_editor: { draft, measure: length(2, 0.9), moves: [], tries: 1 },
			mechanical_editor: {
				ats: { score: 91, counts: { error: 1, warning: 2, info: 0 }, findings: [], ignored: 1 },
				jobMatch: { total: 8, matched: 5, coverage: 0.625 },
				gaps: ["kafka"],
				lexicalMisses: ["event pipelines"],
			},
		} as unknown as NoteOutputs);

		expect(note).toContain("| Kubernetes | posting | supported | f3 | Moved 40 services to Kubernetes. | partial |");
		expect(note.slice(note.indexOf("## Mechanical checks"))).toBe(`## Mechanical checks

- ATS checks: score 91 (1 error, 2 warnings, 0 notes); 1 the resume ignores left out.
- Job match: 5 of 8 posting terms (63% weighted).
- Real gaps (not on the page): kafka.
- Lexical misses (on the page, the matcher missed them): event pipelines.

## Page check

**The pages were read as text.** Result: fail.

- page 2: the made-up awards sit alone

**Length:** 2 pages for a target of 2, the last page 90% full.

**Fit of the draft:** 2 bullets removed and 0 added in 1 try.
**Fit after the editor:** 0 bullets removed and 0 added in 1 try.

## Editor pass

| Rating | Bullet | Finding |
| --- | --- | --- |
| high | Ran the made-up farm. | A duty, not a result. |

**Rewrites:**
- "Ran the made-up farm." now reads "Ran the made-up farm for 40 teams."

**Project swap:** "Harbor Scheduler" out, "Tidepool Tracker" in. Closer to the posting.

**Projects checked:**
- Tidepool Tracker: on the page. Data work.

**Open questions:**
- How many teams used the farm?
`);
	});

	it("says the pages were seen as images when the editor saw them so, and when a check couldn't run", () => {
		const note = composeTargetingNote({
			...outputs,
			mechanical_draft: {
				ats: { error: "A rule broke." },
				jobMatch: { error: "The matcher broke." },
				gaps: [],
				lexicalMisses: [],
			},
			editor: {
				seen: "images",
				visual: "pass",
				problems: [],
				findings: [],
				rewrites: [],
				swap: null,
				projects: [],
				requirements: [],
				gaps: [],
				changed: false,
			},
		} as unknown as NoteOutputs);
		expect(note).toContain(
			"- ATS checks: could not run (A rule broke.).\n- Job match: could not run (The matcher broke.).",
		);
		expect(note).toContain("**The pages were seen as images.** Result: pass.");
		expect(note).toContain(
			"No findings.\n\n**Rewrites:** none.\n\n**Project swap:** none.\n\nThe editor changed nothing.\n",
		);
	});

	it("gives one fit line when fit_editor kept fit_draft's output: nothing moved after the editor", () => {
		const fit = {
			draft: { experience: [], projects: [] },
			measure: { checks: { length: { pageCount: 2, targetPages: 2, lastPageFill: 0.9 } } },
			moves: [{ remove: "b2" }],
			tries: 1,
		};
		const note = composeTargetingNote({
			...outputs,
			fit_draft: fit,
			fit_editor: fit,
			editor: {
				seen: "text",
				visual: "pass",
				problems: [],
				findings: [],
				rewrites: [],
				swap: null,
				projects: [],
				requirements: [],
				gaps: [],
				changed: false,
			},
		} as unknown as NoteOutputs);
		expect(note).toContain("**Fit of the draft:** 1 bullet removed and 0 added in 1 try.\n\n## Editor pass");
		expect(note).not.toContain("Fit after the editor");
	});

	it("adds the reviews last: a row per reviewer, why one didn't answer, and why the review wasn't independent", () => {
		const reviewer = (letter: string, extra: Record<string, unknown>) => ({
			letter,
			model: `made-up-${letter.toLowerCase()}`,
			answeredModel: null,
			independent: true,
			sameModelAs: null,
			fit: null,
			verdict: null,
			reason: null,
			...extra,
		});
		const note = composeTargetingNote({
			...outputs,
			review_1: {
				round: 2,
				reviewOnly: false,
				sha256: "a".repeat(64),
				quorum: 2,
				independent: false,
				reviewers: [
					reviewer("A", {
						status: "ran",
						answeredModel: "vendor/made-up-w",
						fit: 72,
						verdict: "yes",
						independent: false,
						sameModelAs: { role: "writer" },
					}),
					reviewer("B", { status: "failed", reason: "no fit or verdict" }),
					reviewer("C", { status: "ran", answeredModel: "made-up-c", fit: 61, verdict: "maybe" }),
				],
			},
		} as unknown as NoteOutputs);
		expect(note).toMatch(/## Gaps\n\n- Rust isn't in Knowledge\.\n\n## Reviews \(round 2\)\n/);
		expect(note).toContain(
			[
				"## Reviews (round 2)",
				"",
				"| Reviewer | Model | Fit | Interview |",
				"| --- | --- | --- | --- |",
				"| A | vendor/made-up-w | 72% | yes |",
				"| B | made-up-b |   | No review (failed): no fit or verdict |",
				"| C | made-up-c | 61% | maybe |",
				"",
				"The review was not independent: reviewer A ran the writer's model.",
				"",
			].join("\n"),
		);
	});

	it("says nothing about independence when every reviewer that answered was independent", () => {
		const note = composeTargetingNote({
			...outputs,
			review_1: {
				round: 1,
				independent: true,
				reviewers: [
					{ letter: "A", model: "m", answeredModel: "m", status: "ran", fit: 50, verdict: "no", independent: true },
				],
			},
		} as unknown as NoteOutputs);
		expect(note).toContain("| A | m | 50% | no |\n");
		expect(note).not.toContain("not independent");
	});
});
