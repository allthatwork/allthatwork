import type { FitOutput } from "./fit";
import type { ListPlace } from "./moves";
import type { RenderedList } from "@reactive-resume/pdf/measure";
import type { Draft, DraftBullet, TriageEdit } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { filterItems } from "@reactive-resume/pdf/filtering";
import { stableId } from "@reactive-resume/utils/string";
import { StepFailed } from "../runs/procedure";
import { bulletLists } from "./moves";

export const UNSEEN = "the bullet is missing from the rendered resume";

// PDF extraction splits words and ligatures across spans, lines and pages.
const compact = (text: string) => text.normalize("NFKC").replace(/[\s\u00ad]+/gu, "");

/** Match each draft list to its own drawn lines. Only bullet IDs leave the review step. */
export function reviewedBulletIds(
	fit: FitOutput,
	base: ResumeData,
	lists: readonly RenderedList[],
	pages: readonly string[],
) {
	const rendered = compact(fit.pageText.join(""));
	const reviewed = compact(pages.join(""));
	const occurrences = new Map<string, number>();
	for (const list of lists) {
		for (const text of list.bullets) {
			const words = compact(text);
			occurrences.set(words, (occurrences.get(words) ?? 0) + 1);
		}
	}
	const ids: string[] = [];
	for (const list of bulletLists(fit.draft)) {
		const section = list.kind === "project" ? "projects" : "experience";
		const id =
			list.kind === "project" && !base.sections.projects.items.some((item) => item.id === list.itemId)
				? stableId(`build-project:${list.itemId}`)
				: list.itemId;
		const matches = lists.filter(
			(drawn) => drawn.sectionId === section && drawn.itemId === id && drawn.roleId === list.roleId,
		);
		const drawn = matches[0]?.bullets;
		// A missing list item makes the position of repeated wording ambiguous.
		if (matches.length !== 1 || !drawn || drawn.length !== list.bullets.length) continue;
		for (const [index, bullet] of list.bullets.entries()) {
			const words = compact(bullet.text);
			if (!words || compact(drawn[index] ?? "") !== words) continue;
			// A duplicate elsewhere cannot stand in for an occurrence lost from the reviewer text.
			const count = rendered.split(words).length - 1;
			if (count >= (occurrences.get(words) ?? 1) && reviewed.split(words).length - 1 >= count) ids.push(bullet.id);
		}
	}
	return ids;
}

/** Match the renderer's own filtering first. Words in another job cannot make a hidden role visible. */
export function reviewBullets(
	draft: Draft,
	data: ResumeData,
	pages: readonly string[],
	ids: readonly string[] | undefined,
) {
	const seen = new Set(ids);
	const layout = new Set(
		data.metadata.layout.pages.flatMap((page) => (page.fullWidth ? page.main : [...page.main, ...page.sidebar])),
	);
	const { experience, projects } = data.sections;
	const jobs = new Map(filterItems(experience.items, "experience").map((item) => [item.id, item]));
	const shownProjects = new Map(filterItems(projects.items, "projects").map((item) => [item.id, item]));
	const text = compact(pages.join(""));
	const result = new Map<string, LocatedBullet>();
	for (const list of bulletLists(draft)) {
		const job = jobs.get(list.itemId);
		const project = shownProjects.get(list.itemId) ?? shownProjects.get(stableId(`build-project:${list.itemId}`));
		const role = job?.roles.find(({ id }) => id === list.roleId);
		const titles = list.kind === "project" ? [project?.name] : [job?.company, role?.position, job?.position];
		const shown =
			list.kind === "project"
				? layout.has("projects") && !projects.hidden && !!project
				: layout.has("experience") && !experience.hidden && !!job && (list.roleId === null || !!role);
		for (const bullet of list.bullets) {
			const words = compact(bullet.text);
			if (result.has(bullet.id)) throw new StepFailed(UNSEEN);
			result.set(bullet.id, {
				...bullet,
				place: list,
				titles: titles.flatMap((title) => title?.trim() || []),
				visible: seen.has(bullet.id) && shown && !!words && text.includes(words),
			});
		}
	}
	return result;
}

/** `titles`: the employer and the job titles, or the project's name, on the bullet's own entry. */
type LocatedBullet = DraftBullet & { place: ListPlace; titles: string[]; visible: boolean };

function samePlace(a: ListPlace, b: ListPlace) {
	return a.kind === b.kind && a.itemId === b.itemId && a.roleId === b.roleId;
}

function unchanged(bullet: LocatedBullet, other: LocatedBullet | undefined) {
	return bullet.text === other?.text && samePlace(bullet.place, other.place);
}

// Check the saved drafts themselves. An older worker could reuse an id between fit attempts.
export function hasRelocatedBullet(first: Draft, last: Draft) {
	const places = new Map<string, ListPlace>();
	for (const list of bulletLists(first)) for (const bullet of list.bullets) places.set(bullet.id, list);
	for (const list of bulletLists(last)) {
		for (const bullet of list.bullets) {
			const place = places.get(bullet.id);
			if (place && !samePlace(place, list)) return true;
		}
	}
	return false;
}

/** Validate the entire staged delta, including fit additions, removals, and previously saved steps. */
export function checkReviewedBullets(
	first: FitOutput,
	fit: FitOutput,
	edits: readonly TriageEdit[],
	firstIds: readonly string[] | undefined,
	ids: readonly string[],
) {
	const data = fit.candidate;
	if (!data || fit.sha256 === first.sha256) throw new StepFailed("No changed bullet reached the PDF.");
	const before = reviewBullets(first.draft, data, first.pageText, firstIds);
	const after = reviewBullets(fit.draft, data, fit.pageText, ids);
	for (const edit of edits) {
		if (after.get(edit.bulletId)?.text !== edit.text)
			throw new StepFailed("Fitting removed a bullet changed by triage.");
	}
	for (const [id, bullet] of before) {
		if (!unchanged(bullet, after.get(id)) && !bullet.visible) throw new StepFailed(UNSEEN);
	}
	for (const [id, bullet] of after) {
		if (!unchanged(bullet, before.get(id)) && !bullet.visible) throw new StepFailed(UNSEEN);
	}
}
