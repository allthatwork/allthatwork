import type { NoteOutputs } from "./note";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { composeTargetingNote, readable } from "./note";

// Saved outputs as the steps leave them, for a made-up person and employer.
const outputs = {
	setup: {
		role: "Platform Engineer",
		company: "Fictional Robotics",
		sourceUrl: "https://jobs.example.test/fictional/1",
		posting: { text: "", source: null, savedAt: "2026-12-17T09:00:00.000Z", readAt: "2026-12-18T10:00:00.000Z" },
		card: { foundBy: "A made-up search agent", source: "Made-up board", searchNotes: null, notes: null },
		facts: [
			{ id: "fact-1", text: "Ran a made-up build farm of 400 imaginary machines for a studio." },
			{ id: "fact-2", text: "Cut build time by half." },
			{ id: "fact-3", text: "Moved 40 services to Kubernetes | Nomad." },
		],
	},
	draft: {
		draft: {
			experience: [{ id: "e1", bullets: [{ id: "b1", text: "Ran the farm.", factIds: ["fact-1"] }], roles: [] }],
			projects: [],
		},
		leftOut: { facts: 4, stories: 1 },
		targeting: {
			classification: "intersection",
			classificationWhy: "Platform work with a data side.",
			primaryLane: "Platform",
			secondaryLane: "Data",
			role: "Runs the build farm and its pipelines.",
			centralRequirements: [
				{ requirement: "Build farm at scale", factIds: ["fact-1", "fact-2"], scope: "paid", coverage: "direct" },
				{ requirement: "Kubernetes", factIds: ["fact-3"], scope: "both", coverage: "direct" },
				{ requirement: "Rust | Go", factIds: [], scope: "not-recorded", coverage: "open" },
			],
			requirements: [
				{
					requirement: "Kubernetes",
					origin: "posting",
					knowledge: "supported",
					factIds: ["fact-3"],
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
			leftOff: [{ factId: "fact-2", why: "The farm says it better" }],
			projects: [
				{ name: "Harbor Scheduler", onPage: true, why: "Shows scheduling." },
				{ name: "Tidepool Tracker", onPage: false, why: "Unrelated." },
			],
			gaps: ["Rust isn't in Knowledge."],
			postingConcerns: ["The posting asks for a clearance."],
		},
	},
} as unknown as NoteOutputs;

const unchangedEditor = {
	problems: [],
	findings: [],
	rewrites: [],
	swap: null,
	projects: [],
	requirements: [],
	gaps: [],
	changed: false,
};

describe("composeTargetingNote", () => {
	it("quotes a fact written in Markdown as plain text", () => {
		const text =
			"- **Architected the made-up `farm_queue`** with [Harbor](https://harbor.example.test) for *40* teams.";
		const facts = [{ id: "fact-1", text }, ...outputs.setup.facts.slice(1)];
		const note = composeTargetingNote({ ...outputs, setup: { ...outputs.setup, facts } } as unknown as NoteOutputs);
		expect(note).toContain('**On the page:** "Architected the made-up farm_queue with Harbor for 40…"');
		expect(note).not.toContain('"**');
	});

	describe("the keyword map's Present column", () => {
		const keywords = [
			{ term: "monitoring, logging, and alerting", wording: "monitors and logs", present: true },
			{ term: "alerts", wording: "", present: false },
			{ term: "logging", wording: "", present: false },
			{ term: "monitoring", wording: "monitors", present: true },
		];
		const fit = (page: string, more: object = {}) => ({
			draft: outputs.draft.draft,
			pageText: [page],
			moves: [],
			tries: 0,
			measure: { checks: {} },
			...more,
		});
		const present = (steps: object) => {
			const targeting = { ...outputs.draft.targeting, keywords };
			const note = composeTargetingNote({
				...outputs,
				draft: { ...outputs.draft, targeting },
				...steps,
			} as unknown as NoteOutputs);
			const map = note.slice(note.indexOf("## Keyword map"), note.indexOf("## Selection and fit"));
			return map
				.trim()
				.split("\n")
				.slice(4)
				.map((line) => line.split(" | ").at(-1)?.replace(" |", ""));
		};

		it("says whether the final page has each word, not only what the writer said", () => {
			const before = fit("Ran monitors and logs.");
			expect(present({ fit_draft: before })).toEqual(["in other words", "no", "yes", "yes"]);
			const edited = fit("Ran monitors, logs\nand alerts.");
			expect(present({ fit_draft: before, fit_editor: edited })).toEqual(["yes", "yes", "yes", "yes"]);
			expect(present({ fit_draft: before, fit_editor: edited, fit_triage: before })).toEqual([
				"in other words",
				"no",
				"yes",
				"yes",
			]);
		});

		it("reads triage's page only once round 2 counts, and takes the writer's word before a page is rendered", () => {
			const steps = { fit_editor: fit("Ran monitors and logs."), fit_triage: fit("Alerts.", { candidate: {} }) };
			expect(present(steps)).toEqual(["in other words", "no", "yes", "yes"]);
			const review_2 = { round: 2, reviewOnly: true, reviewers: [] };
			expect(present({ ...steps, review_2 })).toEqual(["in other words", "yes", "no", "in other words"]);
			expect(present({})).toEqual(["yes", "no", "no", "yes"]);
		});
	});

	it("credits each writer step once, including fallback models but not reused fits", () => {
		const by = { model: "answer", fellBackFrom: [{ connection: { model: "original" } }] };
		const fit = { draft: outputs.draft.draft, writtenBy: [by, by], moves: [], tries: 1, measure: { checks: {} } };
		const note = composeTargetingNote({
			...outputs,
			draft: { ...outputs.draft, writtenBy: by },
			fit_draft: fit,
			fit_editor: fit,
			fit_triage: fit,
		} as unknown as NoteOutputs);
		expect(note).toContain(
			"## Written by\n\n- Draft: answer, after original hit its limit\n- Fit draft: answer, after original hit its limit",
		);
		expect(note).not.toContain("- Fit after");
	});
	it("writes the header with the lanes and a line per concern and per check not met, then the sections in order", () => {
		expect(composeTargetingNote(outputs)).toBe(`# Targeting note: Platform Engineer at Fictional Robotics

- **Posting:** https://jobs.example.test/fictional/1
- **Posting saved:** 2026-12-17
- **Source:** Made-up board, found by A made-up search agent
- **Classification:** intersection. Platform work with a data side.
- **Primary lane:** Platform
- **Secondary lane:** Data
- Hey, note this: The posting asks for a clearance.
- Hey, note this: Travel is not met.
- Not checked, because the posting or your preferences don't say: On-call.

## The role

Runs the build farm and its pipelines.

## Three central requirements

| Requirement | Evidence | Scope | Coverage |
| --- | --- | --- | --- |
| Build farm at scale | "Ran a made-up build farm of 400 imaginary…"; "Cut build time by half." | paid | direct |
| Kubernetes | "Moved 40 services to Kubernetes \\| Nomad." | both | direct |
| Rust \\| Go | none | not-recorded | open |

## Requirement table

| Requirement | Origin | In Knowledge | Evidence | Resume wording | On the page |
| --- | --- | --- | --- | --- | --- |
| Kubernetes | posting | supported | "Moved 40 services to Kubernetes \\| Nomad." | Moved 40 services to Kubernetes. | supported |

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

**On the page:** "Ran a made-up build farm of 400 imaginary…"

**Left off:**
- "Cut build time by half.": The farm says it better.
- No reason given: "Moved 40 services to Kubernetes | Nomad."

The step that fits the resume to its length didn't finish, so the resume may hold other facts than these two lists say.

Left out by the AI limits, as the least related to the posting: facts 4, stories 1.

### Projects

- Harbor Scheduler: on the page. Shows scheduling.
- Tidepool Tracker: left off. Unrelated.

## Gaps

- Rust isn't in Knowledge.
`);
	});

	describe("the days in it", () => {
		const savedAs = (posting: { savedAt: string | null; readAt?: string }, timezone?: string) => {
			const setup = { ...outputs.setup, ...(timezone ? { timezone } : {}) };
			const note = composeTargetingNote({
				...outputs,
				setup: { ...setup, posting: { ...setup.posting, ...posting } },
			} as NoteOutputs);
			return /^- \*\*Posting saved:\*\* (.*)$/m.exec(note)?.[1];
		};

		it("are the account's, on either side of midnight UTC, and UTC in a run saved before the timezone was", () => {
			const late = "2026-12-20T22:28:36.835Z";
			expect(savedAs({ savedAt: late }, "Pacific/Auckland")).toBe("2026-12-21");
			expect(savedAs({ savedAt: "2026-12-20T03:00:00.000Z" }, "America/Los_Angeles")).toBe("2026-12-19");
			expect(savedAs({ savedAt: null, readAt: late }, "Pacific/Auckland")).toBe("read 2026-12-21");
			expect(savedAs({ savedAt: late })).toBe("2026-12-20");
			expect(savedAs({ savedAt: null, readAt: late })).toBe("read 2026-12-20");
		});

		it("name the day a limited reviewer's limit ends, and leave the posting's link as it is", () => {
			const link = "https://jobs.example.test/1?at=2026-12-20T22:28:36Z&ref=fact-1";
			const reason = "At its provider limit until 2026-12-20T22:28:36.835Z.";
			const note = composeTargetingNote({
				...outputs,
				setup: { ...outputs.setup, sourceUrl: link, timezone: "Pacific/Auckland" },
				review_1: { round: 1, reviewers: [{ letter: "A", model: "m", status: "limited", reason }] },
			} as unknown as NoteOutputs);
			expect(note).toContain(`- **Posting:** ${link}\n`);
			expect(note).toContain("No review (limited): At its provider limit until 2026-12-21. |");
		});
	});

	it("puts every check the posting doesn't answer on one line, after a line each for the ones not met", () => {
		const check = (name: string, status: string) => ({ check: name, status, note: `About ${name}.` });
		const noteOf = (...preferenceChecks: object[]) =>
			composeTargetingNote({
				...outputs,
				draft: { ...outputs.draft, targeting: { ...outputs.draft.targeting, postingConcerns: [], preferenceChecks } },
			} as NoteOutputs);
		const note = noteOf(
			check("Pay", "unknown"),
			check("Travel", "not-met"),
			check("Office days", "unknown"),
			check("Relocation", "not-met"),
			check("Lane", "met"),
			check("On-call", "unknown"),
		);
		expect(note.slice(note.indexOf("- **Secondary lane:**"), note.indexOf("\n\n## The role"))).toBe(
			[
				"- **Secondary lane:** Data",
				"- Hey, note this: Travel is not met. About Travel.",
				"- Hey, note this: Relocation is not met. About Relocation.",
				"- Not checked, because the posting or your preferences don't say: Pay, Office days, On-call.",
			].join("\n"),
		);
		expect(note).toContain("| Pay | unknown | About Pay. |");
		expect(noteOf(check("Lane", "met"))).not.toContain("Not checked, because");
	});

	it("never says the posting leaves out what it states when only the preference is missing", () => {
		// Two checks as a real local model answered them, for a posting that gives both the rotation and the salary.
		const preferenceChecks = [
			{
				check: "on-call",
				status: "unknown",
				note: "The posting requires on-call one week in six; the person's availability is not recorded.",
			},
			{
				check: "base pay",
				status: "unknown",
				note: "The posting states a base salary range, but no base pay floor is recorded.",
			},
		];
		const note = composeTargetingNote({
			...outputs,
			draft: { ...outputs.draft, targeting: { ...outputs.draft.targeting, preferenceChecks } },
		} as NoteOutputs);
		expect(note).toContain("- Not checked, because the posting or your preferences don't say: on-call, base pay.");
		expect(note).not.toMatch(/not stated in the posting/i);
	});

	it("names facts by their words, never an id or a raw time, in the note of a build with two rounds", () => {
		const id = (n: number) => `01a29570-a73c-7000-8000-00000000000${n}`;
		const facts = [
			{ id: id(1), text: "Ran a made-up build farm of 400 imaginary machines for a studio." },
			{ id: id(2), text: "Wrote C | C++\ntools." },
		];
		const [farm, tools] = ['"Ran a made-up build farm of 400 imaginary\u2026"', '"Wrote C \\| C++ tools."'];
		const { targeting } = outputs.draft;
		const row = { ...targeting.requirements[0], factIds: [id(1), id(9)] };
		const round = {
			reviewers: [{ letter: "A", model: "m", status: "ran", fit: 60, verdict: "no" }],
		};
		const note = composeTargetingNote({
			...outputs,
			setup: { ...outputs.setup, facts, base: { sections: { projects: { items: [] } } } },
			draft: {
				...outputs.draft,
				targeting: {
					...targeting,
					classificationWhy: `Rests on ${id(1)}.`,
					centralRequirements: [{ ...targeting.centralRequirements[0], factIds: [id(1), id(2)] }],
					requirements: [row],
				},
			},
			editor: {
				seen: "text",
				visual: "fail",
				problems: [`page 1: ${id(1)} is cut`],
				findings: [{ rating: "high", bulletId: null, finding: `Repeats ${id(2)}.` }],
				rewrites: [],
				swap: null,
				projects: [],
				requirements: [],
				gaps: [],
				changed: false,
			},
			review_1: { round: 1, ...round },
			triage_1: {
				changed: true,
				findings: [
					{
						finding: `Understates ${id(1)}`,
						letters: ["A"],
						kind: "rule-break",
						done: "fixed",
						why: `Misstated fact on the page (fact ${id(2)})`,
					},
				],
				edits: [{ change: `Now says what (${id(1)}) says.` }],
				dropped: [{ finding: "f2", text: "A rewrite.", reason: `it leaves out ${id(2)}` }],
			},
			review_2: { round: 2, ...round },
		} as unknown as NoteOutputs);

		expect(note).toContain(`Rests on ${farm}.`);
		expect(note).toContain(`| Build farm at scale | ${farm}; ${tools} | paid |`);
		expect(note).toContain(`| supported | ${farm}; a fact no longer listed | Moved 40`);
		expect(note).toContain(`- page 1: ${farm} is cut\n`);
		expect(note).toContain(`|   | Repeats ${tools}. |`);
		expect(note).toContain(
			`| Understates ${farm} | A | rule break | fixed | Misstated fact on the page (fact ${tools}) |`,
		);
		expect(note).toContain(`- "A rewrite." (finding f2): it leaves out ${tools}.\n`);
		expect(note).toContain(`- Now says what (${farm}) says.\n`);
		expect(note).not.toMatch(/01a29570|\dT\d\d:/);
		expect(note.match(/Not checked, because/g)).toHaveLength(1);
	});

	it("cuts the name of a fact written without spaces", () => {
		const facts = [{ id: "f1", text: "架空".repeat(200) }] as NoteOutputs["setup"]["facts"];
		expect(readable("f1", { facts })).toBe(`"${"架空".repeat(50)}\u2026"`);
	});

	it("leaves a text without a known id or a raw time unchanged, whatever it holds", () => {
		const facts = [{ id: "f1", text: "One." }] as NoteOutputs["setup"]["facts"];
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom("f10", "xf1", "f1x", "éf1", " ", "$&", "|", "2026-12-20", "f2", ".")),
				(words) => {
					const text = words.join(" ");
					expect(readable(text, { facts })).toBe(text);
					expect(readable(text, { facts: [] })).toBe(text);
					expect(readable(`${text} f1 ${text}`, { facts })).toBe(`${text} "One." ${text}`);
				},
			),
		);
		// Not a real time: left as it is instead of failing the note.
		expect(readable("2026-13-45T00:00:00Z", { facts })).toBe("2026-13-45T00:00:00Z");
	});

	describe("the line for a short length", () => {
		const fit = (pageCount: number, lengthAccepted?: true) => ({
			draft: outputs.draft.draft,
			moves: [],
			tries: 2,
			measure: { checks: { length: { pageCount, targetPages: 3, lastPageFill: 0.764 } } },
			...(lengthAccepted ? { lengthAccepted } : {}),
		});
		const noteOf = (fits: Record<string, unknown>) =>
			composeTargetingNote({ ...outputs, ...fits } as unknown as NoteOutputs);

		it("is in the header when the latest fit accepted it, with its pages and how full the last one is", () => {
			const note = noteOf({ fit_draft: fit(1, true) });
			expect(note.slice(0, note.indexOf("## The role"))).toContain(
				"\n- **Short of its length:** 1 page for a target of 3, the last page 76% full. No other switched-on fact fits an entry on the page. Add facts in Knowledge and the next build has more to use.\n",
			);
			expect(noteOf({ fit_draft: fit(1, true), fit_editor: fit(2, true) })).toContain("2 pages for a target of 3");
			expect(noteOf({ fit_draft: fit(3), fit_editor: fit(3), fit_triage: fit(2, true) })).toContain(
				"**Short of its length:** 2 pages",
			);
		});

		it("is left out when a later fit reached the length, or the outputs are from before it", () => {
			expect(noteOf({ fit_draft: fit(1, true), fit_editor: fit(3) })).not.toContain("Short of its length");
			expect(noteOf({ fit_draft: fit(1) })).not.toContain("Short of its length");
			expect(noteOf({ fit_editor: fit(1, true), fit_triage: { skipped: "stretch" } })).toContain("Short of its length");
		});
	});

	it("says one page, not one pages, in the page check", () => {
		const length = (pageCount: number) => {
			const checks = { length: { pageCount, targetPages: 2, lastPageFill: 0.93 } };
			const editor = { ...unchangedEditor, seen: "text", visual: "pass" };
			const fit = { draft: outputs.draft.draft, moves: [], tries: 0, measure: { checks } };
			return composeTargetingNote({ ...outputs, fit_draft: fit, editor } as unknown as NoteOutputs);
		};
		expect(length(1)).toContain("**Length:** 1 page for a target of 2, the last page 93% full.");
		expect(length(2)).toContain("**Length:** 2 pages for a target of 2, the last page 93% full.");
	});

	describe("the facts on the page and off it", () => {
		const ids = ["f0", "f1", "f2", "f3", "f4"];
		const many = (count: number) => Array.from({ length: count }, (_, n) => `f${n}`);
		const citing = (factIds: readonly string[]) => ({
			experience: [{ id: "e1", bullets: factIds.map((id) => ({ id, text: id, factIds: [id] })), roles: [] }],
			projects: [],
		});
		const fit = (factIds: readonly string[], values: object = {}) => ({
			draft: citing(factIds),
			moves: [],
			tries: 1,
			measure: { checks: {} },
			...values,
		});
		type Reasons = { factId: string; why: string }[] | string;
		/** The two lists of the note, its fact names turned back into ids. */
		const lists = (steps: object, drafted: readonly string[] = [], leftOff: Reasons = [], known = ids) => {
			const setup = { ...outputs.setup, facts: known.map((id) => ({ id, text: `Made-up fact ${id.slice(1)}.` })) };
			const { targeting } = outputs.draft;
			const draft = { ...outputs.draft, draft: citing(drafted), targeting: { ...targeting, leftOff } };
			const note = composeTargetingNote({ ...outputs, setup, draft, ...steps } as unknown as NoteOutputs);
			const text = note.slice(note.indexOf("**On the page:**"), note.indexOf("\n\nLeft out by the AI limits"));
			return text.replace(/"Made-up fact (\d+)\."/g, "f$1");
		};
		const review = { round: 2, reviewers: [] };

		it("are the final resume's after a fit added two facts and removed one, with reasons only for facts still off", () => {
			const leftOff = ["f2", "f3", "f4"].map((factId) => ({ factId, why: `Why ${factId.slice(1)}` }));
			expect(lists({ fit_draft: fit(["f0", "f2", "f3"]) }, ["f0", "f1"], leftOff)).toBe(
				"**On the page:** f0; f2; f3\n\n**Left off:**\n- f4: Why 4.\n- No reason given: f1",
			);
		});

		it("come from the last step that wrote the copy", () => {
			const editor = { ...unchangedEditor, changed: true, draft: citing(["f2"]) };
			const steps = { fit_draft: fit(["f1"]) };
			const onPage = (values: object) => lists(values, ["f0"]).split("\n")[0];
			expect(onPage({})).toBe("**On the page:** f0");
			expect(onPage(steps)).toBe("**On the page:** f1");
			// The run stopped in fit_editor, which writes the editor's draft first.
			expect(onPage({ ...steps, editor })).toBe("**On the page:** f2");
			const fitted = { ...steps, editor, fit_editor: fit(["f3"]) };
			expect(onPage(fitted)).toBe("**On the page:** f3");
			expect(onPage({ ...fitted, fit_triage: { skipped: "stretch" } })).toBe("**On the page:** f3");
			// Triage's resume reaches the copy once round 2 counts.
			const staged = { ...fitted, fit_triage: fit(["f4"], { candidate: {} }) };
			expect(onPage(staged)).toBe("**On the page:** f3");
			expect(onPage({ ...staged, review_2: review })).toBe("**On the page:** f4");
		});

		it("say so when the fit step that writes the resume didn't finish: its tries moved facts it couldn't save", () => {
			const said = (values: object) => lists(values, ["f0"]).includes("didn't finish");
			const fitted = { fit_draft: fit(["f1"]) };
			for (const changed of [true, false]) {
				const editor = { ...unchangedEditor, changed, draft: citing(["f2"]) };
				expect(said({ ...fitted, editor })).toBe(true);
				expect(said({ ...fitted, editor, fit_editor: fit(["f3"]) })).toBe(false);
			}
			expect(said({})).toBe(true);
			expect(said(fitted)).toBe(false);
		});

		it("leave out the facts of bullets in a section that isn't printed", () => {
			expect(lists({ fit_draft: fit(["f0", "f1"], { printedFacts: ["f0"] }) })).toBe(
				"**On the page:** f0\n\n**Left off:** f1; f2; f3; f4",
			);
		});

		it("read well with every fact on the page, and with none", () => {
			expect(lists({ fit_draft: fit(ids) })).toBe("**On the page:** f0; f1; f2; f3; f4\n\n**Left off:** none");
			expect(lists({ fit_draft: fit([]) })).toBe("**On the page:** none\n\n**Left off:** f0; f1; f2; f3; f4");
		});

		it("are worked out for a run drafted when the writer listed the facts itself, without its outdated text", () => {
			expect(lists({ fit_draft: fit(["f0", "f1"]) }, ["f0"], "Left off facts 1 to 4.")).toBe(
				"**On the page:** f0; f1\n\n**Left off:** f2; f3; f4",
			);
		});

		it("name at most 20 facts without a reason and count the rest, with a reason on another fact or on none", () => {
			const known = many(154);
			const first = many(20).join("; ");
			const steps = { fit_draft: fit([]) };
			expect(lists(steps, [], [], known)).toBe(`**On the page:** none\n\n**Left off:** ${first}; and 134 more`);
			expect(lists(steps, [], "Left off most of them.", known)).toContain(`**Left off:** ${first}; and 134 more`);
			expect(lists(steps, [], [{ factId: "f153", why: "Off topic" }], known)).toContain(
				`**Left off:**\n- f153: Off topic.\n- No reason given: ${first}; and 133 more`,
			);
			expect(lists(steps, [], [], many(21))).toContain(`${first}; and 1 more`);
		});

		it("count nothing when exactly 20 facts have no reason", () => {
			expect(lists({ fit_draft: fit([]) }, [], [], many(20))).toBe(
				`**On the page:** none\n\n**Left off:** ${many(20).join("; ")}`,
			);
		});

		it("name the facts a later step took off the page first, so the cap never hides them", () => {
			const known = many(40);
			const others = many(19).join("; ");
			expect(lists({ fit_draft: fit(["f39"]) }, ["f38", "f39"], [], known)).toBe(
				`**On the page:** f39\n\n**Left off:** f38; ${others}; and 19 more`,
			);
		});

		it("never cut the facts on the page or the ones with a reason", () => {
			const known = many(100);
			const leftOff = known.slice(40).map((factId) => ({ factId, why: "Off topic" }));
			const [page, off = ""] = lists({ fit_draft: fit(many(40)) }, [], leftOff, known).split("\n\n");
			expect(page).toBe(`**On the page:** ${many(40).join("; ")}`);
			expect(off.match(/: Off topic\./g)).toHaveLength(60);
			expect(off).not.toContain("more");
		});

		it("put every fact on the side the final resume does, named or counted, whatever the draft and its reasons said", () => {
			const known = many(45);
			const some = fc.subarray(known);
			const reasons = fc.array(
				fc.record({
					factId: fc.constantFrom(...known, "gone"),
					why: fc.constantFrom("", " ", "Older work", "Off topic."),
				}),
				{ maxLength: 10 },
			);
			fc.assert(
				fc.property(some, some, reasons, (drafted, final, leftOff) => {
					const [page = "", off = ""] = lists({ fit_draft: fit(final) }, drafted, leftOff, known).split("\n\n");
					const named = (text: string) => [...text.matchAll(/f\d+/g)].map(([id]) => id);
					expect(named(page)).toEqual(final);
					const offPage = known.filter((id) => !final.includes(id));
					const shown = named(off);
					expect(new Set(shown).size).toBe(shown.length);
					expect(shown.filter((id) => !offPage.includes(id))).toEqual([]);
					const counted = Number(/; and (\d+) more$/.exec(off)?.[1] ?? 0);
					expect(shown.length + counted).toBe(offPage.length);
					// Facts are counted only once 20 without a reason are named, a fact the draft had never before one it hadn't.
					const explained = [...off.matchAll(/^- (f\d+): /gm)].map(([, id]) => id);
					const plain = shown.filter((id) => !explained.includes(id));
					expect(plain.length).toBeLessThanOrEqual(20);
					if (counted) expect(plain).toHaveLength(20);
					if (offPage.some((id) => drafted.includes(id) && !shown.includes(id)))
						expect(plain.filter((id) => !drafted.includes(id))).toEqual([]);
				}),
				{ numRuns: 300 },
			);
		});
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
			"- **Posting:** pasted into the application\n- **Posting saved:** read 2026-12-18\n- **Classification:**",
		);
		expect(note).not.toMatch(/Secondary lane|Hey, note this|Not stated|Left out by the AI limits/);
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

		expect(note).toContain(
			'| Kubernetes | posting | supported | "Moved 40 services to Kubernetes \\| Nomad." | Moved 40 services to Kubernetes. | partial |',
		);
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

	describe("the AI-writing pass", () => {
		const clean = { score: 0, label: "clean" };
		const text = (values: Record<string, unknown> = {}) => ({
			id: "b1",
			text: "Ran the made-up farm.",
			before: clean,
			after: clean,
			flagged: false,
			changed: false,
			left: null,
			refusal: null,
			...values,
		});
		const some = (score: number) => ({ score, label: "some patterns" });
		const draftWith = (writing: unknown) => ({ ...outputs.draft, writing });
		const editor = {
			seen: "text",
			visual: "pass",
			problems: [],
			findings: [],
			rewrites: [],
			swap: null,
			projects: [],
			requirements: [],
			gaps: [],
			changed: true,
			draft: outputs.draft.draft,
		};
		const section = (values: Record<string, unknown>) => {
			const note = composeTargetingNote({ ...outputs, ...values } as unknown as NoteOutputs);
			return note.slice(note.indexOf("## AI-writing pass"));
		};

		it("comes after the editor pass, a line per step with the texts left as written under it", () => {
			const writing = {
				error: null,
				texts: [
					text({ before: some(40), after: some(10), flagged: true, changed: true }),
					text({
						before: some(20),
						after: some(20),
						flagged: true,
						text: "Utilized it.",
						refusal: "the fix changed a number",
					}),
					text({ before: some(17.4), after: some(17.4), flagged: true, text: "Sold Robust.", left: "It is\n a name." }),
				],
			};
			const fit = { moves: [], tries: 1, measure: { checks: {} }, draft: { experience: [], projects: [] } };
			const scored = {
				error: null,
				texts: [text({ before: some(20), after: some(20), flagged: true, left: "scored" })],
			};
			const note = composeTargetingNote({
				...outputs,
				draft: draftWith(writing),
				editor: { ...editor, writing: { error: null, texts: [text()] } },
				fit_editor: { ...fit, writing: scored },
				triage_1: {
					changed: true,
					findings: [],
					edits: [],
					dropped: [],
					writing: { texts: [], error: "the check broke" },
				},
				fit_triage: { ...fit, tries: 2, writing: scored },
			} as unknown as NoteOutputs);
			expect(note.slice(note.indexOf("**Project swap:**"))).toBe(
				[
					"**Project swap:** none.",
					"",
					"## AI-writing pass",
					"",
					"- Draft: 3 texts read, 3 flagged, 1 rewritten. Highest score 40 before, 20 after.",
					'- Left as written: "Utilized it." (the fix changed a number).',
					'- Left as written: "Sold Robust." (It is a name).',
					"- Editor: 1 text read, 0 flagged, 0 rewritten. Highest score 0 before, 0 after.",
					"- Fit after editing: 1 text read, 1 flagged, 0 rewritten. Highest score 20 before, 20 after.",
					'- Left as written: "Ran the made-up farm." (scored).',
					"- Triage: the pass could not run (the check broke).",
					"- Fit after triage: 1 text read, 1 flagged, 0 rewritten. Highest score 20 before, 20 after.",
					'- Left as written: "Ran the made-up farm." (scored).',
					"",
				].join("\n"),
			);
		});

		it("says a pass couldn't run, and why", () => {
			expect(section({ draft: draftWith({ texts: [text()], error: "the AI didn't finish in time" }) })).toBe(
				"## AI-writing pass\n\n- Draft: the pass could not run (the AI didn't finish in time).\n",
			);
		});

		it("doesn't repeat fit_editor's scores when triage changed nothing and handed its output on", () => {
			const fit = {
				moves: [],
				tries: 1,
				measure: { checks: {} },
				draft: { experience: [], projects: [] },
				writing: { error: null, texts: [text()] },
			};
			const lines = section({ editor, fit_editor: fit, fit_triage: structuredClone(fit) });
			expect(lines.match(/^- /gm)).toHaveLength(1);
			expect(lines).toContain("- Fit after editing:");
		});

		it("is left out when no step ran one, as in a run from before it", () => {
			expect(composeTargetingNote({ ...outputs, editor } as unknown as NoteOutputs)).not.toContain("AI-writing");
		});
	});

	describe("the support check", () => {
		const by = (model: string) => ({ model, connection: { model }, fellBackFrom: [] });
		const support = (values: Record<string, unknown> = {}) => ({
			checked: 1,
			unchecked: 0,
			checkedBy: [by("reader")],
			rewritten: [],
			leftOff: [],
			dropped: [],
			error: null,
			...values,
		});
		const fit = (values: Record<string, unknown> = {}) => ({
			moves: [],
			tries: 1,
			measure: { checks: {} },
			draft: { experience: [], projects: [] },
			...values,
		});
		const editor = {
			seen: "text",
			visual: "pass",
			problems: [],
			findings: [],
			rewrites: [],
			swap: null,
			projects: [],
			requirements: [],
			gaps: [],
			changed: true,
			draft: outputs.draft.draft,
		};
		const triage = { changed: true, findings: [], edits: [], dropped: [] };
		const noteOf = (values: Record<string, unknown>) =>
			composeTargetingNote({ ...outputs, ...values } as unknown as NoteOutputs);
		const draftWith = (values?: Record<string, unknown>) => ({ ...outputs.draft, support: support(values) });
		const lost = { text: "Shipped Quasar.", why: "Quasar is a competitor's" };

		it("comes after the gaps, a line per step, with a gap line per bullet left off and who checked", () => {
			const note = noteOf({
				draft: draftWith({ checked: 18, rewritten: [{}, {}], leftOff: [lost] }),
				fit_draft: fit({ support: support({ checked: 2, dropped: [lost] }) }),
				editor: { ...editor, support: support({ checked: 3 }) },
				fit_editor: fit({ tries: 2, support: support() }),
				triage_1: { ...triage, support: support({ dropped: [lost] }) },
				fit_triage: fit({ tries: 3, support: support({ checkedBy: [by("reader"), by("second")] }) }),
			});
			expect(note).toContain(
				[
					"## Gaps",
					"",
					"- Rust isn't in Knowledge.",
					"- Left off, its facts don't support it: \"Shipped Quasar.\" (Quasar is a competitor's)",
					"",
					"## Support check",
					"",
					"- Draft: 18 sentences checked, 2 rewritten, 1 left off.",
					"- Fit draft: 2 sentences checked, 1 dropped.",
					"- Editor: 3 sentences checked, 0 dropped.",
					"- Fit after editing: 1 sentence checked, 0 dropped.",
					"- Triage: 1 sentence checked, 1 dropped.",
					"- Fit after triage: 1 sentence checked, 0 dropped.",
					"",
					"## Page check",
				].join("\n"),
			);
			expect(note).toContain("## Written by\n\n- Support check: reader, second\n");
			// Only a bullet that came off the resume is a gap: a dropped change left the earlier bullet there.
			expect(note.match(/Left off, its facts/g)).toHaveLength(1);
		});

		it.each([
			["rules", 'the build uses the one your resume rules fix, "Engineer".'],
			["base", 'the build uses the base resume\'s, "Engineer".'],
			["title", 'the build uses a job title from the base resume, "Engineer".'],
			["none", "it is empty, because the build can't use a headline or a job title of the base resume."],
		])("says after the steps that the headline was replaced, by what (%s) and why, checked or not", (from, says) => {
			const headline = {
				was: "Studio head",
				why: "No role has\nthat title.",
				now: from === "none" ? "" : "Engineer",
				from,
			};
			const line = `- Headline replaced: ${says} The draft's, "Studio head", was refused: No role has that title.`;
			expect(noteOf({ draft: draftWith({ headline }), editor: { ...editor, support: support() } })).toContain(
				`0 left off.\n- Editor: 1 sentence checked, 0 dropped.\n${line}\n`,
			);
			const error = "the AI provider is at its limit";
			expect(noteOf({ draft: draftWith({ headline, checked: 0, unchecked: 3, checkedBy: [], error }) })).toContain(
				`- Draft: the sentences were not checked against their facts (${error}).\n${line}`,
			);
			// The gate refuses line breaks, so the refused text can hold some: they start no heading here.
			expect(noteOf({ draft: draftWith({ headline: { ...headline, was: "Studio\n\n## head " } }) })).toContain(
				`${says} The draft's, "Studio ## head", was refused`,
			);
			expect(noteOf({ draft: draftWith({ headline: { ...headline, was: "" } }) })).toContain(
				`${says} No role has that title.`,
			);
		});

		it("says after the headline that the summary is the base resume's, on one line and why", () => {
			const summary = { was: "Runs\n\na studio. ", why: "No role\nsays that." };
			const headline = { was: "Studio head", why: "No such role", now: "Engineer", from: "base" };
			const line = `- Summary replaced: the base resume's. The draft's, "Runs a studio.", was refused: No role says that.`;
			expect(noteOf({ draft: draftWith({ summary }) })).toContain(`0 left off.\n${line}\n`);
			expect(noteOf({ draft: draftWith({ headline, summary }) })).toContain(`was refused: No such role.\n${line}\n`);
			expect(noteOf({ draft: draftWith({}) })).not.toContain("Summary replaced");
		});

		it("lists the left off bullets under Gaps when the draft named no gap", () => {
			const targeting = { ...outputs.draft.targeting, gaps: [] };
			expect(noteOf({ draft: { ...draftWith({ leftOff: [lost] }), targeting } })).toContain(
				"## Gaps\n\n- Left off, its facts don't support it:",
			);
		});

		it("says nothing of whose model checked, also for a build saved when it did", () => {
			const own = { checkedBy: [by("writer")], independent: false };
			expect(noteOf({ draft: draftWith(own) })).not.toMatch(/independent/i);
		});

		it("says which step's sentences weren't checked and why, all of them or some", () => {
			const error = "the AI provider is at its limit";
			const note = noteOf({
				draft: draftWith({ checked: 0, unchecked: 5, checkedBy: [], error }),
				fit_draft: fit({ support: support({ checked: 2, unchecked: 1, error }) }),
			});
			expect(note).toContain(
				`- Draft: the sentences were not checked against their facts (${error}).\n- Fit draft: 2 sentences checked, 0 dropped. 1 more not checked against their facts (${error}).`,
			);
		});

		it("doesn't repeat a fit step's line when a later fit handed its output on", () => {
			const same = fit({ support: support() });
			const note = noteOf({
				draft: draftWith(),
				fit_draft: same,
				editor,
				fit_editor: structuredClone(same),
				triage_1: triage,
				fit_triage: structuredClone(same),
			});
			expect(note.match(/sentences? checked/g)).toHaveLength(2);
		});

		it("is left out when no step ran one, as in a run from before it", () => {
			const note = noteOf({ editor, fit_draft: fit(), fit_editor: fit({ tries: 2 }), triage_1: triage });
			expect(note).not.toMatch(/support check|its facts/i);
		});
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

	it("adds the reviews last: a row per reviewer, why one didn't answer, and not whose model a review ran on", () => {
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
		expect(note).toMatch(/## Gaps\n\n- Rust isn't in Knowledge\.\n\n## Reviews \(round 1\)\n/);
		expect(note).toContain(
			[
				"## Reviews (round 1)",
				"",
				"| Reviewer | Model | Fit | Interview |",
				"| --- | --- | --- | --- |",
				"| A | vendor/made-up-w | 72% | yes |",
				"| B | made-up-b |   | No review (failed): no fit or verdict |",
				"| C | made-up-c | 61% | maybe |",
				"",
			].join("\n"),
		);
		// Row A is as a build from before saved it.
		expect(note).not.toMatch(/independent/i);
	});

	it("says per reviewer how it saw the pages, and leaves the column out of a round sent no images", () => {
		const reviewer = (letter: string, extra: object) => ({
			letter,
			model: `made-up-${letter}`,
			answeredModel: `made-up-${letter}`,
			status: "ran",
			fit: 70,
			verdict: "yes",
			reason: null,
			independent: true,
			...extra,
		});
		const noteOf = (...reviewers: object[]) =>
			composeTargetingNote({
				...outputs,
				review_1: { round: 1, reviewers },
			} as unknown as NoteOutputs);
		const failed = { status: "failed", reason: "no fit or verdict", answeredModel: null };
		expect(
			noteOf(
				reviewer("A", { seenImages: true }),
				reviewer("B", { seenImages: false }),
				// Answered before the update, or while the pages couldn't be drawn: it got the text.
				reviewer("C", {}),
				reviewer("D", { ...failed, seenImages: true }),
			),
		).toContain(
			[
				"| Reviewer | Model | Fit | Interview | Pages |",
				"| --- | --- | --- | --- | --- |",
				"| A | made-up-A | 70% | yes | seen as images |",
				"| B | made-up-B | 70% | yes | read as text |",
				"| C | made-up-C | 70% | yes | read as text |",
				"| D | made-up-D |   | No review (failed): no fit or verdict |   |",
			].join("\n"),
		);
		const older = noteOf(reviewer("A", {}), reviewer("D", failed));
		expect(older).toContain("| Reviewer | Model | Fit | Interview |\n");
		expect(older).not.toMatch(/Pages \||read as text|seen as images/);
	});

	describe("the form's answers", () => {
		const answers = (values: Record<string, unknown> = {}) => ({
			ats: "greenhouse",
			fields: 12,
			answers: [
				{ id: "a1", question: "Why\n us?", answer: "The secret answer text.", factIds: ["fact-2", "gone"] },
				{ id: "a2", question: `Long ${"q".repeat(300)}`, answer: "Yes", factIds: [] },
			],
			left: [
				{ question: "Phone", why: "your contact details" },
				{ question: "Do you need sponsorship?", why: "No fact says so." },
			],
			writtenBy: [
				{
					connection: { id: "w", label: "W", model: "model-w" },
					model: "model-w",
					fellBackFrom: [],
				},
			],
			reason: null,
			...values,
		});
		const noteOf = (value: unknown) => composeTargetingNote({ ...outputs, answers: value } as unknown as NoteOutputs);

		it("are counted in the header and listed with their facts, then what is left and why, never their text", () => {
			const note = noteOf(answers());
			expect(note).toContain(
				"found by A made-up search agent\n- **Form:** 12 fields, 2 answers drafted for the Apply tab. Left for you: 2.\n- **Classification:**",
			);
			expect(note.slice(note.indexOf("## Application answers"), note.indexOf("## Requirement table"))).toContain(
				[
					"## Application answers",
					"",
					'- "Why us?" (facts: "Cut build time by half."; a fact no longer listed)',
					`- "Long ${"q".repeat(195)}\u2026" (facts: none)`,
					"",
					"An answer you already had for the same question was kept.",
					"",
					"**Left for you:**",
					'- "Phone": your contact details.',
					'- "Do you need sponsorship?": No fact says so.',
				].join("\n"),
			);
			expect(note).toContain("- Application answers: model-w");
			expect(note).not.toContain("secret answer");
		});

		it.each([
			[
				answers({ ats: null, fields: 0, answers: [], left: [], reason: "this site's form can't be read" }),
				"this site's form can't be read",
			],
			[{ skipped: "the application was already submitted" }, "the application was already submitted"],
		])("say in the header why there are none, with no section", (value, why) => {
			const note = noteOf(value);
			expect(note).toContain(`- **Form:** no answers drafted: ${why}.\n`);
			expect(note).not.toContain("## Application answers");
		});

		it("are in the AI-writing pass by question, not by text", () => {
			const score = { score: 20, label: "some patterns" };
			const text = { id: "a1", text: "The secret answer text.", before: score, after: score, flagged: true };
			const note = noteOf(
				answers({
					writing: { error: null, texts: [{ ...text, changed: false, left: null, refusal: "it lost a number" }] },
				}),
			);
			expect(note).toContain(
				[
					"- Application answers: 1 text read, 1 flagged, 0 rewritten. Highest score 20 before, 20 after.",
					'- Left as written: the answer to "Why us?" (it lost a number).',
				].join("\n"),
			);
			expect(note).not.toContain("secret answer");
		});

		it("change nothing in the note of a build from before the step", () => {
			expect(noteOf(undefined)).toBe(composeTargetingNote(outputs));
			expect(noteOf(null)).toBe(composeTargetingNote(outputs));
		});
	});

	describe("after round 1", () => {
		const round = (n: number, reviewOnly: boolean) => ({
			round: n,
			reviewOnly,
			independent: true,
			reviewers: [
				{ letter: "A", model: "made-up-a", answeredModel: "made-up-a", status: "ran", fit: 64, verdict: "maybe" },
				{ letter: "B", model: "made-up-b", answeredModel: "made-up-b", status: "ran", fit: 70, verdict: "yes" },
			],
		});
		const finding = (id: string, values: Record<string, unknown>) => ({
			id,
			finding: `Made-up finding ${id}.`,
			letters: ["A"],
			kind: "one-reviewer",
			done: "one-reviewer",
			why: "Only A said so.",
			...values,
		});

		it("lists triage's findings with what was done and why, the edits not applied, the changes and round 2", () => {
			const note = composeTargetingNote({
				...outputs,
				review_1: round(1, false),
				triage_1: {
					round: 1,
					changed: true,
					findings: [
						finding("f1", {
							letters: ["A", "B"],
							kind: "shared",
							done: "fixed",
							why: "Both read the result as vague.",
						}),
						finding("f2", { done: "one-reviewer", why: "No edit: raised on one model only, and not a rule break." }),
						finding("f3", { letters: [], kind: "rule-break", done: "padding", why: "No fact names the made-up tool." }),
						finding("f4", { done: "no-edit", why: "No edit: the reply named none for it." }),
					],
					edits: [
						{ finding: "f1", bulletId: "b1", text: "New text.", factIds: ["f1"], change: "Named the result (A, B)." },
					],
					dropped: [
						{
							finding: "f2",
							bulletId: "b2",
							text: "A made-up rewrite.",
							factIds: ["f2"],
							change: "Reworded.",
							reason: "raised on one model only, and not a rule break",
						},
					],
				},
				review_2: round(2, true),
			} as unknown as NoteOutputs);
			expect(note).toContain(
				[
					"| Finding | Raised by | Kind | Done | Why |",
					"| --- | --- | --- | --- | --- |",
					"| Made-up finding f1. | A, B | shared | fixed | Both read the result as vague. |",
					"| Made-up finding f2. | A | one reviewer | one reviewer only | No edit: raised on one model only, and not a rule break. |",
					"| Made-up finding f3. | none | rule break | rejected as padding | No fact names the made-up tool. |",
					"| Made-up finding f4. | A | one reviewer | not edited | No edit: the reply named none for it. |",
					"",
					"**Edits not applied:**",
					'- "A made-up rewrite." (finding f2): raised on one model only, and not a rule break.',
					"",
					"**Changed after review:**",
					"- Named the result (A, B).",
					"",
					"## Reviews (round 2)",
					"",
					"Review only: nothing triages this round.",
				].join("\n"),
			);
			expect(note).toMatch(
				/\| B \| made-up-b \| 70% \| yes \|\n\n\*\*Why the reviews stopped:\*\* round 2 reviewed the changed resume\.\n\n\*\*Worth asking the recruiter:/,
			);
		});

		it("says round 1's triage changed nothing, and stops there", () => {
			const note = composeTargetingNote({
				...outputs,
				review_1: round(1, false),
				triage_1: { round: 1, changed: false, findings: [finding("f1", {})], edits: [], dropped: [] },
				review_2: { skipped: "round 1's triage changed nothing" },
			} as unknown as NoteOutputs);
			expect(note).toContain(
				"**Changed after review:** nothing.\n\n**Why the reviews stopped:** round 1's triage changed nothing.\n",
			);
			expect(note).not.toContain("## Reviews (round 2)");
		});

		it("counts this build's rounds from 1, whatever the saved rows' numbers are", () => {
			const noteOf = (first: number, second: unknown) =>
				composeTargetingNote({ ...outputs, review_1: round(first, false), review_2: second } as unknown as NoteOutputs);
			expect(noteOf(5, round(6, true))).toBe(noteOf(1, round(2, true)));
			const unchanged = (n: number) => ({ skipped: `round ${n}'s triage changed nothing` });
			expect(noteOf(5, unchanged(5))).toBe(noteOf(1, unchanged(1)));
			expect(noteOf(5, unchanged(5))).toContain("**Why the reviews stopped:** round 1's triage changed nothing.");
		});

		it("says a stretch had one review round and nothing changed", () => {
			const skipped = { skipped: "stretch: one review round" };
			const note = composeTargetingNote({
				...outputs,
				review_1: round(1, true),
				triage_1: skipped,
				fit_triage: skipped,
				mechanical_triage: skipped,
				review_2: skipped,
			} as unknown as NoteOutputs);
			expect(note).toContain("Review only: nothing triages this round.");
			expect(note).toContain(
				"**Changed after review:** nothing.\n\n**Why the reviews stopped:** stretch: one review round.\n",
			);
			expect(note).not.toContain("| Finding |");
		});

		it("leaves the reason out until the last review step ran", () => {
			const note = composeTargetingNote({
				...outputs,
				review_1: round(1, false),
				triage_1: { round: 1, changed: true, findings: [], edits: [], dropped: [] },
			} as unknown as NoteOutputs);
			expect(note).toContain("Triage found nothing to sort.");
			expect(note).not.toContain("Why the reviews stopped");
		});
	});
});
