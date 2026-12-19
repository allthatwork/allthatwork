import type { Draft, DraftBullet } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { escapeHtml, stableId } from "@reactive-resume/utils/string";

/** Bullets as the rich text a description holds; none leaves the description empty. */
export const bulletList = (bullets: readonly DraftBullet[]) =>
	bullets.length ? `<ul>${bullets.map((bullet) => `<li><p>${escapeHtml(bullet.text)}</p></li>`).join("")}</ul>` : "";

const paragraphs = (text: string) =>
	text
		.split(/\n\s*\n/)
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => `<p>${escapeHtml(part)}</p>`)
		.join("");

const skillKey = (name: string) => name.trim().toLowerCase();

/**
 * The base resume with the draft written in: the headline, the summary, each shown item's and role's bullets, which
 * experience and project items show, the skills, and the new project items. Every other field stays as the base has
 * it: an item's or a role's company, position, period, dates, location and link are never read from the draft, and
 * the draft can't add an experience item or a role. A role the draft leaves out is dropped.
 */
export function applyDraft(base: ResumeData, draft: Draft): ResumeData {
	const experience = new Map(draft.experience.map((item) => [item.id, item]));
	const projects = new Map(draft.projects.map((item) => [item.id, item]));
	const baseProjects = new Set(base.sections.projects.items.map((item) => item.id));
	const skills = new Map(base.sections.skills.items.map((item) => [skillKey(item.name), item]));
	// One skill per name, at its first place: a repeated name would repeat an item's id.
	const drafted = new Map<string, Draft["skills"][number]>();
	for (const skill of draft.skills) if (!drafted.has(skillKey(skill.name))) drafted.set(skillKey(skill.name), skill);

	return {
		...base,
		basics: { ...base.basics, headline: draft.headline },
		summary: { ...base.summary, content: paragraphs(draft.summary) },
		sections: {
			...base.sections,
			experience: {
				...base.sections.experience,
				items: base.sections.experience.items.map((item) => {
					const shown = experience.get(item.id);
					if (!shown) return { ...item, hidden: true };
					const roles = new Map(shown.roles.map((role) => [role.id, role]));
					// A role has no hidden flag, so one the draft leaves out is dropped from the copy: the claim gate only
					// lets a draft leave out a role that ended before the earliest role shown.
					return {
						...item,
						hidden: false,
						description: bulletList(shown.bullets),
						roles: item.roles.flatMap((role) => {
							const drafted = roles.get(role.id);
							return drafted ? [{ ...role, description: bulletList(drafted.bullets) }] : [];
						}),
					};
				}),
			},
			projects: {
				...base.sections.projects,
				items: [
					...base.sections.projects.items.map((item) => {
						const shown = projects.get(item.id);
						return shown
							? { ...item, hidden: false, description: bulletList(shown.bullets) }
							: { ...item, hidden: true };
					}),
					...draft.projects
						.filter((item) => !baseProjects.has(item.id))
						.map((item) => ({
							id: stableId(`build-project:${item.id}`),
							hidden: false,
							name: item.name ?? "",
							period: "",
							website: { url: "", label: "", inlineLink: false },
							description: bulletList(item.bullets),
						})),
				],
			},
			skills: {
				...base.sections.skills,
				items: [
					...[...drafted.values()].map(({ name, keywords }) => {
						const known = skills.get(skillKey(name));
						return known
							? { ...known, hidden: false, keywords }
							: {
									id: stableId(`build-skill:${skillKey(name)}`),
									hidden: false,
									icon: "",
									iconColor: "",
									name,
									proficiency: "",
									level: 0,
									keywords,
								};
					}),
					...base.sections.skills.items
						.filter((item) => !drafted.has(skillKey(item.name)))
						.map((item) => ({ ...item, hidden: true })),
				],
			},
		},
	};
}
