import type { ExperienceItem, ResumeData } from "@reactive-resume/schema/resume/data";
import type { ResumeDates } from "@reactive-resume/schema/resume/dates";
import { and, eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { filterItems } from "@reactive-resume/pdf/filtering";
import { sortSectionItemsByPeriod } from "@reactive-resume/resume/section-sort";
import { careerService } from "../career/service";
import { latestPlainResumeId } from "../documents/latest-plain";
import { parseStoredResumeData } from "../resume/resume-data-validation";
import { SCORE_JOBS_MAX } from "./limits";

/** Whether the roles held at a company reach from the first to the last day of the time there. */
const coversTenure = ({ dates, roles }: ExperienceItem) => {
	const start = (held: ResumeDates | undefined) => held?.start ?? "";
	// Without an end date it runs until today, after any month.
	const end = (held: ResumeDates | undefined) => (held?.present ? "" : held?.end) || "today";
	const held = roles.map((role) => (role.period ? role.dates : dates));
	return held.some((role) => start(role) <= start(dates)) && held.some((role) => end(role) >= end(dates));
};

/**
 * The jobs a resume shows, newest first, one for each role held at a company, and one for the time there when
 * the roles leave some of it out. Only their title, company and period:
 * Knowledge is the evidence, so nothing else a resume claims may reach a score.
 */
export function jobsOf({ sections, customSections, metadata }: ResumeData) {
	const shown = [sections.experience, ...customSections.filter((section) => section.type === "experience")]
		.filter((section) => !section.hidden)
		.flatMap((section) => filterItems(section.items as ExperienceItem[], "experience"));
	const jobs = shown.flatMap((item) =>
		[...item.roles, ...(item.roles.length && (!item.period || coversTenure(item)) ? [] : [item])].map((role) => {
			// A role without dates of its own was held for the time at the company.
			const { period, dates } = role.period ? role : item;
			return {
				id: role.id,
				title: role.position,
				company: item.company,
				period,
				// One without an end date runs until today, so it sorts with the present ones.
				dates: dates && { ...dates, present: dates.present || !dates.end },
			};
		}),
	);
	return sortSectionItemsByPeriod(jobs, metadata.page.locale)
		.items.slice(0, SCORE_JOBS_MAX)
		.map(({ title, company, period }) => ({ title, company, period }));
}
export type Job = ReturnType<typeof jobsOf>[number];

/** The jobs on the resume rules' base resume, or without one on the resume a build would start from. */
export async function resumeJobs(userId: string): Promise<Job[]> {
	const { baseResumeId } = await careerService.resumeRules(userId);
	const id = baseResumeId ?? (await latestPlainResumeId(userId));
	if (!id) return [];
	const [resume] = await db
		.select({ data: tables.resume.data })
		.from(tables.resume)
		.where(and(eq(tables.resume.id, id), eq(tables.resume.userId, userId)));
	if (!resume) return [];
	try {
		return jobsOf(parseStoredResumeData(resume.data));
	} catch {
		// The jobs only add the years: a resume that can't be read must not stop every search.
		return [];
	}
}
