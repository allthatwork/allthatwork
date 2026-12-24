import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import { draftSchema } from "@reactive-resume/schema/build";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { escapeHtml } from "@reactive-resume/utils/string";
import { applyDraft, summaryText, writtenWords } from "./build-draft";

const base: ResumeData = structuredClone(sampleResumeData);
const [cascade] = base.sections.experience.items;
const [echoes, dialogue, jams] = base.sections.projects.items;
if (!cascade || !echoes || !dialogue || !jams) throw new Error("The sample resume changed");

const draft = (values: Record<string, unknown> = {}) =>
	draftSchema.parse({
		headline: "Gameplay engineer",
		summary: "Builds combat systems.\n\nShips on time.",
		experience: [
			{
				id: cascade.id,
				bullets: [{ id: "b1", text: "Built the combat system for 15+ enemy types.", factIds: ["f1"] }],
			},
		],
		projects: [
			{ id: dialogue.id, bullets: [{ id: "b2", text: "Maintains a dialogue framework.", factIds: ["f2"] }] },
			{
				id: "new-1",
				name: "Made-up Puzzle Engine",
				bullets: [{ id: "b3", text: "A puzzle engine.", factIds: ["f3"] }],
			},
		],
		skills: [
			{ name: "Unreal Engine", keywords: ["C++", "Gameplay Ability System"] },
			{ name: "Rust", keywords: ["Bevy"] },
			{ name: "Rust", keywords: ["twice"] },
		],
		...values,
	});

const identity = (data: ResumeData) => ({
	experience: data.sections.experience.items.map(
		({ id, company, position, location, period, dates, website, roles }) => ({
			id,
			company,
			position,
			location,
			period,
			dates,
			website,
			roles: roles.map(({ id: roleId, position: rolePosition, period: rolePeriod, dates: roleDates }) => ({
				roleId,
				rolePosition,
				rolePeriod,
				roleDates,
			})),
		}),
	),
	// By id: the draft chooses their order.
	projects: Object.fromEntries(
		data.sections.projects.items.map(({ id, name, period, dates, website }) => [id, { name, period, dates, website }]),
	),
});

describe("applyDraft", () => {
	it("writes the headline, the summary as paragraphs and each shown item's bullets as a list", () => {
		const result = applyDraft(base, draft());
		expect(result.basics.headline).toBe("Gameplay engineer");
		expect(result.summary.content).toBe("<p>Builds combat systems.</p><p>Ships on time.</p>");
		expect(result.sections.experience.items[0]).toMatchObject({
			hidden: false,
			description: "<ul><li><p>Built the combat system for 15+ enemy types.</p></li></ul>",
		});
	});

	const project = (id: string, name?: string) => ({
		id,
		...(name ? { name } : {}),
		bullets: [{ id: `b-${id}`, text: `About ${id}.`, factIds: ["f3"] }],
	});
	// Another order than the base's, with a new project between two of its own.
	const reordered = { projects: [project(jams.id), project("new-1", "Made-up Puzzle Engine"), project(echoes.id)] };
	const shown = (data: ResumeData) => data.sections.projects.items.map((item) => [item.name, item.hidden]);

	it("prints the projects in the draft's order, a new one in its place, and the hidden ones after them", () => {
		const result = applyDraft(base, draft(reordered));
		expect(shown(result)).toEqual([
			[jams.name, false],
			["Made-up Puzzle Engine", false],
			[echoes.name, false],
			[dialogue.name, true],
		]);
		const [first, added] = result.sections.projects.items;
		expect(first).toEqual({ ...jams, hidden: false, description: `<ul><li><p>About ${jams.id}.</p></li></ul>` });
		expect(added).toMatchObject({
			period: "",
			website: { url: "", label: "", inlineLink: false },
			description: "<ul><li><p>About new-1.</p></li></ul>",
		});
		expect(added?.id).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("keeps the base's order with the new projects last for a run from before the draft's order was printed", () => {
		expect(shown(applyDraft(base, draft(reordered), { projectOrder: "base" }))).toEqual([
			[echoes.name, false],
			[dialogue.name, true],
			[jams.name, false],
			["Made-up Puzzle Engine", false],
		]);
	});

	it("keeps the base's order of jobs, whatever order the draft lists them in", () => {
		const two: ResumeData = structuredClone(base);
		two.sections.experience.items.push({ ...cascade, id: "job-2", company: "Made-up Studio" });
		const experience = ["job-2", cascade.id].map((id) => ({ id, bullets: [] }));
		expect(applyDraft(two, draft({ experience })).sections.experience.items.map((item) => item.id)).toEqual([
			cascade.id,
			"job-2",
		]);
	});

	it("hides an experience item the draft leaves out", () => {
		expect(applyDraft(base, draft({ experience: [] })).sections.experience.items[0]?.hidden).toBe(true);
	});

	it("writes the skills in the draft's order, keeping a known skill's style and hiding the rest", () => {
		const items = applyDraft(base, draft()).sections.skills.items;
		const unreal = base.sections.skills.items.find((item) => item.name === "Unreal Engine");
		expect(items[0]).toEqual({ ...unreal, keywords: ["C++", "Gameplay Ability System"] });
		expect(items[1]).toMatchObject({ name: "Rust", keywords: ["Bevy"], hidden: false, level: 0, icon: "" });
		expect(items.slice(2).every((item) => item.hidden)).toBe(true);
		expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
	});

	it("prints a known skill's name as the draft writes it, or as the base has it in a run from before that", () => {
		const lower: ResumeData = structuredClone(base);
		const [known] = lower.sections.skills.items;
		if (!known) throw new Error("The sample resume changed");
		known.name = "dashboards";
		const written = draft({ skills: [{ name: "Dashboards", keywords: ["Charts"] }] });
		const first = (data: ResumeData) => data.sections.skills.items[0];
		expect(first(applyDraft(lower, written))).toEqual({ ...known, name: "Dashboards", keywords: ["Charts"] });
		expect(first(applyDraft(lower, written, { projectOrder: "base" }))?.name).toBe("dashboards");
	});

	it("writes a role's bullets into the role, and drops a role the draft leaves out", () => {
		const withRoles: ResumeData = structuredClone(base);
		const item = withRoles.sections.experience.items[0];
		if (!item) throw new Error("No item");
		item.roles = [
			{ id: "r1", position: "Lead", period: "2024 - Present", description: "<p>Old.</p>" },
			{ id: "r2", position: "Developer", period: "2022 - 2024", description: "<p>Old.</p>" },
		];
		const result = applyDraft(
			withRoles,
			draft({
				experience: [
					{
						id: item.id,
						roles: [{ id: "r1", bullets: [{ id: "b", text: "Led <the> team & more.", factIds: ["f1"] }] }],
					},
				],
			}),
		);
		expect(result.sections.experience.items[0]?.roles).toEqual([
			{
				id: "r1",
				position: "Lead",
				period: "2024 - Present",
				description: "<ul><li><p>Led &lt;the&gt; team &amp; more.</p></li></ul>",
			},
		]);
	});

	it("keeps every item's identity and adds no experience item, whatever the draft says", () => {
		const claims = draft({
			experience: [
				{
					id: cascade.id,
					name: "Invented Studios",
					position: "Studio Head",
					location: "Nowhere",
					period: "2001 - Present",
					url: "https://invented.example.test",
					bullets: [],
					roles: [{ id: "role-not-in-base", position: "Director", bullets: [] }],
				},
				{ id: "made-up-employer", name: "Another Employer", bullets: [] },
			],
			projects: [
				{ id: dialogue.id, name: "Renamed", period: "1999", url: "https://elsewhere.example.test", bullets: [] },
			],
		});
		const result = applyDraft(base, claims);
		expect(identity(result)).toEqual(identity(base));
		expect(result.sections.experience.items).toHaveLength(base.sections.experience.items.length);
		expect(result.sections.experience.items[0]?.roles).toEqual([]);
	});

	it("leaves every other field of the base as it is", () => {
		const result = applyDraft(base, draft());
		expect({ ...result.basics, headline: base.basics.headline }).toEqual(base.basics);
		expect({ ...result.summary, content: base.summary.content }).toEqual(base.summary);
		expect(result.metadata).toEqual(base.metadata);
		expect(result.customSections).toEqual(base.customSections);
		for (const key of [
			"education",
			"profiles",
			"languages",
			"interests",
			"awards",
			"certifications",
			"publications",
			"volunteer",
			"references",
		] as const)
			expect(result.sections[key]).toEqual(base.sections[key]);
		const { items: _skills, ...skillsSection } = result.sections.skills;
		const { items: _baseSkills, ...baseSkillsSection } = base.sections.skills;
		expect(skillsSection).toEqual(baseSkillsSection);
		expect(base).toEqual(sampleResumeData);
	});
});

describe("summaryText", () => {
	const line = (content: string) => summaryText({ summary: { ...sampleResumeData.summary, content } });

	it.each([
		["paragraphs", "<p>Builds games.</p><p>Ships <em>them</em>&nbsp;too.</p>", "Builds games. Ships them too."],
		["a link and a line break", '<p>Builds <a href="https://a.test">games</a><br>daily.</p>', "Builds games daily."],
		["nothing", "", ""],
		["a space inside bold", "<p><strong>Engineer </strong>with 9+ years.</p>", "Engineer with 9+ years."],
		["a space before the bold word", "<p>An<strong> engineer</strong> here.</p>", "An engineer here."],
		["bold on only a space", "<p>An<strong> </strong>engineer.</p>", "An engineer."],
		["two bold runs", "<p><strong>Engi</strong><strong>neer</strong> here.</p>", "Engineer here."],
		["a line break inside bold", "<p><strong>Engineer<br>here</strong> now.</p>", "Engineer here now."],
		["underline", "<p><u>Engineer</u> with teams.</p>", "Engineer with teams."],
		["strikethrough", "<p>Who <s>builds </s>games.</p>", "Who builds games."],
		["italic", "<p><em>Engineer </em>with teams.</p>", "Engineer with teams."],
		["italic inside a word", "<p>Engin<em>eer</em>ing.</p>", "Engineering."],
		["hidden characters", "<p>Engi\u00adneer\u200b with&shy; te&#8203;ams.</p>", "Engineer with teams."],
		["color, highlight and code", '<p><span style="color:red">A</span> <mark>B</mark> <code>C</code></p>', "A B C"],
		["entities", "<p>R&amp;D &ndash; &lt;200&nbsp;ms &#8364;5&hellip;</p>", "R&D \u2013 <200 ms \u20ac5\u2026"],
		["a table", "<table><tbody><tr><td><p>A</p></td><td>B</td></tr></tbody></table>", "A B"],
		["a heading", "<h2>Profile</h2><p># 1 in 2 * 3 snake_case.</p>", "Profile # 1 in 2 * 3 snake_case."],
		// Not a numbered list: these are the person's words.
		["a paragraph that starts with a year", "<p>Here since</p><p>2014. Builds.</p>", "Here since 2014. Builds."],
		["a paragraph that starts with a dash", "<p>Here</p><p>- since 2014</p>", "Here - since 2014"],
	])("puts %s on one line of plain text", (_name, content, text) => {
		expect(line(content)).toBe(text);
	});

	it.each([
		["a list", "<ul><li><p>Builds games</p></li><li><p>Ships C++.</p></li></ul>", "Builds games. Ships C++."],
		["a numbered list", "<ol><li>Builds games</li><li>Ships C++</li></ol>", "Builds games. Ships C++."],
		["items that end in bold", "<ul><li><strong>Ships </strong></li><li><em>C#</em></li></ul>", "Ships. C#."],
		[
			"items that end in a bracket, a sign or a quote",
			"<ul><li>Clouds (AWS)</li><li>Cut 40%</li><li>Won \u201cBest.\u201d</li><li>Asked: why?</li></ul>",
			"Clouds (AWS). Cut 40%. Won \u201cBest.\u201d Asked: why?",
		],
		[
			"a list inside an item",
			"<p>Does</p><ul><li><p>Leads</p><ul><li>Ops</li><li>Dev</li></ul></li><li>Hires</li></ul><p>Daily</p>",
			"Does Leads. Ops. Dev. Hires. Daily",
		],
		["an item that goes on after its list", "<ul><li>A<ul><li>B</li></ul>C</li><li></li></ul>", "A. B. C."],
	])("ends the items of %s as sentences", (_name, content, text) => {
		expect(line(content)).toBe(text);
	});

	it("keeps the same words, and no mark, in any mix of formatting, lists and breaks", () => {
		const word = fc
			.array(fc.constantFrom("a", "B", "9", "+", "%", "#", "&", "<", "'", "\u00e9", "\u6587"), {
				minLength: 1,
				maxLength: 5,
			})
			.map((parts) => parts.join(""));
		const tag = fc.constantFrom("strong", "b", "em", "i", "u", "s", "a", "mark", "span", "code");
		const hidden = fc.constantFrom("", "\u200b", "\u00ad", "&shy;");
		const space = fc.constantFrom(" ", "&nbsp;", "<br>", " <br/> ", "\n", "<strong> </strong>", " <em></em>");
		// Each run of characters gets its own tags, so they open and close inside words and around spaces.
		const words = fc
			.array(fc.tuple(word, space, hidden, fc.array(tag, { maxLength: 3 }), fc.nat(5), fc.boolean()), {
				minLength: 1,
				maxLength: 5,
			})
			.map((parts) => ({
				text: parts.map(([text]) => text).join(" "),
				html: parts
					.map(([text, gap, mark, tags, at, inside], index) => {
						const wrap = (html: string) => tags.reduce((inner, name) => `<${name}>${inner}</${name}>`, html);
						const after = index < parts.length - 1 ? gap : "";
						const [head, tail] = [text.slice(0, at), text.slice(at)].map(escapeHtml);
						return `${head}${mark}${wrap(`${tail}${inside ? after : ""}`)}${inside ? "" : after}`;
					})
					.join(""),
			}));
		const { block } = fc.letrec<{ block: { text: string; html: string }; list: { text: string; html: string } }>(
			(tie) => ({
				block: fc.oneof(
					fc
						.tuple(fc.constantFrom("p", "h2", "blockquote", "div"), words)
						.map(([name, { text, html }]) => ({ text, html: `<${name}>${html}</${name}>` })),
					tie("list"),
				),
				list: fc
					.tuple(
						fc.constantFrom("ul", "ol"),
						fc.array(fc.tuple(words, fc.option(tie("list"), { maxDepth: 2, depthIdentifier: "list" }), fc.boolean()), {
							minLength: 1,
							maxLength: 3,
						}),
					)
					.map(([name, items]) => ({
						text: items.map(([own, inner]) => `${own.text}.${inner ? ` ${inner.text}` : ""}`).join(" "),
						html: `<${name}>${items
							.map(([own, inner, p]) => `<li>${p ? `<p>${own.html}</p>` : own.html}${inner?.html ?? ""}</li>`)
							.join("")}</${name}>`,
					})),
			}),
		);
		fc.assert(
			fc.property(fc.array(block, { maxLength: 4 }), (blocks) => {
				expect(line(blocks.map(({ html }) => html).join(""))).toBe(blocks.map(({ text }) => text).join(" "));
			}),
		);
	});
});

describe("writtenWords", () => {
	it("counts a draft's own words, the headline aside, once it is on the resume", () => {
		// Summary 6; bullets 8, 4 and 3; skills 6 and 2. Hidden items, titles and every other section count for nothing.
		expect(writtenWords(applyDraft(base, draft()))).toBe(6 + 8 + 4 + 3 + 6 + 2);
	});

	it("reads a base's rich text as the page prints it, and only the sections it prints", () => {
		const data = applyDraft(base, draft({ experience: [], projects: [], skills: [] }));
		data.summary.content = '<p><strong>Ships</strong> R&amp;D &amp; <a href="https://example.com/a b">tools</a></p>';
		expect(writtenWords(data)).toBe(3);
		const pages = data.metadata.layout.pages.map((page) => ({ ...page, fullWidth: true, main: [] }));
		expect(writtenWords({ ...data, metadata: { ...data.metadata, layout: { ...data.metadata.layout, pages } } })).toBe(
			0,
		);
		expect(writtenWords({ ...data, summary: { ...data.summary, hidden: true } })).toBe(0);
	});

	it("says nothing of a script without spaces between words", () => {
		expect(writtenWords(applyDraft(base, draft({ summary: "\u30b2\u30fc\u30e0\u3092\u4f5c\u308b" })))).toBeNull();
	});
});
