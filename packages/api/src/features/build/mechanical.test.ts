import type { FitOutput } from "./fit";
import { describe, expect, it, vi } from "vite-plus/test";
import fc from "fast-check";
import { fixture } from "../../test-build";

/** Makes a check throw, for the tests of a check that can't run. */
const broken = vi.hoisted(() => ({ ats: false, match: false }));
vi.mock("@reactive-resume/resume/ats", async (original) => {
	const actual = await original<typeof import("@reactive-resume/resume/ats")>();
	return {
		...actual,
		lintResumeForAts: (...args: Parameters<typeof actual.lintResumeForAts>) => {
			if (broken.ats) throw new Error("A made-up rule broke.");
			return actual.lintResumeForAts(...args);
		},
	};
});
vi.mock("@reactive-resume/resume/ats-pdf", async (original) => {
	const actual = await original<typeof import("@reactive-resume/resume/ats-pdf")>();
	return {
		...actual,
		matchJobDescription: (...args: Parameters<typeof actual.matchJobDescription>) => {
			if (broken.match) throw new Error("A made-up matcher broke.");
			return actual.matchJobDescription(...args);
		},
	};
});

const { mechanical, mechanicalChecks: checks, missingFrom, onPage } = await import("./mechanical");

type Keywords = Parameters<typeof checks>[2];
const mechanicalChecks = (setup: Parameters<typeof checks>[0], fit: FitOutput, keywords: Keywords = []) =>
	checks(setup, fit, keywords);

/** A fit's output for the fixture's draft, with the page text the test says the PDF holds. */
const fitted = (draft: FitOutput["draft"], pageText: string[]) => ({ draft, pageText }) as unknown as FitOutput;

describe("onPage", () => {
	it("finds a term only as a whole term, in any case and across a line break", () => {
		expect(onPage("AI", "We maintain PydanticAI")).toBe(false);
		expect(onPage("AI", "Built AI agents")).toBe(true);
		expect(onPage("go", "Worked at Google")).toBe(false);
		expect(onPage("java", "Wrote JavaScript")).toBe(false);
		expect(onPage("event pipelines", "Kafka event\npipelines")).toBe(true);
		expect(onPage("c++", "Wrote C++ tools")).toBe(true);
		expect(onPage("  ", "anything")).toBe(false);
	});
});

describe("missingFrom", () => {
	it.each([
		["monitoring, logging, and alerting", "Built monitoring and logging.", ["alerting"]],
		["monitoring, logging, and alerting", "Monitored logs and wrote alerts.", []],
		["alerting", "Tuned 40 alerts", []],
		["alerts", "Rebuilt on-call\nalerting.", []],
		["actionable alerts", "Tuned alerts", ["actionable alerts"]],
		["Java", "Wrote JavaScript", ["Java"]],
		["JavaScript", "Wrote Java", ["JavaScript"]],
		["Kubernetes", "Ran K8s clusters", []],
		["Terraform/Ansible", "Wrote Terraform", ["Ansible"]],
		["CI/CD pipelines", "Built a continuous integration pipeline", []],
		["Rust or Go", "Google Rust", ["Go"]],
		["infrastructure as code", "Moved it all to IaC", []],
		["monitoring of services", "Monitored a service", []],
		["policies", "Wrote the policy", []],
		["planning & caching", "Planned two caches", []],
		["VMs", "Moved each VM", []],
		["dashboards (e.g. Grafana), etc.", "Built a dashboard in Grafana", []],
		// However the posting joins them, the joining words aren't asked for.
		["Terraform and/or Ansible", "Wrote Terraform and Ansible.", []],
		["Terraform and/or Ansible", "Wrote Terraform.", ["Ansible"]],
		["Terraform and / or Ansible", "Wrote Terraform and Ansible.", []],
		["Terraform,and Ansible", "Wrote Terraform and Ansible.", []],
		["Terraform (or Ansible)", "Wrote Ansible and Terraform.", []],
		["Terraform (and Ansible)", "Wrote Terraform.", ["Ansible"]],
		["Terraform/ Ansible", "Wrote Terraform.", ["Ansible"]],
		["CI/CD/Ansible", "Wrote Ansible.", ["CI/CD"]],
		["Terraform as well as Ansible", "Wrote Ansible and Terraform.", []],
		["tools such as Terraform", "Wrote Terraform tools.", []],
		["Orlando android", "Moved to Orlando.", ["Orlando android"]],
		// A hyphenated word is there as one word or as separate ones next to each other.
		["post-mortems", "Wrote each post mortem", []],
		["post-mortems", "Wrote each postmortem", []],
		["postmortems", "Wrote each post\u2011mortem", []],
		["load-testing", "Ran load tests", []],
		["load-testing", "Cut the load. Tests ran nightly.", ["load-testing"]],
		["load-testing", "Tested a load", ["load-testing"]],
		// Endings only: another word from the same root is another word, and so is a name that looks like one.
		["reliability", "Built reliable systems", ["reliability"]],
		["observability", "Observed the queue", ["observability"]],
		["containers", "Contained the damage", ["containers"]],
		["React", "Reacted to incidents", ["React"]],
		["HTTPS", "Served HTTP", ["HTTPS"]],
		["US", "Used a queue", ["US"]],
		["on call", "Made tool calls on a queue", ["on call"]],
		["on call", "Shared the on\u2011call rotation", []],
		["on call rotation", "Ran the on-call rotations", []],
		["on-call rotations", "Ran the on call rotation", []],
		["on call rotation", "Made a tool call on each rotation", ["on call rotation"]],
		["on call rotation", "Was on call", ["on call rotation"]],
		["in the cloud", "Put it in the shared cloud", ["in the cloud"]],
		["\u76e3\u8996", "\u793e\u5185\u306e\u76e3\u8996\u57fa\u76e4\u3092\u69cb\u7bc9", []],
	])("%s on a page that says: %s", (term, page, missing) => {
		expect(missingFrom([page])(term)).toEqual(missing);
	});

	it("finds a word and its plural or verb ending either way round", () => {
		const words = fc.constantFrom("alert", "deploy", "monitor", "test", "report");
		const ending = fc.constantFrom("", "s", "ed", "ing");
		fc.assert(
			fc.property(words, ending, ending, (word, asked, said) => {
				expect(missingFrom([`Did ${word}${said}.`])(word + asked)).toEqual([]);
			}),
		);
	});
});

describe("missingFrom, however the posting joins its words", () => {
	const names = ["Terraform", "Ansible", "alerting", "dashboards", "Kafka", "on call", "CI/CD", "post-mortems"];
	const joins = [
		", ",
		",",
		" and ",
		" or ",
		" & ",
		", and ",
		",and ",
		", or ",
		"/",
		" / ",
		"/ ",
		" and/or ",
		" and / or ",
		"; ",
		" (and ",
		" (or ",
	];
	const terms = fc.uniqueArray(fc.constantFrom(...names), { minLength: 2, maxLength: 4 }).chain((picked) =>
		fc.record({
			picked: fc.constant(picked),
			between: fc.array(fc.constantFrom(...joins), { minLength: picked.length - 1, maxLength: picked.length - 1 }),
			left: fc.integer({ min: 0, max: picked.length - 1 }),
		}),
	);
	const joined = (picked: string[], between: string[]) =>
		picked.map((name, i) => name + (between[i] ?? "")).join("") +
		(between.some((join) => join.includes("(")) ? ")" : "");

	it("asks for nothing when the page has every word, and only for the one it lacks", () => {
		fc.assert(
			fc.property(terms, ({ picked, between, left }) => {
				const term = joined(picked, between);
				expect(missingFrom([`Used ${picked.join(". Used ")}.`])(term)).toEqual([]);
				const others = picked.filter((_, i) => i !== left);
				expect(missingFrom([`Used ${others.join(". Used ")}.`])(term)).toEqual([picked[left]]);
			}),
		);
	});
});

describe("the mechanical step", () => {
	it("names the keyword map's terms the writer called present whose words aren't all on the page", () => {
		const { setup, draft, base } = fixture(3);
		const wording = "Watched the made-up queue and its logs";
		const keywords = [
			{ term: "monitoring, logging, and alerting", wording, present: true },
			{ term: "logs", wording: "logs", present: true },
			// The writer already said this one isn't there.
			{ term: "Erlang", wording: "", present: false },
		];
		const fit = fitted(draft, ["Monitored the made-up queue", "and its logs."]);
		expect(mechanicalChecks(setup, fit, keywords).unnamed).toEqual([
			{ term: "monitoring, logging, and alerting", missing: ["alerting"], wording },
		]);
		// A term the person hid on the resume isn't asked for.
		base.metadata.check = { ignored: [], hiddenTerms: ["alerting"] };
		expect(mechanicalChecks(setup, fit, keywords).unnamed).toEqual([]);
	});

	it("reads the keyword map of the saved draft", async () => {
		const { setup, draft, draftStep } = fixture(3);
		draftStep.targeting.keywords = [{ term: "alerting", wording: "pages", present: true }];
		for (const key of ["fit_draft", "fit_editor"] as const)
			expect(
				await mechanical(key)({
					run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
					inputs: { setup, draft: draftStep, [key]: fitted(draft, ["Sent pages."]) },
					input: null,
					signal: new AbortController().signal,
				}),
			).toMatchObject({ output: { unnamed: [{ term: "alerting", missing: ["alerting"], wording: "pages" }] } });
	});

	it("counts a missing term the page has as a lexical miss, and one it doesn't as a gap", () => {
		const { setup, draft } = fixture(3);
		// The posting asks for Kafka event pipelines and build servers; the draft has neither, the page text has the first.
		const result = mechanicalChecks(setup, fitted(draft, ["Wired the made-up KAFKA event\npipelines."]));
		expect(result.lexicalMisses).toEqual(["kafka", "event pipelines"]);
		expect(result.gaps).toContain("build servers");
		expect(result.gaps).not.toContain("kafka");
		expect(result.jobMatch).toMatchObject({ total: expect.any(Number), matched: expect.any(Number) });
		expect(result.ats).toMatchObject({ score: expect.any(Number) });
	});

	it("leaves out the terms hidden on the resume and the findings it ignores, and saves neither", () => {
		const { setup, draft, base } = fixture(3);
		const plain = mechanicalChecks(setup, fitted(draft, [""]));
		if ("error" in plain.ats) throw new Error("The ATS checks didn't run");
		const [ignored] = plain.ats.findings as { key: string }[];
		base.metadata.check = { ignored: ignored ? [ignored.key] : [], hiddenTerms: ["kafka"] };
		expect(plain.gaps).toContain("kafka");
		const before = structuredClone(base);
		const result = mechanicalChecks(setup, fitted(draft, [""]));
		expect(result.gaps).not.toContain("kafka");
		if ("error" in result.ats) throw new Error("The ATS checks didn't run");
		expect(result.ats.ignored).toBe(ignored ? 1 : 0);
		expect(base).toEqual(before);
	});

	it("reads the ignores and hidden terms saved on the copy, as the fit step wrote it", () => {
		const { setup, draft, base } = fixture(3);
		const metadata = structuredClone(base.metadata);
		metadata.check = { ignored: [], hiddenTerms: ["kafka"] };
		const result = mechanicalChecks(setup, { ...fitted(draft, [""]), metadata } as FitOutput);
		expect(result.gaps).not.toContain("kafka");
		expect(mechanicalChecks(setup, fitted(draft, [""])).gaps).toContain("kafka");
	});

	it("never stops the run: a check that throws is recorded, and the step finishes", async () => {
		const { setup, draft, draftStep } = fixture(3);
		broken.ats = true;
		broken.match = true;
		try {
			const result = await mechanical("fit_draft")({
				run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
				inputs: { setup, draft: draftStep, fit_draft: fitted(draft, [""]) },
				input: null,
				signal: new AbortController().signal,
			});
			expect(result).toEqual({
				output: {
					ats: { error: "ATS unavailable." },
					jobMatch: { error: "Job match unavailable." },
					gaps: [],
					lexicalMisses: [],
					unnamed: [],
				},
			});
		} finally {
			broken.ats = false;
			broken.match = false;
		}
	});

	it("finishes with every term missing and errors among the findings, and with an empty posting", () => {
		const { setup, draft, base } = fixture(3);
		base.basics.email = "";
		setup.posting.text = "Fictional Arcade wants Haskell, Erlang, Prolog and COBOL.";
		const result = mechanicalChecks(setup, fitted(draft, [""]));
		expect(result.gaps.length).toBeGreaterThan(0);
		expect(result.lexicalMisses).toEqual([]);
		if ("error" in result.ats) throw new Error("The ATS checks didn't run");
		expect(result.ats.counts.error).toBeGreaterThan(0);

		setup.posting.text = "";
		expect(mechanicalChecks(setup, fitted(draft, [""]))).toMatchObject({ jobMatch: { total: 0 }, gaps: [] });
	});
});
