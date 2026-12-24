import type { Draft } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { describe, expect, it } from "vite-plus/test";
import { draftSchema } from "@reactive-resume/schema/build";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { claimGate, fixedHeadline, requiredTitleLines } from "./claim-gate";

// Made-up people, employers and rules only.
const website = { url: "", label: "", inlineLink: false };
const base: ResumeData = {
	...structuredClone(sampleResumeData),
	basics: { ...sampleResumeData.basics, name: "Robin Example", headline: "Engineer", location: "Lakeside 90210" },
};
base.sections.experience.items = [
	{
		id: "e-north",
		hidden: false,
		company: "Northwind Robotics",
		position: "Platform Engineer",
		location: "Harbor City",
		period: "Mar 2021 - Present",
		dates: { start: "2021-03", end: null, present: true },
		website: { ...website, url: "https://northwind.example.test" },
		description: "<ul><li><p>Old bullet.</p></li></ul>",
		roles: [],
	},
	{
		id: "e-freight",
		hidden: false,
		company: "Example Freight",
		position: "",
		location: "Port Town",
		period: "Jun 2015 - Feb 2021",
		dates: { start: "2015-06", end: "2021-02", present: false },
		website,
		description: "",
		roles: [
			{ id: "r-senior", position: "Senior Engineer", period: "Jan 2018 - Feb 2021", description: "" },
			{ id: "r-engineer", position: "Engineer", period: "Jun 2015 - Dec 2017", description: "" },
		],
	},
	{
		id: "e-dialup",
		hidden: false,
		company: "Old Dial-Up Co",
		position: "Support Technician",
		location: "Hilltop",
		period: "2010 - 2014",
		website,
		description: "",
		roles: [],
	},
];
base.sections.projects.items = [
	{ id: "p-harbor", hidden: false, name: "Harbor Scheduler", period: "2023", website, description: "" },
];

const facts = [
	{
		id: "f-migrate",
		text: "Led the migration of 40 services to Kubernetes with Helm and Argo CD at Northwind Robotics, cutting deploys from 2 hours to 15 minutes.",
	},
	{ id: "f-routing", text: "Built the routing engine at Example Freight that handles 1,200 shipments a day." },
	{ id: "f-mentor", text: "Mentored 3 engineers at Example Freight." },
	{ id: "f-harbor", text: "Harbor Scheduler books 200 dock slots a week for a made-up marina." },
	{ id: "f-tide", text: "Built Tidepool Tracker, an open-source tide alert app, which grew 3.5x after its redesign." },
	{ id: "f-s3", text: "Moved backups to S3 and EC2 with OAuth2 sign-in for K8s dashboards." },
];

const rules = (values: Partial<Parameters<typeof resumeRulesSchema.parse>[0]> = {}) =>
	resumeRulesSchema.parse({ earliestRole: "2015-01", ...values });

/** A draft that keeps every rule. */
const valid = (): Draft =>
	draftSchema.parse({
		headline: "Platform engineer",
		summary: "Platform engineer who moved 40 services to Kubernetes.",
		experience: [
			{
				id: "e-north",
				name: "Northwind Robotics",
				bullets: [
					{
						id: "b1",
						text: "Moved 40 services to Kubernetes, cutting deploys from 2 hours to 15 minutes.",
						factIds: ["f-migrate"],
					},
				],
			},
			{
				id: "e-freight",
				roles: [
					{
						id: "r-senior",
						position: "Senior Engineer",
						bullets: [{ id: "b2", text: "Built a routing engine for 1,200 shipments a day.", factIds: ["f-routing"] }],
					},
					{ id: "r-engineer", bullets: [{ id: "b3", text: "Mentored 3 engineers.", factIds: ["f-mentor"] }] },
				],
			},
		],
		projects: [
			{ id: "p-harbor", bullets: [{ id: "b4", text: "Books 200 dock slots a week.", factIds: ["f-harbor"] }] },
			{
				id: "new-tide",
				name: "Tidepool Tracker",
				bullets: [{ id: "b5", text: "Open-source tide alerts that grew 3.5x.", factIds: ["f-tide"] }],
			},
		],
		skills: [{ name: "Kubernetes", keywords: ["Helm", "Argo CD"] }],
	});

const gate = (draft: Draft, overrides: Partial<Parameters<typeof claimGate>[1]> = {}) =>
	claimGate(draft, { base, facts, rules: rules(), title: "Platform Engineer", lane: null, ...overrides });
const rulesOf = (draft: Draft, overrides: Partial<Parameters<typeof claimGate>[1]> = {}) =>
	gate(draft, overrides).map((refusal) => refusal.rule);
/** The base with one change. */
const baseWith = (change: (data: ResumeData) => void) => {
	const data = structuredClone(base);
	change(data);
	return data;
};
/** The valid draft with one change. */
const changed = (change: (draft: Draft) => void) => {
	const draft = valid();
	change(draft);
	return draft;
};
const firstBullet = (draft: Draft) => {
	const bullet = draft.experience[0]?.bullets[0];
	if (!bullet) throw new Error("No bullet");
	return bullet;
};
const role = (draft: Draft, index: number) => {
	const entry = draft.experience[1]?.roles[index];
	if (!entry) throw new Error("No role");
	return entry;
};

describe("claimGate", () => {
	it("passes a draft that keeps every rule", () => {
		expect(gate(valid())).toEqual([]);
	});

	describe("facts", () => {
		it("refuses a bullet with no fact ids", () => {
			const draft = changed((d) => (firstBullet(d).factIds = []));
			expect(gate(draft)).toContainEqual({
				rule: "A bullet must cite the facts it states.",
				text: firstBullet(draft).text,
			});
		});

		it.each(["", "   ", "\u200b\u00a0"])(
			"refuses a bullet with no text (%j), in an item, a role and a project",
			(text) => {
				const draft = changed((d) => {
					firstBullet(d).text = text;
					const roleBullet = role(d, 0).bullets[0];
					if (roleBullet) roleBullet.text = text;
					const projectBullet = d.projects[0]?.bullets[0];
					if (projectBullet) projectBullet.text = text;
				});
				expect(rulesOf(draft).filter((rule) => rule === "A bullet can't be empty.")).toHaveLength(3);
			},
		);

		it("refuses a fact id the run didn't read, in a role bullet", () => {
			const draft = changed((d) => role(d, 0).bullets[0]?.factIds.push("f-elsewhere"));
			expect(rulesOf(draft)).toContain('A bullet cites the fact "f-elsewhere", which isn\'t one of the facts given.');
		});

		it("refuses an unknown fact id in a base project's bullet and in a new project's bullet", () => {
			const draft = changed((d) => {
				for (const item of d.projects) item.bullets[0]?.factIds.splice(0, 1, "f-ghost");
			});
			expect(rulesOf(draft).filter((rule) => rule.includes('"f-ghost"'))).toHaveLength(2);
		});

		it("refuses a fact that exists but wasn't among the facts sent", () => {
			expect(rulesOf(valid(), { facts: facts.filter((fact) => fact.id !== "f-harbor") })).toContain(
				'A bullet cites the fact "f-harbor", which isn\'t one of the facts given.',
			);
		});
	});

	describe("rejected claims", () => {
		it("refuses a phrase case-insensitively on word boundaries, with why and what to say instead", () => {
			const draft = changed((d) => (firstBullet(d).text = "Ran the SALES engineering demos for 40 services."));
			const refusals = gate(draft, {
				rules: rules({
					rejectedClaims: [{ match: "sales engineering", why: "it was post-sales", instead: "delivery engineering" }],
				}),
			});
			expect(refusals).toContainEqual({
				rule: 'The user rejected the claim "sales engineering" (it was post-sales). Say instead: delivery engineering',
				text: "Ran the SALES engineering demos for 40 services.",
			});
		});

		it("doesn't match a phrase inside a longer word", () => {
			const draft = changed(
				(d) => (d.summary = "Platform engineer who moved 40 services; presales engineering aside."),
			);
			expect(rulesOf(draft, { rules: rules({ rejectedClaims: [{ match: "sales engineering" }] }) })).toEqual([]);
		});

		it("matches a pattern with the iu flags in the headline, the summary and the skills", () => {
			const draft = changed((d) => {
				d.headline = "Platform engineer";
				d.skills.push({ name: "Ocean robots", keywords: [] });
			});
			const refusals = gate(draft, {
				rules: rules({ rejectedClaims: [{ match: "^ocean\\s+ROBOTS?$", regex: true }] }),
			});
			expect(
				refusals.filter((refusal) => refusal.rule.startsWith("The user rejected")).map((refusal) => refusal.text),
			).toEqual(["Ocean robots"]);
		});
	});

	describe("headline", () => {
		const headlines = [
			{ lane: "Platform", titleContains: null, headline: "Platform Engineer | Kubernetes" },
			{ lane: null, titleContains: "architect", headline: "Cloud Architect | Kubernetes" },
		];

		it("takes the first rule whose title is in the role's title, word for word", () => {
			const refusals = gate(valid(), {
				rules: rules({ headlines }),
				title: "Senior Solutions Architect",
				lane: "Platform",
			});
			expect(refusals).toEqual([
				{
					rule: 'The headline for this posting is "Cloud Architect | Kubernetes", word for word.',
					text: "Platform engineer",
				},
			]);
			const fixed = changed((d) => (d.headline = "Cloud  Architect | Kubernetes"));
			expect(gate(fixed, { rules: rules({ headlines }), title: "Senior Solutions Architect" })).toEqual([]);
		});

		it("is named by fixedHeadline, and by nothing when no rule fits the posting", () => {
			const fixed = (title: string, lane: string | null) =>
				fixedHeadline({ rules: rules({ headlines }), title, lane })?.headline;
			expect(fixed("Solutions Architect", "Platform")).toBe("Cloud Architect | Kubernetes");
			expect(fixed("Engineer", " platform ")).toBe("Platform Engineer | Kubernetes");
			expect(fixed("Engineer", null)).toBeUndefined();
		});

		it("else takes the first rule for the primary lane", () => {
			expect(rulesOf(valid(), { rules: rules({ headlines }), lane: "platform" })).toEqual([
				'The headline for this posting is "Platform Engineer | Kubernetes", word for word.',
			]);
		});

		it("reads a headline the user fixed by no other rule, and any other headline by all of them", () => {
			const headline = "Head of 7 Platforms \u2014 [Lakeside]";
			const fixed = rules({
				headlines: [{ lane: "Platform", titleContains: null, headline }],
				rejectedClaims: [{ match: "head of" }],
			});
			const draft = changed((d) => (d.headline = headline));
			expect(gate(draft, { rules: fixed, lane: "Platform" })).toEqual([]);
			// Only the user's very words: a line break the writer put in is the writer's.
			const broken = changed((d) => (d.headline = headline.replace("of 7", "of\n7")));
			expect(gate(broken, { rules: fixed, lane: "Platform" }).map((refusal) => refusal.rule)).toContain(
				"Plain text only: no markup, line breaks or hidden characters.",
			);
			expect(gate(draft, { rules: { ...fixed, headlines: [] } }).map((refusal) => refusal.text)).toEqual(
				Array.from({ length: 4 }, () => headline),
			);
		});

		it("passes any headline when no rule matches", () => {
			expect(gate(valid(), { rules: rules({ headlines }), lane: "Data" })).toEqual([]);
		});
	});

	describe("word caps", () => {
		it("counts nothing for a section the layout doesn't print", () => {
			const cap = rules({ wordCaps: [{ section: "skills", words: 1 }] });
			const fullWidth = baseWith((data) => {
				const [page] = data.metadata.layout.pages;
				if (page) page.fullWidth = true;
			});
			expect(rulesOf(valid(), { base: fullWidth, rules: cap })).toEqual([]);
			const offLayout = baseWith((data) => {
				for (const page of data.metadata.layout.pages) page.sidebar = page.sidebar.filter((id) => id !== "skills");
			});
			expect(rulesOf(valid(), { base: offLayout, rules: cap })).toEqual([]);
			expect(rulesOf(valid(), { rules: cap })).toEqual(["skills has 4 words; its limit is 1."]);
		});

		it("counts the words the resume prints for a section, by its id or its title", () => {
			// Skills prints "- **Kubernetes**: Helm, Argo CD": four words.
			expect(rulesOf(valid(), { rules: rules({ wordCaps: [{ section: "skills", words: 4 }] }) })).toEqual([]);
			expect(rulesOf(valid(), { rules: rules({ wordCaps: [{ section: "skills", words: 3 }] }) })).toEqual([
				"skills has 4 words; its limit is 3.",
			]);
			const titled = {
				...base,
				sections: { ...base.sections, projects: { ...base.sections.projects, title: "Independent Work" } },
			};
			expect(
				rulesOf(valid(), { base: titled, rules: rules({ wordCaps: [{ section: "independent work", words: 10 }] }) }),
			).toEqual([expect.stringMatching(/^independent work has \d+ words; its limit is 10\.$/)]);
		});

		it("counts only items the draft shows", () => {
			const cap = rules({ wordCaps: [{ section: "projects", words: 15 }] });
			expect(rulesOf(valid(), { rules: cap })).toHaveLength(1);
			const fewer = changed((d) => d.projects.splice(1, 1));
			expect(rulesOf(fewer, { rules: cap })).toEqual([]);
		});
	});

	describe("earliest role", () => {
		it("refuses later items when the experience section is hidden or left off the layout", () => {
			const refusals = ["Northwind Robotics", "Example Freight"].map((text) => ({
				rule: "Every role from the earliest role on stays on the resume.",
				text,
			}));
			const hidden = baseWith((data) => (data.sections.experience.hidden = true));
			expect(gate(valid(), { base: hidden })).toEqual(refusals);
			const offLayout = baseWith((data) => {
				for (const page of data.metadata.layout.pages) page.main = page.main.filter((id) => id !== "experience");
			});
			expect(gate(valid(), { base: offLayout })).toEqual(refusals);
		});

		it("refuses a later role whose item ended earlier and is left out", () => {
			const older = baseWith((data) => {
				const dialup = data.sections.experience.items[2];
				if (dialup) dialup.roles = [{ id: "r-late", position: "Night Lead", period: "2016 - 2017", description: "" }];
			});
			expect(gate(valid(), { base: older })).toEqual([
				{ rule: "Every role from the earliest role on stays on the resume.", text: "Old Dial-Up Co" },
			]);
		});

		it("takes a later role with a blank title for one that lost its title line", () => {
			const blank = baseWith((data) => {
				const role = data.sections.experience.items[1]?.roles[1];
				if (role) role.position = " ";
			});
			expect(gate(valid(), { base: blank })).toEqual([
				{ rule: "Every role from the earliest role on keeps its title line.", text: "Example Freight" },
			]);
		});

		it("refuses an item that ended before it and is shown", () => {
			const draft = changed((d) => d.experience.push({ id: "e-dialup", bullets: [], roles: [] }));
			expect(rulesOf(draft)).toEqual(["Roles that ended before 2015-01 stay off the resume."]);
		});

		it("refuses an item from it onward that is hidden", () => {
			const draft = changed((d) => d.experience.splice(0, 1));
			expect(gate(draft)).toContainEqual({
				rule: "Every role from the earliest role on stays on the resume.",
				text: "Northwind Robotics",
			});
		});

		it("refuses a role from it onward that lost its title line, and a role before it that shows", () => {
			const draft = changed((d) => d.experience[1]?.roles.splice(1, 1));
			expect(gate(draft)).toEqual([
				{ rule: "Every role from the earliest role on keeps its title line.", text: "Engineer" },
			]);
			expect(gate(valid(), { rules: rules({ earliestRole: "2018-01" }) })).toEqual([
				{ rule: "Roles that ended before 2018-01 stay off the resume.", text: "Engineer" },
			]);
		});

		it("wants every item and role when it's unset, reading dates from the period when there are none", () => {
			expect(gate(valid(), { rules: rules({ earliestRole: null }) })).toEqual([
				{ rule: "Every role from the earliest role on stays on the resume.", text: "Old Dial-Up Co" },
			]);
		});
	});

	describe("identity", () => {
		it("refuses changed structured dates on an item, a role and a project, and passes the base's", () => {
			const draft = draftSchema.parse({
				...valid(),
				experience: [
					{ ...valid().experience[0], dates: { start: "2019-03", end: null, present: true } },
					{
						...valid().experience[1],
						roles: [
							{ ...role(valid(), 0), dates: { start: "2018-01", end: "2022-02" } },
							{ ...role(valid(), 1), dates: { start: "2015-06", end: "2017-12", present: false } },
						],
					},
				],
				projects: [{ ...valid().projects[0], dates: { start: "2021" } }, valid().projects[1]],
			});
			expect(gate(draft)).toEqual([
				{
					rule: "The dates of \"Northwind Robotics\" are the base resume's and can't change.",
					text: '{"start":"2019-03","end":null,"present":true}',
				},
				{
					rule: "The dates of \"Example Freight\" are the base resume's and can't change.",
					text: '{"start":"2018-01","end":"2022-02"}',
				},
				{ rule: "The dates of \"Harbor Scheduler\" are the base resume's and can't change.", text: '{"start":"2021"}' },
			]);
			const same = draftSchema.parse({
				...valid(),
				experience: [{ ...valid().experience[0], dates: { start: "2021-03", present: true } }, valid().experience[1]],
				projects: [{ ...valid().projects[0], dates: { start: "2023", end: null } }, valid().projects[1]],
			});
			expect(gate(same)).toEqual([]);
		});

		it("refuses a changed company, position, location, period or link on an item", () => {
			const draft = changed((d) => {
				const item = d.experience[0];
				if (!item) return;
				Object.assign(item, {
					name: "Northwind Robotics Inc",
					position: "Principal Engineer",
					location: "Elsewhere",
					period: "2019 - Present",
					url: "https://other.example.test",
				});
			});
			expect(rulesOf(draft)).toEqual([
				'The company of "Northwind Robotics" is "Northwind Robotics" in the base resume and can\'t change.',
				'The position of "Northwind Robotics" is "Platform Engineer" in the base resume and can\'t change.',
				'The location of "Northwind Robotics" is "Harbor City" in the base resume and can\'t change.',
				'The period of "Northwind Robotics" is "Mar 2021 - Present" in the base resume and can\'t change.',
				'The link of "Northwind Robotics" is "https://northwind.example.test" in the base resume and can\'t change.',
			]);
		});

		it("refuses a changed role title or period, and a changed project name", () => {
			const draft = changed((d) => {
				role(d, 0).position = "Staff Engineer";
				role(d, 1).period = "2014 - 2017";
				const project = d.projects[0];
				if (project) project.name = "Harbour Scheduler";
			});
			expect(rulesOf(draft)).toEqual([
				'The position of "Example Freight" is "Senior Engineer" in the base resume and can\'t change.',
				'The period of "Example Freight" is "Jun 2015 - Dec 2017" in the base resume and can\'t change.',
				'The name of "Harbor Scheduler" is "Harbor Scheduler" in the base resume and can\'t change.',
			]);
		});

		it("lets the writer leave identity fields out or repeat them as they are", () => {
			expect(gate(valid())).toEqual([]);
		});
	});

	describe("writing", () => {
		it("refuses an em dash", () => {
			const draft = changed((d) => (d.summary = "Platform engineer \u2014 40 services."));
			expect(rulesOf(draft)).toEqual(["No em dashes."]);
		});

		it.each([
			"Led [Company]'s platform team.",
			"Cut costs by <metric>.",
			"Grew revenue <...> a year.",
			"Shipped [...] on time.",
			"Owned the TBD rollout.",
			"TODO: add impact.",
			"Lorem ipsum dolor.",
		])("refuses the placeholder in %s", (text) => {
			const draft = changed((d) => (d.summary = text));
			expect(rulesOf(draft)).toContain("No placeholders.");
		});

		it.each(["Built a todo app.", "Kept p99 <200 ms and errors >0.1 percent."])(
			"doesn't take %s for a placeholder",
			(text) => {
				const draft = changed((d) => (d.summary = text));
				expect(rulesOf(draft)).not.toContain("No placeholders.");
			},
		);

		it("refuses an empty summary, and passes an empty headline, which the build may leave", () => {
			const draft = changed((d) => {
				d.headline = "";
				d.summary = " ";
			});
			expect(rulesOf(draft)).toEqual(["The summary can't be empty."]);
		});
	});

	describe("numbers", () => {
		const bulletNumber = (text: string, factIds = ["f-migrate"]) =>
			rulesOf(
				changed((d) => {
					Object.assign(firstBullet(d), { text, factIds });
					d.summary = "Platform engineer.";
				}),
			);

		it("refuses a number in a bullet that its cited facts don't state", () => {
			expect(bulletNumber("Moved 45 services to Kubernetes.")).toEqual([
				"A number its facts don't state: 45. Use numbers only as the cited facts state them.",
			]);
			expect(bulletNumber("Cut deploy time by 40%.")).toEqual([]);
			expect(bulletNumber("Cut deploy time by 87.5%.")).toEqual([
				"A number its facts don't state: 87.5%. Use numbers only as the cited facts state them.",
			]);
		});

		it("refuses a number stated only by a fact another bullet cites", () => {
			expect(bulletNumber("Routed 1,200 shipments a day.")).toHaveLength(1);
		});

		it("takes a role bullet's numbers from that role's own period, not its item's", () => {
			const roleBullet = (text: string) =>
				rulesOf(
					changed((d) => {
						const [first] = role(d, 0).bullets;
						if (first) first.text = text;
					}),
				);
			expect(roleBullet("Promoted in 2018 to run routing.")).toEqual([]);
			expect(roleBullet("Joined in 2015 to run routing.")).toEqual([
				"A number its facts don't state: 2015. Use numbers only as the cited facts state them.",
			]);
		});

		it("finds a number right after punctuation", () => {
			expect(bulletNumber("Moved 40 services,19 of them in a week.")).toEqual([
				"A number its facts don't state: 19. Use numbers only as the cited facts state them.",
			]);
			expect(bulletNumber("Moved services (45) to Kubernetes.")).toHaveLength(1);
			expect(bulletNumber("Ran v1.2.3 of the deploy tool for 40 services.")).toEqual([]);
		});

		it("takes a number from the bullet's own base item period", () => {
			expect(bulletNumber("Joined in 2021 to move 40 services.")).toEqual([]);
			expect(bulletNumber("Joined in 2020 to move 40 services.")).toHaveLength(1);
		});

		it("matches numbers once thousands separators are dropped, and reads suffixes", () => {
			expect(bulletNumber("Routed 1200 shipments a day.", ["f-routing"])).toEqual([]);
			expect(bulletNumber("Grew 3.5x after the redesign.", ["f-tide"])).toEqual([]);
			expect(bulletNumber("Grew 35x after the redesign.", ["f-tide"])).toHaveLength(1);
			expect(bulletNumber("Served 2M users.", ["f-tide"])).toHaveLength(1);
		});

		it("checks a number with its unit attached by its leading digits", () => {
			const latency = [...facts, { id: "f-latency", text: "Cut p99 latency to 200 ms at Northwind Robotics." }];
			const bullet = (text: string) =>
				rulesOf(
					changed((d) => {
						Object.assign(firstBullet(d), { text, factIds: ["f-latency"] });
						d.summary = "Platform engineer.";
					}),
					{ facts: latency },
				);
			expect(bullet("Cut p99 latency to 200ms.")).toEqual([]);
			expect(bullet("Kept p99 <200 ms.")).toEqual([]);
			expect(bullet("Stored 5TB of traces.")).toEqual([
				"A number its facts don't state: 5TB. Use numbers only as the cited facts state them.",
			]);
			expect(bullet("Ran 10GbE links at 200ms.")).toEqual([
				"A number its facts don't state: 10GbE. Use numbers only as the cited facts state them.",
			]);
		});

		it("doesn't check digits inside names, or numbers written as words", () => {
			expect(bulletNumber("Moved backups to S3 and EC2 with OAuth2 for K8s, across forty services.")).toEqual([]);
		});

		it("takes the summary's and headline's numbers from a cited fact, the contact details or the user's rules", () => {
			const summary = (text: string, values = {}) =>
				rulesOf(
					changed((d) => (d.summary = text)),
					{ rules: rules(values) },
				);
			expect(summary("Engineer with 3 mentees and 200 dock slots.")).toEqual([]);
			expect(summary("Based in Lakeside 90210.")).toEqual([]);
			expect(summary("Engineer with 9+ years.")).toEqual([
				"A number its facts don't state: 9+. Use numbers only as the facts state them.",
			]);
			expect(summary("Engineer with 9+ years.", { notes: ["The summary says 9+ years."] })).toEqual([]);
			const headline = (text: string) => rulesOf(changed((d) => (d.headline = text)));
			expect(headline("Engineer of 12 platforms")).toHaveLength(1);
		});

		it("takes the base resume's own summary with a number no fact states, and only that one", () => {
			const own = baseWith((d) => {
				d.summary.content = "<p>Engineer with <strong>9+</strong> years.</p><ul><li>Ran 77 made-up sites</li></ul>";
			});
			const with9 = (summary: string, change: (draft: Draft) => void = () => undefined) =>
				rulesOf(
					changed((d) => {
						d.summary = summary;
						change(d);
					}),
					{ base: own },
				);
			const line = "Engineer with 9+ years. Ran 77 made-up sites.";
			expect(with9(line)).toEqual([]);
			const refused = "A number its facts don't state: 9+. Use numbers only as the facts state them.";
			expect(with9("Platform engineer with 9+ years.")).toEqual([refused]);
			expect(with9(`${line} Ships daily.`)).toContain(refused);
			// It lends its numbers to nothing else on the page.
			expect(with9(line, (d) => (d.headline = "Engineer, 9+ years"))).toEqual([refused]);
		});

		it("still refuses a rejected claim, an em dash or a placeholder in the base resume's own summary", () => {
			const refusedFor = (summary: string) =>
				rulesOf(
					changed((d) => (d.summary = summary)),
					{
						base: baseWith((d) => (d.summary.content = `<p>${summary}</p>`)),
						rules: rules({ rejectedClaims: [{ match: "studio head", why: "", instead: "" }] }),
					},
				);
			expect(refusedFor("Studio head with 9+ years.")).toEqual([
				expect.stringContaining('The user rejected the claim "studio head"'),
			]);
			expect(refusedFor("Engineer \u2014 9+ years.")).toEqual(["No em dashes."]);
			expect(refusedFor("Engineer with 9+ years at [company].")).toEqual(["No placeholders."]);
		});

		it("doesn't count a fact the draft doesn't cite for the summary", () => {
			const draft = changed((d) => (d.summary = "Moved backups for 7 teams."));
			expect(rulesOf(draft, { facts: [...facts, { id: "f-teams", text: "Supported 7 teams." }] })).toHaveLength(1);
		});
	});

	describe("plain text", () => {
		const plain = "Plain text only: no markup, line breaks or hidden characters.";
		it.each([
			"Acted as Chief **Security** Officer.",
			"Acted as Chief\nSecurity Officer.",
			"Acted as Chief Securi\u0001ty Officer.",
			"Measured 2\u200b0 widgets.",
			"Built &mdash; tested.",
			"Built &lbrack;company&rbrack;.",
			"## Built a prototype with several additional words",
			"Engineer_\n\n### Helio Labs\n\n_Research Director",
			"Ran `kubectl` daily.",
			"Shipped a <b>bold</b> claim.",
			"Led a *small* team.",
			"Led a _small_ team.",
			"Retired ~~old~~ tooling.",
			"Split\u2028across lines.",
			"Hidden\u00adsoft hyphen.",
		])("refuses markup or a hidden character in %j", (text) => {
			expect(rulesOf(changed((d) => (d.summary = text)))).toContain(plain);
		});

		it.each([
			"Wrote C# and C++ services.",
			"Named snake_case fields.",
			"Kept p99 <200 ms.",
			"Rated five* by users.",
			"Ran the R&D lab.",
			"Ranked #1 in the made-up league.",
		])("takes %j for plain text", (text) => {
			expect(rulesOf(changed((d) => (d.summary = text)))).not.toContain(plain);
		});

		it("checks every string the writer puts on the page: bullets, skills and a new project's name", () => {
			const draft = changed((d) => {
				firstBullet(d).text = "Moved 40 **services**.";
				d.skills.push({ name: "Kubernetes", keywords: ["Helm\u200b"] });
				const project = d.projects[1];
				if (project) project.name = "Tidepool\nTracker";
			});
			expect(
				gate(draft)
					.filter((refusal) => refusal.rule === plain)
					.map((refusal) => refusal.text),
			).toEqual(["Moved 40 **services**.", "Tidepool\nTracker", "Helm\u200b"]);
		});

		it("takes a summary of only hidden characters for an empty one, and refuses such a headline", () => {
			const draft = changed((d) => {
				d.summary = "\u200b\u2060";
			});
			expect(rulesOf(draft)).toContain("The summary can't be empty.");
			expect(rulesOf(changed((d) => (d.headline = "\u200b")))).toEqual([plain]);
		});
	});

	describe("numbers in any script and in every string", () => {
		const measured = (text: string, fact = "Built a prototype named Sand Table.") =>
			rulesOf(
				changed((d) => {
					Object.assign(firstBullet(d), { text, factIds: ["f-proto"] });
					d.summary = "Platform engineer.";
				}),
				{ facts: [...facts, { id: "f-proto", text: fact }] },
			);

		it.each(["Measured \u0664\u0662 widgets.", "Measured \u096a\u0968 widgets.", "Measured \uff14\uff12 widgets."])(
			"refuses %j, which is 42, when the facts don't state 42",
			(text) => {
				expect(measured(text)).toEqual([expect.stringMatching(/^A number its facts don't state: 42\./)]);
				expect(measured(text, "Measured 42 widgets in a made-up lab.")).toEqual([]);
			},
		);

		it("matches a fact that writes the number in another script", () => {
			expect(measured("Measured 42 widgets.", "Measured \u0664\u0662 widgets in a made-up lab.")).toEqual([]);
		});

		it("compares a word that goes on in more digits whole, and every group of a dotted number", () => {
			expect(measured("Processed 2e9 requests.", "Processed 2 batches.")).toHaveLength(1);
			expect(measured("Measured 1.234.567 ms.", "Measured 1.234 ms.")).toHaveLength(1);
			expect(measured("Processed 2e9 requests.", "Processed 2e9 requests in a made-up lab.")).toEqual([]);
		});

		it("checks numbers in skill names, keywords and a new project's name", () => {
			const draft = changed((d) => {
				d.skills.push({ name: "Kubernetes", keywords: ["99 years experience"] });
				const project = d.projects[1];
				if (project) project.name = "Tidepool Tracker 7";
			});
			const refusals = gate(draft).filter((refusal) => refusal.rule.startsWith("A number"));
			expect(refusals.map((refusal) => refusal.text)).toEqual(["Tidepool Tracker 7", "99 years experience"]);
		});

		it("takes a skill's number from the base resume's skills", () => {
			const withPython = baseWith((data) => {
				const [skill] = data.sections.skills.items;
				if (skill) skill.keywords = ["Python 3"];
			});
			const draft = changed((d) => d.skills.push({ name: "Kubernetes", keywords: ["Python 3"] }));
			expect(gate(draft, { base: withPython })).toEqual([]);
		});
	});

	describe("links", () => {
		it("refuses a link in a bullet that its cited facts don't record, and passes one they do", () => {
			const bullet = (text: string, fact: string) =>
				rulesOf(
					changed((d) => {
						Object.assign(firstBullet(d), { text, factIds: ["f-demo"] });
						d.summary = "Platform engineer.";
					}),
					{ facts: [...facts, { id: "f-demo", text: fact }] },
				);
			expect(bullet("Demo at https://demo.example.test/.", "Built a made-up demo.")).toEqual([
				"A link its cited facts don't record: https://demo.example.test. Never invent a link.",
			]);
			expect(bullet("Demo at www.demo.example.test.", "Built a made-up demo.")).toHaveLength(1);
			expect(bullet("Demo at https://demo.example.test/.", "Built a demo, live at https://demo.example.test.")).toEqual(
				[],
			);
		});

		it("takes a link in the summary from a cited fact or the base resume, and refuses an invented one", () => {
			const summary = (text: string) => rulesOf(changed((d) => (d.summary = text)));
			expect(summary("Platform engineer, see https://northwind.example.test.")).toEqual([]);
			expect(summary("Platform engineer, see https://invented.example.test.")).toEqual([
				"A link neither the cited facts nor the base resume record: https://invented.example.test. Never invent a link.",
			]);
		});
	});

	describe("skills", () => {
		it("refuses a skill or keyword the base doesn't list unless a fact states it as whole words, in any case", () => {
			const draft = changed((d) => {
				d.skills.push({ name: "Nuclear Reactor Operations", keywords: ["kubernetes", "Hel"] });
			});
			expect(gate(draft).filter((refusal) => refusal.rule.startsWith("A skill"))).toEqual([
				{
					rule: "A skill the base resume doesn't list must be in a fact, word for word.",
					text: "Nuclear Reactor Operations",
				},
				{ rule: "A skill the base resume doesn't list must be in a fact, word for word.", text: "Hel" },
			]);
		});

		it("passes a skill the base resume lists, though no fact states it", () => {
			const listed = base.sections.skills.items[0]?.name ?? "";
			expect(gate(changed((d) => d.skills.push({ name: listed, keywords: [] })))).toEqual([]);
		});
	});

	describe("new items", () => {
		it("refuses an item or a role the draft lists twice", () => {
			const draft = changed((d) => {
				const [north] = d.experience;
				const [harbor, tide] = d.projects;
				if (!north || !harbor || !tide) return;
				d.experience.push(structuredClone(north));
				d.projects.push(structuredClone(tide));
				d.experience[1]?.roles.push(structuredClone(role(d, 0)));
			});
			expect(rulesOf(draft)).toEqual([
				'The draft lists the experience item "e-north" twice.',
				'The draft lists the project item "new-tide" twice.',
				'The draft lists the role "r-senior" twice.',
			]);
		});

		it("refuses an experience item or a role that isn't in the base", () => {
			const draft = changed((d) => {
				d.experience.push({ id: "e-new", name: "Invented Labs", bullets: [], roles: [] });
				d.experience[1]?.roles.push({ id: "r-new", position: "Director", bullets: [] });
			});
			expect(rulesOf(draft)).toEqual([
				"The draft can't add a role; it shows the base resume's roles only.",
				"The draft can't add an experience item; it shows the base resume's items only.",
			]);
		});

		it("refuses a new project that cites no fact, or whose name is in none of its facts", () => {
			const uncited = changed((d) => {
				const project = d.projects[1];
				if (project) project.bullets = [];
			});
			expect(rulesOf(uncited)).toEqual(["A new project item must cite the facts it comes from."]);
			const renamed = changed((d) => {
				const project = d.projects[1];
				if (project) project.name = "Tide Watcher";
			});
			expect(rulesOf(renamed)).toEqual(["A new project item's name must be in one of the facts it cites."]);
		});
	});
});

describe("requiredTitleLines", () => {
	const ruled = (earliestRole: string | null) => resumeRulesSchema.parse({ earliestRole });
	it("lists the title lines of the entries the gate keeps on the page: companies, positions of items without roles, roles", () => {
		expect(requiredTitleLines(base, ruled("2015-01"))).toEqual([
			{ itemId: "e-north", roleId: null, text: "Northwind Robotics" },
			{ itemId: "e-north", roleId: null, text: "Platform Engineer" },
			{ itemId: "e-freight", roleId: null, text: "Example Freight" },
			{ itemId: "e-freight", roleId: "r-senior", text: "Senior Engineer" },
			{ itemId: "e-freight", roleId: "r-engineer", text: "Engineer" },
		]);
	});

	it("leaves out the roles before the earliest role, keeps every entry without one, and lists a blank company as it is", () => {
		expect(requiredTitleLines(base, ruled("2018-01")).map((line) => line.text)).toEqual([
			"Northwind Robotics",
			"Platform Engineer",
			"Example Freight",
			"Senior Engineer",
		]);
		const blank = structuredClone(base);
		const [first] = blank.sections.experience.items;
		if (first) first.company = "";
		expect(requiredTitleLines(blank, ruled(null)).map((line) => line.text)).toEqual([
			"",
			"Platform Engineer",
			"Example Freight",
			"Senior Engineer",
			"Engineer",
			"Old Dial-Up Co",
			"Support Technician",
		]);
	});
});
