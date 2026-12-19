import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { describe, expect, it } from "vite-plus/test";
import { draftSchema } from "@reactive-resume/schema/build";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { applyDraft } from "./build-draft";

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
			{ name: "unreal engine", keywords: ["C++", "Gameplay Ability System"] },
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
	projects: data.sections.projects.items.map(({ id, name, period, dates, website }) => ({
		id,
		name,
		period,
		dates,
		website,
	})),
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

	it("hides the project items the draft leaves out and adds the new ones after the base's", () => {
		const items = applyDraft(base, draft()).sections.projects.items;
		expect(items.map((item) => [item.name, item.hidden])).toEqual([
			[echoes.name, true],
			[dialogue.name, false],
			[jams.name, true],
			["Made-up Puzzle Engine", false],
		]);
		expect(items[3]).toMatchObject({
			period: "",
			website: { url: "", label: "", inlineLink: false },
			description: "<ul><li><p>A puzzle engine.</p></li></ul>",
		});
		expect(items[3]?.id).toMatch(/^[0-9a-f-]{36}$/);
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

	it("writes a role's bullets into the role, and empties a role the draft leaves out", () => {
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
			{ id: "r2", position: "Developer", period: "2022 - 2024", description: "" },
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
