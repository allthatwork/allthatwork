import { beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import fc from "fast-check";
import { strToU8, zipSync } from "fflate";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { buildAccountZip } from "@reactive-resume/utils/account-zip";
import { archiveCounts, archiveSettings, readAccountArchive } from "./archive";

beforeAll(() => i18n.loadAndActivate({ locale: "en-US", messages: {} }));

const career = {
	profile: { targetRoles: ["Platform lead"] },
	aiLimits: null,
	resumeRules: { notes: ["Keep bullets to one line."] },
	facts: [
		{ id: "f1", status: "active" },
		{ id: "f2", status: "forgotten" },
	],
	stories: [],
	artifacts: [],
	schedules: [],
	notifications: [],
	threads: [{ id: "t1" }, { id: "t2", deletedAt: "2026-01-01" }],
	messages: [],
	attachments: [],
	opportunities: [],
	jobs: [],
	transcripts: [],
	workspaces: [],
};

const exportZip = (extra: Record<string, unknown>) =>
	buildAccountZip({
		exportedAt: "2026-10-20T00:00:00.000Z",
		user: { resumePages: 2 },
		resumes: [{ id: "r1", name: "Resume", data: defaultResumeData }],
		coverLetters: [],
		applications: [{ id: "a1" }],
		applicationViews: [{ id: "v1", name: "Ready to apply" }],
		career: { ...career, ...extra },
		aiContentReports: [],
	} as never);

describe("readAccountArchive", () => {
	it("round-trips Unicode, same-name documents and their application and Knowledge links", () => {
		const text = fc.string({
			unit: fc.constantFrom("é", "e\u0301", "東京", "🧑🏽‍💻", "Ж", "ع", " ", "\n", '"', "/"),
			maxLength: 12,
		});
		const record = fc.record({
			note: text,
			linked: fc.boolean(),
			createdAt: fc.date({
				min: new Date("2000-01-01T00:00:00.000Z"),
				max: new Date("2030-01-01T00:00:00.000Z"),
				noInvalidDate: true,
			}),
		});
		fc.assert(
			fc.property(text, fc.array(record, { maxLength: 4 }), (suffix, rows) => {
				const name = `CV 東京 ${suffix}`.trim();
				const user = { name, resumePages: 2 };
				const resumes = rows.map(({ note, createdAt }, i) => ({
					id: `common-prefix-resume-${i}`,
					name,
					createdAt,
					data: { ...defaultResumeData, basics: { ...defaultResumeData.basics, name: `Zoë ${note}` } },
				}));
				const coverLetters = rows.map(({ note, linked }, i) => ({
					id: `common-prefix-letter-${i}`,
					name,
					recipient: "",
					content: `<p>Résumé ${note}</p>`,
					style: copyCoverLetterStyle(defaultResumeData),
					sourceResumeId: linked ? `common-prefix-resume-${i}` : null,
					sourceApplicationId: linked ? `job-${i}` : null,
				}));
				const applications = rows.map(({ note, linked }, i) => ({
					id: `job-${i}`,
					company: "Café",
					role: "Engineer",
					notes: note,
					resumeId: linked ? `common-prefix-resume-${i}` : null,
					coverLetterId: linked ? `common-prefix-letter-${i}` : null,
				}));
				const facts = rows.map(({ note, linked }, i) => ({
					id: `fact-${i}`,
					text: `Led migration: ${note}`,
					status: "active",
					applicationId: linked ? `job-${i}` : null,
					source: { kind: "resume", id: `common-prefix-resume-${i}`, quote: note },
					sourceKey: `source-${i}`,
				}));
				const archive = readAccountArchive(
					buildAccountZip({
						exportedAt: "2030-01-01T00:00:00.000Z",
						user,
						resumes: resumes.toReversed(),
						coverLetters,
						applications,
						career: { facts, factGroups: [] },
						aiContentReports: [],
					}),
				);

				expect(archive.user).toEqual(user);
				expect(archive.applications).toEqual(applications);
				expect(archive.career.facts).toEqual(facts);
				// The reader sorts document paths. Equal names leave the full ID as the tie-breaker.
				expect(archive.resumes).toEqual(
					resumes.map(({ createdAt, ...rest }) => ({ ...rest, createdAt: createdAt.toISOString() })),
				);
				expect(archive.letters).toEqual(
					coverLetters.map((letter) => ({
						...letter,
						format: "reactive-resume-cover-letter",
						version: 1,
					})),
				);
			}),
			{ numRuns: 40 },
		);
	});

	it("reads an All That Work export back, and tells it from an upstream one", () => {
		const archive = readAccountArchive(exportZip({ factGroups: [{ group: "x" }], factOverrides: [], review: null }));
		expect(archive.source).toBe("allthatwork");
		expect(archive.exportedAt).toBe("2026-10-20T00:00:00.000Z");
		expect(archive.resumes).toHaveLength(1);
		expect(archiveCounts(archive)).toEqual({
			documents: { resumes: 1, letters: 0 },
			directory: { companies: 0, contacts: 0 },
			applications: { applications: 1, views: 1 },
			knowledge: { facts: 1, stories: 0, groups: 1 },
			jobSearch: { opportunities: 0, schedules: 0 },
			coach: { threads: 1 },
		});
		expect(archiveSettings(archive)).toEqual({ preferences: true, aiLimits: false, resumeRules: true, profile: true });
		expect(archive.career.resumeRules).toEqual({ notes: ["Keep bullets to one line."] });

		expect(archive.applicationViews).toEqual([{ id: "v1", name: "Ready to apply" }]);

		expect(readAccountArchive(exportZip({})).source).toBe("reactive-resume");
		const old = readAccountArchive(
			zipSync({ "account.json": strToU8("{}"), "career.json": strToU8("{}"), "applications.json": strToU8("[]") }),
		);
		expect(old.applicationViews).toEqual([]);
	});

	it("reads the version history, and has none when the file is missing", () => {
		const versions = {
			resumes: [{ id: "v1", resumeId: "r1", kind: "sent", name: "Lumen", data: defaultResumeData }],
			letters: [{ id: "w1", coverLetterId: "l1", kind: "auto", name: null, data: {} }],
		};
		const zip = buildAccountZip({
			exportedAt: "2026-10-20T00:00:00.000Z",
			user: {},
			resumes: [],
			coverLetters: [],
			applications: [],
			career,
			documentVersions: versions,
			aiContentReports: [],
		} as never);
		expect(readAccountArchive(zip).versions).toEqual(versions);
		expect(readAccountArchive(exportZip({})).versions).toEqual({ resumes: [], letters: [] });
	});

	it("passes on entries that aren't records for the server to count, and refuses a history that isn't JSON", () => {
		const withHistory = (text: string) =>
			readAccountArchive(
				zipSync({
					"account.json": strToU8("{}"),
					"career.json": strToU8("{}"),
					"document-versions.json": strToU8(text),
				}),
			);
		expect(withHistory('{"resumes":[null,"v1",{"id":"v2"}],"letters":{}}').versions).toEqual({
			resumes: [{}, {}, { id: "v2" }],
			letters: [],
		});
		expect(withHistory("[]").versions).toEqual({ resumes: [], letters: [] });
		expect(() => withHistory("{")).toThrow("document-versions.json in this zip isn't valid JSON");
	});

	it("opens a zip with as many files as an export can have, and no more", () => {
		const zip = (extra: number) => {
			const files: Record<string, Uint8Array> = {};
			for (let i = 0; i < extra; i++) files[`versions/resumes/r1/${i}.json`] = new Uint8Array();
			// Last, so every file before it is counted.
			return zipSync({ "account.json": strToU8("{}"), ...files, "career.json": strToU8("{}") }, { level: 0 });
		};
		expect(readAccountArchive(zip(49_998)).resumes).toEqual([]);
		expect(() => readAccountArchive(zip(49_999))).toThrow("too large");
	});

	it("rejects files that aren't account exports", () => {
		expect(() => readAccountArchive(strToU8("not a zip"))).toThrow("couldn't be read as a zip");
		expect(() => readAccountArchive(zipSync({ "Profile.csv": strToU8("First Name\n") }))).toThrow(
			"isn't an account export",
		);
		expect(() => readAccountArchive(zipSync({ "account.json": strToU8("{"), "career.json": strToU8("{}") }))).toThrow(
			"isn't valid JSON",
		);
	});
});
