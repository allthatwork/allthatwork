import type { Draft, DraftBullet } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { parseDocument } from "htmlparser2";
import { assertRichTextComplexity } from "@reactive-resume/schema/resume/limits";
import { escapeHtml, stableId } from "@reactive-resume/utils/string";
import { htmlToMarkdown, markdownText } from "./markdown";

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

/** The tags that part words where they start and end. Every other one, such as bold or a link, stands inside a word. */
const PARTS_WORDS = new Set(
	"address article aside blockquote br dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table tbody td tfoot th thead tr ul".split(
		" ",
	),
);
/** Text that ends a sentence or a clause, with what closes after it. */
const ENDED = /[\p{Terminal_Punctuation}\u2026][\p{Pe}\p{Pf}"']*$/u;

/**
 * The resume's summary as one line of plain text, as the claim gate wants a draft's: the words of its HTML without the
 * formatting, hidden characters left out, and a full stop after a list item that has no end of its own. A draft with
 * this summary has the person's own, whose numbers the claim gate takes as they are.
 */
export function summaryText({ summary }: Pick<ResumeData, "summary">) {
	assertRichTextComplexity(summary.content);
	let text = "";
	/** Where the open list item's words start, or null outside one. */
	let item: number | null = null;
	const endItem = () => {
		if (item !== null && text.slice(item).trim() && !ENDED.test(text.trimEnd())) text = `${text.trimEnd()}.`;
	};
	const read = (nodes: ReturnType<typeof parseDocument>["children"]) => {
		for (const node of nodes) {
			if (node.type === "text") text += node.data.replace(/\p{Cf}/gu, "").replace(/[\s\p{Cc}]+/gu, " ");
			if (!("name" in node) || !("children" in node) || node.type !== "tag") continue;
			// A list inside an item ends the item's own sentence, and the item goes on after it.
			const list = node.name === "ul" || node.name === "ol";
			const outer = item;
			if (list) endItem();
			if (PARTS_WORDS.has(node.name)) text += " ";
			if (node.name === "li") item = text.length;
			read(node.children);
			if (node.name === "li") endItem();
			if (PARTS_WORDS.has(node.name)) text += " ";
			if (list || node.name === "li") item = outer === null ? null : text.length;
		}
	};
	read(parseDocument(summary.content).children);
	return text.replace(/ +/g, " ").trim();
}

const skillKey = (name: string) => name.trim().toLowerCase();

/**
 * The base resume with the draft written in: the headline, the summary, each shown item's and role's bullets, which
 * experience and project items show, the skills, and the new project items. Every other field stays as the base has
 * it: an item's or a role's company, position, period, dates, location and link are never read from the draft, and
 * the draft can't add an experience item or a role. A role the draft leaves out is dropped. Jobs and roles keep the
 * base's order. The shown projects print in the draft's, the hidden ones after them; with `projectOrder: "base"` they
 * keep the base's, the new ones last, and a skill the base has keeps the base's capitals in its name, as builds did
 * before.
 */
export function applyDraft(
	base: ResumeData,
	draft: Draft,
	{ projectOrder = "draft" }: { projectOrder?: "draft" | "base" | undefined } = {},
): ResumeData {
	const experience = new Map(draft.experience.map((item) => [item.id, item]));
	const baseProjects = new Map(base.sections.projects.items.map((item) => [item.id, item]));
	const shownProjects = new Map(
		draft.projects.map((item) => [
			item.id,
			{
				...(baseProjects.get(item.id) ?? {
					id: stableId(`build-project:${item.id}`),
					name: item.name ?? "",
					period: "",
					website: { url: "", label: "", inlineLink: false },
				}),
				hidden: false,
				description: bulletList(item.bullets),
			},
		]),
	);
	const hiddenProjects = base.sections.projects.items
		.filter((item) => !shownProjects.has(item.id))
		.map((item) => ({ ...item, hidden: true }));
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
				items:
					projectOrder === "draft"
						? [...shownProjects.values(), ...hiddenProjects]
						: [
								...base.sections.projects.items.map((item) => shownProjects.get(item.id) ?? { ...item, hidden: true }),
								...[...shownProjects].flatMap(([id, item]) => (baseProjects.has(id) ? [] : [item])),
							],
			},
			skills: {
				...base.sections.skills,
				items: [
					...[...drafted.values()].map(({ name, keywords }) => {
						const known = skills.get(skillKey(name));
						return known
							? { ...known, name: projectOrder === "draft" ? name : known.name, hidden: false, keywords }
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

/** Scripts written without spaces between words. */
export const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

/**
 * How many words the resume prints of what a draft writes besides the headline: the summary, the bullets of jobs, roles
 * and projects, and the skills' names and keywords. Null in a script that doesn't put spaces between words.
 */
export function writtenWords({ summary, sections, metadata }: ResumeData) {
	const printed = new Set(
		metadata.layout.pages.flatMap((page) => [...page.main, ...(page.fullWidth ? [] : page.sidebar)]),
	);
	const shown = <Item extends { hidden: boolean }>(id: string, section: { hidden: boolean; items: Item[] }) =>
		printed.has(id) && !section.hidden ? section.items.filter((item) => !item.hidden) : [];
	const plain = (html: string) => markdownText(htmlToMarkdown(html));
	const text = [
		printed.has("summary") && !summary.hidden ? plain(summary.content) : "",
		...shown("experience", sections.experience).flatMap((item) =>
			[item, ...item.roles].map((entry) => plain(entry.description)),
		),
		...shown("projects", sections.projects).map((item) => plain(item.description)),
		...shown("skills", sections.skills).flatMap((item) => [item.name, ...item.keywords]),
	].join("\n");
	return UNSPACED.test(text) ? null : text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}
