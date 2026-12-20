import type { Refusal } from "@reactive-resume/resume/claim-gate";
import type { Draft, DraftBullet, EditorRewrite, EditorSwap, FitMove } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { htmlToMarkdown } from "@reactive-resume/resume/markdown";
import { editorRewriteSchema, editorSwapSchema, fitMoveSchema } from "@reactive-resume/schema/build";
import { tolerant } from "../ai/tolerant";
import { UNREADABLE_REPLY_ERROR_CHARS } from "./limits";

/**
 * Whole-bullet changes to a draft, the only changes the fit steps and the editor may make: a fit try removes and adds
 * whole bullets, the editor rewrites whole bullets and swaps at most one project. Pure: each one returns the changed
 * draft, or the reasons it refused, and changes nothing it refused.
 */

/** Where a bullet list sits: an experience item, one of its roles, or a project item. */
export type ListPlace = { kind: "experience" | "project"; itemId: string; roleId: string | null };
type BulletList = ListPlace & { bullets: DraftBullet[] };

/** Every bullet list of a draft, in page order, as live references into it. */
export function bulletLists(draft: Draft): BulletList[] {
	return [
		...draft.experience.flatMap((item) => [
			{ kind: "experience" as const, itemId: item.id, roleId: null, bullets: item.bullets },
			...item.roles.map((role) => ({
				kind: "experience" as const,
				itemId: item.id,
				roleId: role.id,
				bullets: role.bullets,
			})),
		]),
		...draft.projects.map((item) => ({
			kind: "project" as const,
			itemId: item.id,
			roleId: null,
			bullets: item.bullets,
		})),
	];
}

const allBullets = (draft: Draft) => bulletLists(draft).flatMap((list) => list.bullets);

/** The fact ids the draft's bullets cite: the facts on the page. */
export const citedFacts = (draft: Draft) => new Set(allBullets(draft).flatMap((bullet) => bullet.factIds));

/** A new id from `stem`, unused by any bullet in `used`, which it joins. */
function freshId(stem: string, used: Set<string>) {
	let id = stem;
	for (let n = 1; used.has(id);) id = `${stem}-${++n}`;
	used.add(id);
	return id;
}

/**
 * The draft with every bullet id unique, so a move or a rewrite names one bullet: the first bullet with an id keeps
 * it, a later one with the same id gets the id with a number after it. Text, facts and places never change.
 */
export function withUniqueBulletIds(draft: Draft): Draft {
	const next = structuredClone(draft);
	const used = new Set<string>();
	for (const list of bulletLists(next)) for (const bullet of list.bullets) bullet.id = freshId(bullet.id, used);
	return next;
}

const shown = (value: unknown) => JSON.stringify(value).slice(0, UNREADABLE_REPLY_ERROR_CHARS);

const NOT_A_MOVE =
	'A move removes one whole bullet ({ "remove": id }) or adds one ({ "add": { itemId, roleId, after, text, factIds } }); nothing else changes, and no kept bullet changes a word.';

/**
 * Applies a fit try's moves in order: each removes or adds one whole bullet. Refused, and nothing applied, when a
 * move has any other shape, names a bullet, item or role the draft doesn't have, or adds a bullet citing a fact the
 * page already states (that would be a kept bullet written again), or a fact of a bullet an earlier try removed, in
 * other words than that bullet's. New bullets get ids no bullet has; the removed bullets come back with the moves.
 */
export function applyMoves(
	draft: Draft,
	raw: readonly unknown[],
	stem: string,
	/** The texts of bullets earlier tries of the same step removed, by the facts they cite. */
	removedBefore: ReadonlyMap<string, readonly string[]> = new Map(),
	removedIds: ReadonlySet<string> = new Set(),
) {
	const next = structuredClone(draft);
	const onPage = citedFacts(draft);
	const used = new Set([...removedIds, ...allBullets(next).map((bullet) => bullet.id)]);
	const refusals: Refusal[] = [];
	const moves: FitMove[] = [];
	const removed: DraftBullet[] = [];
	const lists = () => bulletLists(next);
	for (const entry of raw) {
		const parsed = tolerant(fitMoveSchema).safeParse(entry);
		if (!parsed.success) {
			refusals.push({ rule: NOT_A_MOVE, text: shown(entry) });
			continue;
		}
		const move = parsed.data;
		if ("remove" in move) {
			const list = lists().find((candidate) => candidate.bullets.some((bullet) => bullet.id === move.remove));
			if (!list) {
				refusals.push({ rule: `A move removes a bullet the draft doesn't have: "${move.remove}".`, text: shown(move) });
				continue;
			}
			removed.push(
				...list.bullets.splice(
					list.bullets.findIndex((bullet) => bullet.id === move.remove),
					1,
				),
			);
			moves.push(move);
			continue;
		}
		const { itemId, roleId, after, text, factIds } = move.add;
		const list = lists().find((candidate) => candidate.itemId === itemId && candidate.roleId === roleId);
		if (!list) {
			refusals.push({
				rule: "A bullet is added to an item or a role the draft shows, by its id; a role's bullets go on the role.",
				text: shown(move),
			});
			continue;
		}
		const at = after === null ? 0 : list.bullets.findIndex((bullet) => bullet.id === after) + 1;
		if (after !== null && at === 0) {
			refusals.push({
				rule: `An added bullet goes after a bullet of the same item or role: "${after}" isn't one.`,
				text: shown(move),
			});
			continue;
		}
		const stated = factIds.filter((id) => onPage.has(id));
		if (stated.length) {
			refusals.push({
				rule: `An added bullet states facts the page doesn't state yet; ${stated.map((id) => `"${id}"`).join(", ")} already on the page. A bullet on the page is kept or removed whole, never written again.`,
				text,
			});
			continue;
		}
		const reworded = factIds.filter((id) => removedBefore.has(id) && !removedBefore.get(id)?.includes(text));
		if (reworded.length) {
			refusals.push({
				rule: `An added bullet cites ${reworded.map((id) => `"${id}"`).join(", ")}, the fact of a bullet removed earlier in this fit: it comes back only word for word, never reworded.`,
				text,
			});
			continue;
		}
		list.bullets.splice(at, 0, { id: freshId(stem, used), text, factIds });
		moves.push(move);
	}
	return refusals.length ? { refusals, draft, moves: [], removed: [] } : { refusals, draft: next, moves, removed };
}

const NOT_A_REWRITE =
	'A rewrite replaces one whole bullet: { "bulletId", "text", "factIds" }, and nothing else on the page changes.';
const NOT_A_SWAP =
	'A project swap is one object: { "out": a shown project\'s id, "in": { "id", "name", "bullets": [{ "text", "factIds" }] }, "why" }.';

/**
 * Applies the editor's rewrites by bullet id and its one project swap. Refused, and nothing applied, when a rewrite
 * isn't one whole bullet of the draft, names a bullet twice or drops a fact the bullet cited, or when the swap isn't
 * one project shown giving its place to one not shown.
 */
export function applyEditorChanges(draft: Draft, raw: { rewrites: readonly unknown[]; swap: unknown }) {
	const next = structuredClone(draft);
	const refusals: Refusal[] = [];
	const rewrites: EditorRewrite[] = [];
	const bullets = new Map(allBullets(next).map((bullet) => [bullet.id, bullet]));
	const done = new Set<string>();
	for (const entry of raw.rewrites) {
		const parsed = tolerant(editorRewriteSchema).safeParse(entry);
		if (!parsed.success) {
			refusals.push({ rule: NOT_A_REWRITE, text: shown(entry) });
			continue;
		}
		const rewrite = parsed.data;
		const bullet = bullets.get(rewrite.bulletId);
		if (!bullet) {
			refusals.push({
				rule: `A rewrite names a bullet the draft doesn't have: "${rewrite.bulletId}".`,
				text: rewrite.text,
			});
			continue;
		}
		if (done.has(rewrite.bulletId)) {
			refusals.push({ rule: `The bullet "${rewrite.bulletId}" is rewritten twice.`, text: rewrite.text });
			continue;
		}
		done.add(rewrite.bulletId);
		const dropped = bullet.factIds.filter((id) => !rewrite.factIds.includes(id));
		if (dropped.length) {
			refusals.push({
				rule: `A rewrite keeps every fact of the bullet and cites it: ${dropped.map((id) => `"${id}"`).join(", ")} dropped.`,
				text: rewrite.text,
			});
			continue;
		}
		bullet.text = rewrite.text;
		bullet.factIds = rewrite.factIds;
		rewrites.push(rewrite);
	}

	let swap: EditorSwap | null = null;
	if (raw.swap !== null && raw.swap !== undefined) {
		const parsed = tolerant(editorSwapSchema).safeParse(raw.swap);
		const at = parsed.success ? next.projects.findIndex((item) => item.id === parsed.data.out) : -1;
		if (!parsed.success) refusals.push({ rule: NOT_A_SWAP, text: shown(raw.swap) });
		else if (at < 0)
			refusals.push({
				rule: `The swap takes out a project the draft doesn't show: "${parsed.data.out}".`,
				text: shown(raw.swap),
			});
		else if (next.projects.some((item) => item.id === parsed.data.in.id))
			refusals.push({
				rule: `The swap brings in a project the draft already shows: "${parsed.data.in.id}".`,
				text: shown(raw.swap),
			});
		else {
			swap = parsed.data;
			const used = new Set(allBullets(next).map((bullet) => bullet.id));
			next.projects[at] = {
				id: parsed.data.in.id,
				...(parsed.data.in.name !== undefined ? { name: parsed.data.in.name } : {}),
				bullets: parsed.data.in.bullets.map((bullet) => ({ ...bullet, id: freshId("swap", used) })),
			};
		}
	}
	return refusals.length ? { refusals, draft, rewrites: [], swap: null } : { refusals, draft: next, rewrites, swap };
}

/**
 * The draft as a fit try or the editor reads it: each shown item with its company or name and title from the base
 * (the draft can't change those), and its bullets with their ids and facts.
 */
export function draftView(draft: Draft, base: ResumeData) {
	const experience = new Map(base.sections.experience.items.map((item) => [item.id, item]));
	const projects = new Map(base.sections.projects.items.map((item) => [item.id, item]));
	return {
		headline: draft.headline,
		summary: draft.summary,
		experience: draft.experience.map((item) => {
			const known = experience.get(item.id);
			return {
				id: item.id,
				company: known?.company ?? "",
				position: known?.position ?? "",
				period: known?.period ?? "",
				bullets: item.bullets,
				roles: item.roles.map((role) => {
					const knownRole = known?.roles.find((entry) => entry.id === role.id);
					return {
						id: role.id,
						position: knownRole?.position ?? "",
						period: knownRole?.period ?? "",
						bullets: role.bullets,
					};
				}),
			};
		}),
		projects: draft.projects.map((item) => ({
			id: item.id,
			name: projects.get(item.id)?.name ?? item.name ?? "",
			bullets: item.bullets,
		})),
		skills: draft.skills,
	};
}

/** The base's project items the draft doesn't show: what the editor may swap in, besides a new one from facts. */
export const projectsNotShown = (draft: Draft, base: ResumeData) => {
	const shownIds = new Set(draft.projects.map((item) => item.id));
	return base.sections.projects.items
		.filter((item) => !shownIds.has(item.id))
		.map((item) => ({ id: item.id, name: item.name, text: htmlToMarkdown(item.description) }));
};
