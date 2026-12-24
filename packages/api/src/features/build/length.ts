import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { ResumeMeasure } from "@reactive-resume/pdf/measure";
import type { Draft } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { env } from "@reactive-resume/env/server";
import { writtenWords } from "@reactive-resume/resume/build-draft";
import { requiredTitleLines } from "@reactive-resume/resume/claim-gate";
import { templateLayouts } from "@reactive-resume/schema/templates";
import { measureRenderedResume } from "../resume/measure";
import { parseWritableResumeData } from "../resume/resume-data-validation";
import { pageCount, percent } from "./errors";
import {
	BUDGET_BASE_WORDS_MIN,
	BUDGET_FULL_PAGE_FILL,
	BUDGET_LAST_PAGE_AIM,
	BUDGET_WORDS_MIN,
	BUDGET_WORDS_STEP,
} from "./limits";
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

const total = (fills: readonly number[]) => fills.reduce((sum, fill) => sum + fill, 0);
const filled = ({ fills }: Length) => total(fills);

/** How full a page before the last one comes out: as full as the base's own are, or a constant when it has one page. */
function fullPageFill({ fills }: Length) {
	const before = fills.slice(0, -1);
	return before.length ? total(before) / before.length : BUDGET_FULL_PAGE_FILL;
}

/**
 * How many words the summary, the bullets and the skills may hold for the pages to come out full, or null when it can't
 * be worked out. The base says how many words a page of this template holds: its own words over what they fill, its
 * render less the smallest draft's. The room is what the smallest draft leaves of the pages before the last, each as
 * full as the base's own are (`fullPageFill`), and of the last up to the middle of its allowed range. Null in two
 * columns, where a page is as full as its longer column and that says nothing about the room in the other, for a base
 * with too few words to tell, and when the room is too small for a draft to have bullets.
 */
export function wordBudget(base: ResumeData, whole: Length, smallest: Length) {
	const { template, layout } = base.metadata;
	const sidebar = layout.pages.some((page) => !page.fullWidth && page.sidebar.length > 0);
	if (sidebar && templateLayouts[template].columns !== 1) return null;
	const words = writtenWords(base);
	const taken = filled(smallest);
	const written = filled(whole) - taken;
	if (words === null || words < BUDGET_BASE_WORDS_MIN || written <= 0) return null;
	const { targetPages, minLastPageFill } = smallest;
	const lastPage = minLastPageFill + (1 - minLastPageFill) * BUDGET_LAST_PAGE_AIM;
	const room = (targetPages - 1) * fullPageFill(whole) + lastPage - taken;
	const budget = Math.round((room * words) / written / BUDGET_WORDS_STEP) * BUDGET_WORDS_STEP;
	return budget >= BUDGET_WORDS_MIN ? budget : null;
}

/** The draft with every bullet list cut to its shortest bullet: the shortest a fit step can make it. */
export function shortestBullets(draft: Draft): Draft {
	const next = structuredClone(draft);
	for (const { bullets } of bulletLists(next))
		bullets.splice(0, bullets.length, ...bullets.toSorted((a, b) => a.text.length - b.text.length).slice(0, 1));
	return next;
}

/**
 * The length of a draft that is never written to the copy, or of the base as it stands (`draft` null). Null when it
 * can't be rendered: this only finds out early how long a resume gets, so a render that fails here never fails the step.
 */
export async function lengthOf(
	{ signal }: Pick<StepContext, "signal">,
	setup: SetupOutput,
	draft: Draft | null,
	metadata: ResumeData["metadata"],
): Promise<Length | null> {
	try {
		const { measure } = await measureRenderedResume({
			data: draft ? fittedData(setup, draft, metadata) : parseWritableResumeData({ ...setup.base, metadata }),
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
