import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import {
	letterRecord,
	letterVersionRecord,
	messageRecord,
	opportunityRecord,
	resumeRecord,
	resumeVersionRecord,
} from "./records";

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

it("leaves space to append after imported messages", () => {
	const message = { threadId: "thread", role: "user", uiMessage: {} };
	expect(messageRecord.safeParse({ ...message, sequence: 123 }).success).toBe(true);
	expect(messageRecord.safeParse({ ...message, sequence: 2147483647 }).success).toBe(false);
});

describe("resume and letter state", () => {
	const letter = {
		id: "letter",
		name: "Letter",
		recipient: "",
		content: "",
		style: copyCoverLetterStyle(defaultResumeData),
	};
	const defaults = {
		applicationId: null,
		trashedAt: null,
		archivedAt: null,
		autoName: false,
		autoSlug: false,
		hideContactDetails: false,
		allowWordDownload: false,
	};

	it("keeps what the export holds", () => {
		const trashedAt = "2026-11-10T09:00:00.000Z";
		const editedAt = "2026-11-09T09:00:00.000Z";
		const state = { applicationId: "job", autoName: true, autoSlug: true, hideContactDetails: true };
		const parsed = resumeRecord.parse({ ...record, ...state, allowWordDownload: true, trashedAt, editedAt });
		expect(parsed).toMatchObject({ ...state, allowWordDownload: true, archivedAt: null });
		expect(parsed.trashedAt).toEqual(new Date(trashedAt));
		expect(parsed.editedAt).toEqual(new Date(editedAt));
		expect(resumeRecord.parse({ ...record, archivedAt: trashedAt }).archivedAt).toEqual(new Date(trashedAt));
		expect(letterRecord.parse({ ...letter, trashedAt })).toMatchObject({
			trashedAt: new Date(trashedAt),
			archivedAt: null,
		});
	});

	it("reads an export without the fields as the defaults", () => {
		const parsed = resumeRecord.parse(record);
		expect(parsed).toMatchObject(defaults);
		expect(parsed.editedAt).toBeUndefined();
		expect(letterRecord.parse(letter)).toMatchObject({ trashedAt: null, archivedAt: null });
	});

	it("reads any invalid value as the default and never refuses the document", () => {
		// Coerced, `false`, `0` and `[1]` are dates in 1970 or 2001, and the next cleanup would delete the document.
		// Postgres refuses the year 0, which would fail the whole import.
		const notADate = fc.oneof(
			fc.constantFrom<unknown>(false, true, 0, 1, "", "yesterday", "2026-13-40", [1], "0000-01-01T00:00:00.000Z"),
			fc.constant("9999-12-31T23:59:59-05:00"),
			fc.anything().filter((value) => typeof value !== "string"),
		);
		const notABoolean = fc.anything().filter((value) => typeof value !== "boolean");
		const notAnId = fc.oneof(
			fc.constantFrom<unknown>("", "a".repeat(65)),
			fc.anything().filter((value) => typeof value !== "string"),
		);
		fc.assert(
			fc.property(notADate, notABoolean, notAnId, (date, flag, id) => {
				const parsed = resumeRecord.parse({
					...record,
					applicationId: id,
					trashedAt: date,
					archivedAt: date,
					editedAt: date,
					autoName: flag,
					autoSlug: flag,
					hideContactDetails: flag,
					allowWordDownload: flag,
				});
				expect(parsed).toMatchObject(defaults);
				expect(parsed.editedAt).toBeUndefined();
				expect(letterRecord.parse({ ...letter, trashedAt: date, archivedAt: date })).toMatchObject({
					trashedAt: null,
					archivedAt: null,
				});
			}),
		);
	});
});

describe("version records", () => {
	const version = {
		id: "version",
		kind: "sent",
		name: "Lumen",
		sessionId: "session",
		createdAt: "2026-02-03T04:05:06.000Z",
	};
	const resumeVersion = { ...version, resumeId: "resume", data: defaultResumeData };
	const letterVersion = {
		...version,
		coverLetterId: "letter",
		data: { name: "Letter", recipient: "", content: "<p>Hi</p>", style: copyCoverLetterStyle(defaultResumeData) },
	};

	it("keeps the document, kind, name, session and date", () => {
		const kept = { ...version, createdAt: new Date(version.createdAt) };
		expect(resumeVersionRecord.parse(resumeVersion)).toMatchObject({ ...kept, resumeId: "resume" });
		expect(letterVersionRecord.parse(letterVersion)).toMatchObject({ ...kept, coverLetterId: "letter" });
	});

	it("takes only the kinds each document has", () => {
		for (const kind of ["created", "auto", "named", "before-restore", "restored", "sent"]) {
			expect(resumeVersionRecord.safeParse({ ...resumeVersion, kind }).success).toBe(true);
			expect(letterVersionRecord.safeParse({ ...letterVersion, kind }).success).toBe(true);
		}
		for (const kind of ["import", "ai"]) {
			expect(resumeVersionRecord.safeParse({ ...resumeVersion, kind }).success).toBe(true);
			expect(letterVersionRecord.safeParse({ ...letterVersion, kind }).success).toBe(false);
		}
		for (const kind of ["later", null, undefined]) {
			expect(resumeVersionRecord.safeParse({ ...resumeVersion, kind }).success).toBe(false);
			expect(letterVersionRecord.safeParse({ ...letterVersion, kind }).success).toBe(false);
		}
	});

	it("drops an invalid name, session or date without refusing the version", () => {
		const bad = { name: 7, sessionId: "s".repeat(65), createdAt: null };
		const read = resumeVersionRecord.parse({ ...resumeVersion, ...bad });
		expect(read).toMatchObject({ name: null, sessionId: null });
		expect(read.createdAt).toBeUndefined();
	});

	it("refuses text Postgres can't keep, and only that", () => {
		const broken = fc.constantFrom("\u0000", "\ud800", "\udfff");
		const fine = fc.string({
			unit: fc.constantFrom("\\", "u0000", "ud800", '"', "\n", "é", "🧑🏽‍💻", "a"),
			maxLength: 12,
		});
		fc.assert(
			fc.property(fine, broken, fine, (before, bad, after) => {
				const name = (text: string) => ({
					...resumeVersion,
					data: { ...defaultResumeData, basics: { ...defaultResumeData.basics, name: text } },
				});
				expect(resumeVersionRecord.safeParse(name(before + after)).success).toBe(true);
				expect(resumeVersionRecord.safeParse(name(before + bad + after)).success).toBe(false);
			}),
		);
		expect(
			letterVersionRecord.safeParse({ ...letterVersion, data: { ...letterVersion.data, content: "a\u0000" } }).success,
		).toBe(false);
	});
});

describe("a found role's AI search result", () => {
	const role = { url: "https://jobs.example.test/1" };
	const assessment = {
		status: "failed",
		terms: null,
		openChecked: false,
		termsModel: null,
		textHash: "made-up",
		tries: 2,
		at: "2026-12-20T08:00:00.000Z",
	};

	it("comes back without the run that wrote it, which isn't in the archive", () => {
		expect(opportunityRecord.parse({ ...role, assessment: { ...assessment, runId: "run" } }).assessment).toEqual(
			assessment,
		);
	});

	it("is left out of a role that has none, or one that can't be read", () => {
		expect(opportunityRecord.parse(role).assessment).toBeNull();
		expect(opportunityRecord.parse({ ...role, assessment: { ...assessment, tries: "many" } })).toMatchObject({
			...role,
			assessment: null,
		});
	});
});
