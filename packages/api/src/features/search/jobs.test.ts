import type { ExperienceItem, ResumeData } from "@reactive-resume/schema/resume/data";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { parseResumeData } from "@reactive-resume/schema/resume/data";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { jobsOf } from "./jobs";
import { SCORE_JOBS_MAX } from "./limits";

const item = (company: string, position: string, period: string, values: Partial<ExperienceItem> = {}) => ({
	id: `${company}-${position}`,
	hidden: false,
	company,
	position,
	period,
	location: "",
	website: { url: "", label: "", inlineLink: false },
	description: "",
	roles: [],
	...values,
});
const role = (position: string, period: string) => ({ id: position, position, period, description: "" });
const resume = (items: object[], values: object = {}) =>
	parseResumeData({
		...defaultResumeData,
		sections: {
			...defaultResumeData.sections,
			experience: { ...defaultResumeData.sections.experience, items },
		},
		...values,
	});
const experience = (items: object[], hidden = false) => ({
	...defaultResumeData.sections.experience,
	id: "earlier",
	type: "experience",
	title: "Earlier experience",
	hidden,
	items,
});

describe("the jobs of a resume", () => {
	it("are its jobs with title, company and period, newest first, whatever order the resume has them in", () => {
		const data = resume([
			item("Quillhaven", "Administrator", "2013 – 2016"),
			item("Larkfield", "Lead engineer", "Mar 2020 – Present"),
			item("Undated", "Advisor", ""),
			item("Tidewell", "Engineer", "Jun 2016 – Feb 2020"),
		]);
		expect(jobsOf(data)).toEqual([
			{ title: "Lead engineer", company: "Larkfield", period: "Mar 2020 – Present" },
			{ title: "Engineer", company: "Tidewell", period: "Jun 2016 – Feb 2020" },
			{ title: "Administrator", company: "Quillhaven", period: "2013 – 2016" },
			{ title: "Advisor", company: "Undated", period: "" },
		]);
	});

	it("put one without an end date with the present ones", () => {
		const data = resume([item("Ended", "Engineer", "2015 – 2024"), item("Open", "Engineer", "2019")]);
		expect(jobsOf(data).map(({ company }) => company)).toEqual(["Open", "Ended"]);
	});

	it("name each role held at a company, with the company's dates when a role has none", () => {
		const roles = [role("Lead", "2020 – Present"), role("Engineer", ""), role("", "2001 – 2002")];
		expect(jobsOf(resume([item("Larkfield", "Lead", "2017 – Present", { roles })]))).toEqual([
			{ title: "Lead", company: "Larkfield", period: "2020 – Present" },
			{ title: "Engineer", company: "Larkfield", period: "2017 – Present" },
		]);
	});

	it("add the time at a company when its roles leave some of it out", () => {
		const at = (period: string, ...roles: ReturnType<typeof role>[]) =>
			jobsOf(resume([item("Larkfield", "", period, { roles })])).map((job) => job.period);
		expect(at("2010 – Present", role("Lead", "2020 – Present"))).toEqual(["2020 – Present", "2010 – Present"]);
		expect(at("2010 – 2024", role("Lead", "2010 – 2020"))).toEqual(["2010 – 2024", "2010 – 2020"]);
		expect(at("2010 – 2024", role("Lead", "2015 – 2024"), role("Engineer", "2010 – 2015"))).toHaveLength(2);
		expect(at("", role("Lead", "2015 – 2024"))).toEqual(["2015 – 2024"]);
	});

	it("include a custom experience section, and leave out hidden jobs, hidden sections and drafts", () => {
		const customSections = [
			experience([item("Quillhaven", "Administrator", "2013 – 2016")]),
			{ ...experience([item("Secret", "Spy", "2000 – 2001")], true), id: "hidden" },
		];
		const items = [
			item("Larkfield", "Lead", "2020 – Present"),
			item("Hidden", "Clerk", "2010 – 2011", { hidden: true }),
			item("", "Draft", "2012 – 2013"),
		];
		expect(jobsOf(resume(items, { customSections })).map(({ company }) => company)).toEqual([
			"Larkfield",
			"Quillhaven",
		]);
	});

	it("are none on a resume without any", () => {
		expect(jobsOf(resume([]))).toEqual([]);
	});

	it("hold nothing else of the resume", () => {
		// Every word but the titles, companies and dates of its jobs becomes a marker.
		const marked = (value: unknown, key = ""): unknown => {
			if (typeof value === "string")
				return ["position", "company", "period"].includes(key) ? value : `PRIVATE ${value}`;
			if (Array.isArray(value)) return value.map((entry) => marked(entry));
			if (value === null || typeof value !== "object") return value;
			return Object.fromEntries(
				Object.entries(value).map(([name, entry]) => [name, name === "dates" ? entry : marked(entry, name)]),
			);
		};
		const { experience: jobs, ...others } = sampleResumeData.sections;
		const data = {
			...sampleResumeData,
			basics: marked(sampleResumeData.basics),
			summary: marked(sampleResumeData.summary),
			sections: { ...(marked(others) as object), experience: marked(jobs) },
		} as ResumeData;
		const sent = jobsOf(data);
		expect(sent.length).toBeGreaterThan(1);
		for (const job of sent) expect(Object.keys(job)).toEqual(["title", "company", "period"]);
		expect(JSON.stringify(sent)).not.toContain("PRIVATE");
	});

	it("are the 20 newest of any number, in order", () => {
		const years = fc.tuple(fc.integer({ min: 1960, max: 2020 }), fc.integer({ min: 0, max: 5 }));
		fc.assert(
			fc.property(fc.array(years, { maxLength: 40 }), (spans) => {
				const items = spans.map(([start, length], at) => item(`C${at}`, "Engineer", `${start} – ${start + length}`));
				const ends = jobsOf(resume(items)).map(({ period }) => Number(period.slice(-4)));
				const newest = spans.map(([start, length]) => start + length).sort((a, b) => b - a);
				expect(ends).toEqual(newest.slice(0, SCORE_JOBS_MAX));
			}),
			{ numRuns: 50 },
		);
	});
});
