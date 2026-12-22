import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import {
	applicationProfileRecord,
	applicationRecord,
	boardRecord,
	letterRecord,
	letterVersionRecord,
	messageRecord,
	opportunityRecord,
	resumeRecord,
	resumeVersionRecord,
	scheduleRecord,
	threadRecord,
	stageRecord,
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

it("keeps the AI search's conversation, and reads a missing or unknown procedure as none", () => {
	const thread = { id: "thread", scope: "career" };
	expect(threadRecord.parse({ ...thread, procedure: "role-search" }).procedure).toBe("role-search");
	for (const given of [{}, { procedure: null }, { procedure: "resume-package" }, { procedure: 7 }])
		expect(threadRecord.parse({ ...thread, ...given }).procedure).toBeNull();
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

	it("keeps a score with its strengths' text, and drops their fact ids: imported facts get new ones", () => {
		const scored = {
			...assessment,
			status: "scored",
			score: 84,
			note: "Close to your work.",
			gaps: ["No Rust yet"],
			scoreModel: "made-up",
			scoredAt: "2026-12-21T08:00:00.000Z",
		};
		const strengths = [{ text: "Runs Kubernetes", factIds: ["old-fact"] }];
		expect(opportunityRecord.parse({ ...role, assessment: { ...scored, strengths, runId: "run" } }).assessment).toEqual(
			{
				...scored,
				strengths: [{ text: "Runs Kubernetes", factIds: [] }],
			},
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

describe("an AI search schedule's cap", () => {
	const schedule = { id: "search", kind: "role-search", nextRunAt: "2030-01-01T00:00:00.000Z" };

	it("is kept when a schedule can hold it, and otherwise read as the default", () => {
		for (const cap of [1, 50])
			expect(scheduleRecord.parse({ ...schedule, postingsPerRun: cap }).postingsPerRun).toBe(cap);
		for (const cap of [undefined, null, 0, 51, 2.5, "20"])
			expect(scheduleRecord.parse({ ...schedule, postingsPerRun: cap }).postingsPerRun).toBeNull();
	});
});

describe("application stages", () => {
	const stage = { id: "s1", category: "closed", label: "Ghosted", color: "#8B6CC7", position: 6 };

	it("keeps a stage's name, color, order, outcome and removal", () => {
		const full = { ...stage, systemKey: null, closedReason: "no-response", retiredAt: "2026-10-01T00:00:00.000Z" };
		expect(stageRecord.parse(full)).toEqual({ ...full, retiredAt: new Date(full.retiredAt) });
	});

	it("reads a damaged color, order or outcome as the default, and an outcome only on a closed stage", () => {
		expect(stageRecord.parse({ ...stage, color: "red", position: "first", closedReason: "bored" })).toMatchObject({
			color: "#C36B5C",
			position: 0,
			closedReason: null,
		});
		expect(stageRecord.parse({ ...stage, category: "offer", closedReason: "accepted" }).closedReason).toBeNull();
	});

	it("keeps a stage removed when its date is damaged, and in use without one", () => {
		expect(stageRecord.parse({ ...stage, retiredAt: "someday" }).retiredAt).toBeInstanceOf(Date);
		expect(stageRecord.parse({ ...stage, retiredAt: null }).retiredAt).toBeNull();
		expect(stageRecord.parse(stage).retiredAt).toBeNull();
	});

	it("never reads a built-in stage as removed or with an outcome", () => {
		const builtIn = { ...stage, label: null, systemKey: "closed", closedReason: "accepted", retiredAt: "2026-10-01" };
		expect(stageRecord.parse(builtIn)).toMatchObject({ label: null, closedReason: null, retiredAt: null });
	});

	it.each([
		["no category", { category: undefined }],
		["an unknown category", { category: "hired" }],
		["no name", { label: null }],
		["a blank name", { label: "  " }],
		["a name over 80 characters", { label: "x".repeat(81) }],
		["a name the database can't keep", { label: "a\u0000b" }],
		["another status's key", { systemKey: "offer" }],
	])("refuses a stage with %s", (_case, fields) => {
		expect(stageRecord.safeParse({ ...stage, ...fields }).success).toBe(false);
	});

	it("reads an application without a stage, or with an unusable one, as none", () => {
		const application = { id: "a1", company: "Lumen", role: "Lead" };
		expect(applicationRecord.parse({ ...application, laneId: "s1" }).laneId).toBe("s1");
		expect(applicationRecord.parse(application).laneId).toBeNull();
		expect(applicationRecord.parse({ ...application, laneId: 7 }).laneId).toBeNull();
	});
});

describe("job boards", () => {
	const board = { companyId: "c1", ats: "lever", region: "eu", slug: "lumen", source: "guess" };

	it("keeps how and when a board was found, but never a date to come", () => {
		const at = "2026-11-02T09:00:00.000Z";
		expect(boardRecord.parse({ ...board, confirmedAt: at })).toEqual({ ...board, confirmedAt: new Date(at) });
		expect(
			boardRecord.parse({ ...board, confirmedAt: "2999-01-01T00:00:00.000Z" }).confirmedAt.getTime(),
		).toBeLessThanOrEqual(Date.now());
		expect(boardRecord.parse({ ...board, confirmedAt: "soon" }).confirmedAt).toBeInstanceOf(Date);
		expect(boardRecord.parse({ ...board, source: "rumor" })).toMatchObject({ source: "link" });
	});

	it.each([
		["site", { ats: "workday" }],
		["region", { region: "asia" }],
		["name", { slug: "../jobs" }],
		["empty name", { slug: "" }],
	])("refuses an unknown %s", (_case, fields) => {
		expect(boardRecord.safeParse({ ...board, ...fields }).success).toBe(false);
	});
});

describe("application profile", () => {
	it("keeps the answers and their date, fills in what's missing, and refuses what isn't a profile", () => {
		const reviewedAt = "2026-11-01T00:00:00.000Z";
		const parsed = applicationProfileRecord.parse({ data: { givenName: "Sam" }, reviewedAt, revision: "r1" });
		expect(parsed).toMatchObject({ data: { givenName: "Sam", willingToRelocate: "unknown" } });
		expect(parsed.reviewedAt).toEqual(new Date(reviewedAt));
		expect(parsed).not.toHaveProperty("revision");
		expect(applicationProfileRecord.parse({ data: {}, reviewedAt: false }).reviewedAt.getTime()).toBeGreaterThan(
			Date.now() - 60_000,
		);
		expect(applicationProfileRecord.safeParse({ data: { email: "nope" }, reviewedAt }).success).toBe(false);
		expect(applicationProfileRecord.safeParse({ reviewedAt }).success).toBe(false);
	});
});
