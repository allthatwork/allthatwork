import type { FitOutput } from "./fit";
import type { Draft, DraftBullet, TriageEdit } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { filterItems } from "@reactive-resume/pdf/filtering";
import { stableId } from "@reactive-resume/utils/string";
import { StepFailed } from "../runs/procedure";
import { bulletLists } from "./moves";

export const UNSEEN = "the bullet is missing from the rendered resume";

// PDF extraction splits words and ligatures across spans, lines and pages.
const compact = (text: string) => text.normalize("NFKC").replace(/[\s\u00ad]+/gu, "");

/** Match the renderer's own filtering first. Words in another job cannot make a hidden role visible. */
export function reviewBullets(draft: Draft, data: ResumeData, pages: readonly string[]) {
	const layout = new Set(
		data.metadata.layout.pages.flatMap((page) => (page.fullWidth ? page.main : [...page.main, ...page.sidebar])),
	);
	const { experience, projects } = data.sections;
	const jobs = new Map(filterItems(experience.items, "experience").map((item) => [item.id, item]));
	const visibleProjects = new Set(filterItems(projects.items, "projects").map((item) => item.id));
	const text = compact(pages.join(""));
	const result = new Map<string, DraftBullet & { visible: boolean }>();
	for (const list of bulletLists(draft)) {
		const job = jobs.get(list.itemId);
		const shown =
			list.kind === "project"
				? layout.has("projects") &&
					!projects.hidden &&
					(visibleProjects.has(list.itemId) || visibleProjects.has(stableId(`build-project:${list.itemId}`)))
				: layout.has("experience") &&
					!experience.hidden &&
					!!job &&
					(list.roleId === null || job.roles.some((role) => role.id === list.roleId));
		for (const bullet of list.bullets) {
			const words = compact(bullet.text);
			result.set(bullet.id, { ...bullet, visible: shown && !!words && text.includes(words) });
		}
	}
	return result;
}

/** Validate the entire staged delta, including fit additions, removals, and previously saved steps. */
export function checkReviewedBullets(
	first: FitOutput,
	fit: FitOutput,
	edits: readonly TriageEdit[],
	pages: readonly string[],
) {
	const data = fit.candidate;
	if (!data || fit.sha256 === first.sha256) throw new StepFailed("No changed bullet reached the PDF.");
	const before = reviewBullets(first.draft, data, first.pageText);
	const after = reviewBullets(fit.draft, data, pages);
	for (const edit of edits) {
		if (after.get(edit.bulletId)?.text !== edit.text)
			throw new StepFailed("Fitting removed a bullet changed by triage.");
	}
	for (const [id, bullet] of before) {
		if (bullet.text !== after.get(id)?.text && !bullet.visible) throw new StepFailed(UNSEEN);
	}
	// If the words already appeared elsewhere, that occurrence cannot stand in for a missing rewrite.
	const rendered = compact(fit.pageText.join(""));
	const reviewed = compact(pages.join(""));
	for (const [id, bullet] of after) {
		if (bullet.text === before.get(id)?.text) continue;
		const words = compact(bullet.text);
		if (!bullet.visible || reviewed.split(words).length < rendered.split(words).length) throw new StepFailed(UNSEEN);
	}
}
