import { describe, expect, it } from "vite-plus/test";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { resumeRecord } from "./records";

const record = {
	id: "resume",
	name: "Resume",
	data: defaultResumeData,
	createdAt: new Date(),
	updatedAt: new Date(),
};

describe("resumeRecord resumePages", () => {
	it("keeps the resume's own page length", () => {
		expect(resumeRecord.parse({ ...record, resumePages: 3 }).resumePages).toBe(3);
		expect(resumeRecord.parse({ ...record, resumePages: null }).resumePages).toBeNull();
	});

	it("treats a missing or invalid length as no override", () => {
		expect(resumeRecord.parse(record).resumePages).toBeUndefined();
		expect(resumeRecord.parse({ ...record, resumePages: 150 }).resumePages).toBeNull();
		expect(resumeRecord.parse({ ...record, resumePages: 0 }).resumePages).toBeNull();
		expect(resumeRecord.parse({ ...record, resumePages: 1.5 }).resumePages).toBeNull();
		expect(resumeRecord.parse({ ...record, resumePages: "3" }).resumePages).toBeNull();
	});
});
