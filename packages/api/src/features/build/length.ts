import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { ResumeMeasure } from "@reactive-resume/pdf/measure";
import type { Draft } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { env } from "@reactive-resume/env/server";
import { requiredTitleLines } from "@reactive-resume/resume/claim-gate";
import { templateLayouts } from "@reactive-resume/schema/templates";
import { measureRenderedResume } from "../resume/measure";
import { pageCount, percent } from "./errors";
import { PAGES_TAKEN_DECIMALS } from "./limits";
import { bulletLists } from "./moves";
import { fittedData } from "./reviewed-data";

type Length = ResumeMeasure["checks"]["length"];

/** The length check as a failed step's error and the writer read it. */
export const lengthText = (length: Length) =>
	`length (${pageCount(length.pageCount)} for a target of ${length.targetPages}; the last page ${percent.format(length.lastPageFill)} full, at least ${percent.format(length.minLastPageFill)} needed)`;

/** The base resume's name for a failed step's error, when setup saved it. The run's own reader never shows it. */
export const baseNamed = (setup: SetupOutput) => (setup.baseName ? [`base resume "${setup.baseName}"`] : []);

/** The smallest draft the claim gate could pass: the entries it requires, without a bullet, a project or a skill. */
export function smallestDraft({ base, resumeRules }: Pick<SetupOutput, "base" | "resumeRules">): Draft {
	const experience = new Map<string, Draft["experience"][number]>();
	for (const { itemId, roleId } of requiredTitleLines(base, resumeRules)) {
		const item = experience.get(itemId) ?? { id: itemId, bullets: [], roles: [] };
		if (roleId !== null) item.roles.push({ id: roleId, bullets: [] });
		experience.set(itemId, item);
	}
	return { headline: "Headline", summary: "Summary", experience: [...experience.values()], projects: [], skills: [] };
}

/**
 * How many pages the smallest draft's render fills: what the writer doesn't write. Null in two columns, where a page is
 * as full as its longer column and that says nothing about the room in the other.
 */
export function pagesTaken({ fills }: Length, { template, layout }: ResumeData["metadata"]) {
	const sidebar = layout.pages.some((page) => !page.fullWidth && page.sidebar.length > 0);
	if (sidebar && templateLayouts[template].columns !== 1) return null;
	return Number(fills.reduce((sum, fill) => sum + fill, 0).toFixed(PAGES_TAKEN_DECIMALS));
}

/** The draft with every bullet list cut to its shortest bullet: the shortest a fit step can make it. */
export function shortestBullets(draft: Draft): Draft {
	const next = structuredClone(draft);
	for (const { bullets } of bulletLists(next))
		bullets.splice(0, bullets.length, ...bullets.toSorted((a, b) => a.text.length - b.text.length).slice(0, 1));
	return next;
}

/**
 * The length of a draft that is never written to the copy, or null when it can't be rendered: this only finds out
 * early that a length is out of reach, so a render that fails here never fails the step.
 */
export async function lengthOf(
	{ signal }: Pick<StepContext, "signal">,
	setup: SetupOutput,
	draft: Draft,
	metadata: ResumeData["metadata"],
): Promise<Length | null> {
	try {
		const { measure } = await measureRenderedResume({
			data: fittedData(setup, draft, metadata),
			targetPages: setup.pageTarget,
			minLastPageFill: setup.resumeRules.lastPageFill,
			uploadOrigin: env.APP_URL,
			signal,
		});
		return measure.checks.length;
	} catch {
		signal.throwIfAborted();
		return null;
	}
}
