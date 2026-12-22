import { beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import fc from "fast-check";
import { strToU8, zipSync } from "fflate";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { accountBackupLimits, buildAccountZip } from "@reactive-resume/utils/account-zip";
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
			directory: { companies: 0, contacts: 0, boards: 0 },
			applications: { applications: 1, views: 1, stages: 0 },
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

	it("reads the stages, the application profile and the watched boards, and has none in an older zip", () => {
		const lanes = [
			{ id: "s1", category: "interview", label: null, systemKey: "interview" },
			{ id: "s2", category: "interview", label: "Second interview", systemKey: null, retiredAt: null },
			{ id: "s3", category: "interview", label: "Old round", retiredAt: "2026-10-01T00:00:00.000Z" },
		];
		const applicationProfile = { data: { givenName: "Sam" }, reviewedAt: "2026-11-01T00:00:00.000Z", revision: "r1" };
		const boards = [{ companyId: "c1", ats: "lever", region: "eu", slug: "lumen", source: "guess" }];
		const archive = readAccountArchive(
			buildAccountZip({
				exportedAt: "2026-10-20T00:00:00.000Z",
				user: {},
				resumes: [],
				coverLetters: [],
				applications: [],
				applicationPipeline: { revision: 3, lanes },
				applicationProfile,
				directory: { companies: [], contacts: [], employment: [], notes: [], boards },
				career: { ...career, profile: null },
				aiContentReports: [],
			} as never),
		);
		expect(archive.applicationStages).toEqual(lanes);
		expect(archive.applicationProfile).toEqual(applicationProfile);
		expect(archive.directory?.boards).toEqual(boards);
		// Only the stages the person added and still uses count.
		expect(archiveCounts(archive)).toMatchObject({ applications: { stages: 1 }, directory: { boards: 1 } });
		// The profile alone is enough to offer Career preferences.
		expect(archiveSettings(archive).profile).toBe(true);

		const old = readAccountArchive(zipSync({ "account.json": strToU8("{}"), "career.json": strToU8("{}") }));
		expect(old).toMatchObject({ applicationStages: [], applicationProfile: null, directory: { boards: [] } });
		expect(archiveSettings(old).profile).toBe(false);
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

describe("uploaded files in the zip", () => {
	const photo = "uploads/u1/pictures/photo.png";
	const bytes = strToU8("photo");
	const json = (value: unknown) => strToU8(JSON.stringify(value));
	const entry = (key: string, path = key) => ({ key, path, bytes: 5 });
	const zip = (included: unknown, files: Record<string, Uint8Array>, user: unknown = { id: "u1" }) =>
		zipSync(
			{
				...files,
				"account.json": json({ user }),
				"career.json": json({}),
				"upload-manifest.json": json({ format: 1, included, skipped: [] }),
			},
			{ level: 0 },
		);
	const read = (archive: Uint8Array) => {
		const { files, listedFiles } = readAccountArchive(archive);
		return { keys: files.map((file) => file.key), listedFiles };
	};

	it("come back from an export byte for byte", () => {
		const every = Uint8Array.from({ length: 256 }, (_, i) => i);
		const archive = readAccountArchive(
			buildAccountZip({
				exportedAt: "2026-10-20T00:00:00.000Z",
				user: { id: "u1" },
				resumes: [],
				coverLetters: [],
				applications: [],
				career,
				uploads: { files: [{ key: photo, base64: Buffer.from(every).toString("base64") }], skipped: [] },
				aiContentReports: [],
			}),
		);
		expect(archive.files).toEqual([{ key: photo, bytes: every }]);
		expect(archive.listedFiles).toEqual([photo]);
	});

	it("are none for an older zip, and only those the manifest lists", () => {
		const old = readAccountArchive(zipSync({ "account.json": json({}), "career.json": json({}), [photo]: bytes }));
		expect(old).toMatchObject({ files: [], listedFiles: null });
		const other = "uploads/u1/pictures/unlisted.png";
		expect(read(zip([entry(photo)], { [photo]: bytes, [other]: bytes }))).toEqual({
			keys: [photo],
			listedFiles: [photo],
		});
		expect(read(zip("no", { [photo]: bytes }))).toEqual({ keys: [], listedFiles: [] });
	});

	it.each([
		["another account's", "uploads/u2/pictures/photo.png"],
		["one that climbs out", "uploads/u1/../u2/pictures/photo.png"],
		["one outside uploads", "account.json"],
		["an absolute one", "/uploads/u1/pictures/photo.png"],
		["one longer than the API takes", `uploads/u1/pictures/${"a".repeat(500)}.png`],
	])("leave out a path that isn't the account's: %s", (_case, path) => {
		const files = path === "account.json" ? {} : { [path]: bytes };
		expect(read(zip([entry(path), entry(photo)], { ...files, [photo]: bytes }))).toEqual({
			keys: [photo],
			listedFiles: [path, photo],
		});
	});

	it("leave out an entry whose path and key differ, and every file without an account id", () => {
		const changed = "uploads/u2/pictures/photo.png";
		const files = { [photo]: bytes, [changed]: bytes };
		expect(read(zip([entry(photo, changed)], files)).keys).toEqual([]);
		expect(read(zip([entry(changed, photo)], files)).keys).toEqual([]);
		expect(read(zip([entry(photo)], files, {})).keys).toEqual([]);
	});

	it("list a file that's missing, damaged or over the limits, and read the others", () => {
		const name = (n: string) => `uploads/u1/pictures/${n}.bin`;
		const large = new Uint8Array(accountBackupLimits.fileBytes);
		const over = new Uint8Array(accountBackupLimits.fileBytes + 1);
		const listed = [name("missing"), name("over"), name("large"), photo];
		expect(
			read(
				zip(
					listed.map((path) => entry(path)),
					{ [name("over")]: over, [name("large")]: large, [photo]: bytes },
				),
			),
		).toEqual({ keys: [name("large"), photo], listedFiles: listed });

		const many = Array.from({ length: accountBackupLimits.files + 1 }, (_, i) => name(`${i}`));
		const all = Object.fromEntries(many.map((path) => [path, bytes]));
		expect(
			read(
				zip(
					many.map((path) => entry(path)),
					all,
				),
			).keys,
		).toHaveLength(accountBackupLimits.files);

		const text = strToU8("compress me ".repeat(200));
		const packed = zipSync({
			[name("damaged")]: text,
			[photo]: text,
			"account.json": json({ user: { id: "u1" } }),
			"career.json": json({}),
			"upload-manifest.json": json({ included: [entry(name("damaged")), entry(photo)] }),
		});
		// The first entry's data starts after its 30 byte header and its name; 0xff opens no valid block.
		packed.fill(0xff, 30 + name("damaged").length, 30 + name("damaged").length + 8);
		expect(read(packed)).toEqual({ keys: [photo], listedFiles: [name("damaged"), photo] });
	});

	it("offer Preferences for the account picture only when it can come in", () => {
		const preferences = (image: unknown, files: Record<string, Uint8Array>) =>
			archiveSettings(readAccountArchive(zip([entry(photo)], files, { id: "u1", image }))).preferences;
		expect(preferences(`https://old.test/api/${photo}`, { [photo]: bytes })).toBe(true);
		expect(preferences("https://photos.test/me.jpg", {})).toBe(true);
		expect(preferences(`https://old.test/api/${photo}`, {})).toBe(false);
		expect(preferences(null, { [photo]: bytes })).toBe(false);
	});
});
