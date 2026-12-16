import { expect, it } from "vite-plus/test";
import { owningJob } from "./owning-job";

const jobs = [
	{ id: "job-a", resumeId: "copy-a", coverLetterId: "letter-a" },
	{ id: "job-b", resumeId: "copy-b", coverLetterId: null },
];

it("names the address's job only when it owns the resume or the letter", () => {
	expect(owningJob(jobs, "job-a", { resumeId: "copy-a" })?.id).toBe("job-a");
	expect(owningJob(jobs, "job-a", { coverLetterId: "letter-a" })?.id).toBe("job-a");
	// Another job's copy, a base resume, or a job's letter read as a resume: not owned.
	expect(owningJob(jobs, "job-a", { resumeId: "copy-b" })).toBeUndefined();
	expect(owningJob(jobs, "job-a", { resumeId: "base" })).toBeUndefined();
	expect(owningJob(jobs, "job-b", { coverLetterId: "letter-a" })).toBeUndefined();
});

it("names no job without one in the address or before the jobs load", () => {
	expect(owningJob(jobs, undefined, { resumeId: "copy-a" })).toBeUndefined();
	expect(owningJob(undefined, "job-a", { resumeId: "copy-a" })).toBeUndefined();
});
