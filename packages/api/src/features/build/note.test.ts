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
});
