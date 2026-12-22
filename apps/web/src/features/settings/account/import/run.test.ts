import type { AccountArchive } from "./archive";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import fc from "fast-check";
import { strToU8, zipSync } from "fflate";

const importData = vi.hoisted(() => vi.fn());
const deleteFile = vi.hoisted(() => vi.fn());
vi.mock("@/libs/orpc/client", () => ({ client: { auth: { importData }, storage: { deleteFile } } }));

const { importSteps, runAccountImport } = await import("./run");
const { readAccountArchive } = await import("./archive");

const archive: AccountArchive = {
	source: "allthatwork",
	exportedAt: null,
	user: { resumePages: 2 },
	files: [],
	listedFiles: null,
	resumes: [
		{ id: "r1", applicationId: "a1" },
		{ id: "r2", applicationId: null },
		{ id: "r3" },
		{ id: "r4", applicationId: 7 },
		{ id: "r5", applicationId: "a".repeat(65) },
	],
	letters: [
		{ id: "l1", sourceApplicationId: "a1" },
		{ id: "l2", sourceApplicationId: null },
	],
	versions: { resumes: [], letters: [] },
	applications: [{ id: "a1" }],
	applicationViews: [{ name: "Ready to apply" }],
	applicationStages: [{ id: "old-lane", category: "interview", label: "Second interview" }],
	applicationProfile: { data: { givenName: "Sam" }, reviewedAt: "2026-11-01T00:00:00.000Z", revision: "r" },
	career: {
		profile: null,
		aiLimits: { coachFacts: 40 },
		resumeRules: { lastPageFill: 0.9, baseResumeId: "r1" },
		facts: [],
		factGroups: [],
		factOverrides: [],
		stories: [],
		artifacts: [],
		workspaces: [],
		opportunities: [],
		schedules: [],
		threads: [],
		messages: [],
		transcripts: [],
		attachments: [{ id: "x" }],
	},
};

beforeEach(() => {
	importData.mockReset();
	deleteFile.mockReset().mockResolvedValue(undefined);
});

describe("runAccountImport", () => {
	it("runs areas in dependency order and passes each area's new ids to the next", async () => {
		importData.mockImplementation(async (input: { area: string }) => ({
			ids:
				input.area === "documents"
					? { resume: { r1: "R1" } }
					: input.area === "applications"
						? { application: { a1: "A1" } }
						: {},
			added: { [input.area]: 1 },
			skipped: [],
			madePrivate: input.area === "documents" ? 1 : 0,
			shortened:
				input.area === "applications" ? [{ kind: "applications", field: "jobDescription", max: 20_000, count: 2 }] : [],
		}));
		const steps: string[] = [];
		const summary = await runAccountImport(
			archive,
			{
				areas: { coach: "append", documents: "replace", applications: "append" },
				settings: { aiLimits: true, resumeRules: true },
			},
			(step) => steps.push(step),
		);

		expect(steps).toEqual(["documents", "applications", "coach", "settings"]);
		const calls = importData.mock.calls.map(([input]) => input);
		expect(calls[0]).toMatchObject({ area: "documents", mode: "replace" });
		expect(calls[1]).toMatchObject({
			area: "applications",
			ids: { resume: { r1: "R1" } },
			views: [{ name: "Ready to apply" }],
			stages: [{ id: "old-lane", category: "interview", label: "Second interview" }],
			letterLinks: [{ letterId: "l1", applicationId: "a1" }],
			resumeLinks: [{ resumeId: "r1", applicationId: "a1" }],
		});
		expect(calls[2]).toMatchObject({ area: "coach", ids: { resume: { r1: "R1" }, application: { a1: "A1" } } });
		// Settings run last, with the resume ids, so the base resume follows to its imported copy.
		expect(calls[3]).toEqual({
			area: "settings",
			ids: { resume: { r1: "R1" }, application: { a1: "A1" } },
			preferences: null,
			aiLimits: { coachFacts: 40 },
			resumeRules: { lastPageFill: 0.9, baseResumeId: "r1" },
			profile: null,
			applicationProfile: null,
		});
		expect(summary).toMatchObject({
			madePrivate: 1,
			attachments: 1,
			shortened: [{ kind: "applications", field: "jobDescription", max: 20_000, count: 2 }],
		});
	});

	it("sends the watched boards with Directory, and the application profile with Career preferences", async () => {
		importData.mockResolvedValue({ ids: {}, added: {}, skipped: [], madePrivate: 0, shortened: [] });
		const boards = [{ companyId: "c1", ats: "lever", region: "eu", slug: "lumen" }];
		const directory = { companies: [{ id: "c1" }], contacts: [], employment: [], notes: [], boards };
		const choices = { areas: { directory: "replace" as const }, settings: { profile: true } };
		await runAccountImport({ ...archive, directory }, choices, () => {});
		expect(importData.mock.calls.map(([input]) => input)).toMatchObject([
			{ area: "directory", mode: "replace", companies: [{ id: "c1" }], boards },
			{ area: "settings", preferences: null, profile: null, applicationProfile: archive.applicationProfile },
		]);
	});

	it("stops at the first area that fails", async () => {
		importData.mockResolvedValueOnce({ ids: {}, added: {}, skipped: [], madePrivate: 0, shortened: [] });
		importData.mockRejectedValueOnce(new Error("boom"));
		await expect(
			runAccountImport(
				archive,
				{ areas: { documents: "append", knowledge: "append", coach: "append" }, settings: {} },
				() => {},
			),
		).rejects.toThrow("boom");
		expect(importData).toHaveBeenCalledTimes(2);
	});

	it("skips settings nobody chose", () => {
		expect(importSteps(archive, { areas: {}, settings: { preferences: false } })).toEqual([]);
	});
});

describe("version history", () => {
	const MB = 1024 * 1024;
	const versions = {
		resumes: [
			{ id: "v1", resumeId: "r1" },
			{ id: "v2", resumeId: "r2" },
		],
		letters: [{ id: "w1", coverLetterId: "l1" }],
	};
	const withVersions: AccountArchive = {
		...archive,
		versions,
		applications: [
			{ id: "a1", sentResumeVersionId: "v1", sentCoverLetterVersionId: "w1" },
			{ id: "a2", sentResumeVersionId: "v2", sentCoverLetterVersionId: null },
			{ id: "a3", sentResumeVersionId: null },
			{ id: "a4" },
			{ id: "a".repeat(65), sentResumeVersionId: "v1" },
			{ id: "a6", sentResumeVersionId: "v".repeat(65), sentCoverLetterVersionId: "w1" },
		],
	};
	const empty = { ids: {}, added: {}, skipped: [], madePrivate: 0, shortened: [] };
	const everything = { areas: { documents: "append", applications: "append" }, settings: {} } as const;
	type Call = {
		area: string;
		ids?: Record<string, Record<string, string>>;
		resumeVersions: Array<{ id: string }>;
		letterVersions: Array<{ id: string }>;
		sentLinks: unknown[];
	};
	// The requests share one ids object that keeps growing, so each call is kept as it was sent.
	const sent: Call[] = [];
	const answer = (reply: (input: Call) => object = () => ({})) =>
		importData.mockImplementation(async (input: Call) => {
			sent.push(structuredClone(input));
			return { ...empty, ...reply(input) };
		});
	const versionCalls = () => sent.filter((call) => call.area === "versions");

	beforeEach(() => {
		sent.length = 0;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("comes after the applications, or after the documents without them, and only with documents and a history", () => {
		const { areas } = everything;
		expect(
			importSteps(withVersions, { areas: { ...areas, directory: "append", coach: "append" }, settings: {} }),
		).toEqual(["documents", "directory", "applications", "versions", "coach"]);
		expect(
			importSteps(withVersions, { areas: { documents: "append", directory: "append" }, settings: { profile: true } }),
		).toEqual(["documents", "versions", "directory", "settings"]);
		expect(importSteps(withVersions, { areas: { applications: "append" }, settings: {} })).toEqual(["applications"]);
		expect(importSteps(archive, everything)).toEqual(["documents", "applications"]);
	});

	it("sends the versions with the ids so far, and the sent links in old ids", async () => {
		answer(({ area }) =>
			area === "documents"
				? { ids: { resume: { r1: "R1" } } }
				: area === "applications"
					? { ids: { application: { a1: "A1" } } }
					: {},
		);
		await runAccountImport(withVersions, everything, () => {});
		expect(sent.map((call) => call.area)).toEqual(["documents", "applications", "versions"]);
		expect(sent[2]).toEqual({
			area: "versions",
			ids: { resume: { r1: "R1" }, application: { a1: "A1" } },
			resumeVersions: versions.resumes,
			letterVersions: versions.letters,
			sentLinks: [
				{ applicationId: "a1", resumeVersionId: "v1", coverLetterVersionId: "w1" },
				{ applicationId: "a2", resumeVersionId: "v2", coverLetterVersionId: null },
				{ applicationId: "a6", resumeVersionId: null, coverLetterVersionId: "w1" },
			],
		});
	});

	it("leaves the sent links out when applications aren't imported", async () => {
		answer();
		await runAccountImport(withVersions, { areas: { documents: "append" }, settings: {} }, () => {});
		expect(sent.map((call) => call.area)).toEqual(["documents", "versions"]);
		expect(sent[1]?.sentLinks).toEqual([]);
	});

	it("splits a long history, passes each batch's ids on, sends the links last and adds up the counts", async () => {
		const text = "x".repeat(3 * MB);
		answer(({ area, resumeVersions, letterVersions }) =>
			area === "versions"
				? {
						ids: { resumeVersion: Object.fromEntries(resumeVersions.map(({ id }) => [id, id.toUpperCase()])) },
						added: { resumeVersions: resumeVersions.length, letterVersions: letterVersions.length },
						skipped: [{ kind: "resumeVersions", reason: "unlinked", count: 2 }],
					}
				: {},
		);
		const steps: string[] = [];
		const summary = await runAccountImport(
			{
				...withVersions,
				versions: {
					resumes: ["v1", "v2", "v3"].map((id) => ({ id, resumeId: "r1", text })),
					letters: ["w1", "w2"].map((id) => ({ id, coverLetterId: "l1", text })),
				},
			},
			everything,
			(step) => steps.push(step),
		);
		expect(steps).toEqual(["documents", "applications", "versions"]);
		const calls = versionCalls();
		expect(calls.map((call) => [...call.resumeVersions, ...call.letterVersions].map(({ id }) => id))).toEqual([
			["v1", "v2"],
			["v3", "w1"],
			["w2"],
		]);
		expect(calls.map((call) => call.ids?.resumeVersion)).toEqual([
			undefined,
			{ v1: "V1", v2: "V2" },
			{ v1: "V1", v2: "V2", v3: "V3" },
		]);
		expect(calls.map((call) => call.sentLinks.length)).toEqual([0, 0, 3]);
		expect(summary.added).toEqual({ resumeVersions: 3, letterVersions: 2 });
		expect(summary.skipped).toEqual([{ kind: "resumeVersions", reason: "unlinked", count: 6 }]);
	});

	it("keeps every version once, in order, at most 8 MB a request unless one alone is larger", async () => {
		const size = fc.constantFrom(1, 1000, 2 * MB, 4 * MB - 60, 8 * MB - 40, 8 * MB, 9 * MB);
		const text = (length: number) => "é".repeat(length / 2);
		await fc.assert(
			fc.asyncProperty(
				fc.array(size, { minLength: 1, maxLength: 5 }),
				fc.array(size, { maxLength: 3 }),
				async (resumes, letters) => {
					sent.length = 0;
					answer();
					const history = {
						resumes: resumes.map((length, i) => ({ id: `v${i}`, text: text(length) })),
						letters: letters.map((length, i) => ({ id: `w${i}`, text: text(length) })),
					};
					await runAccountImport({ ...withVersions, versions: history }, everything, () => {});
					const ids = (list: Array<{ id: string }>) => list.map(({ id }) => id);
					const calls = versionCalls();
					expect(ids(calls.flatMap((call) => call.resumeVersions))).toEqual(ids(history.resumes));
					expect(ids(calls.flatMap((call) => call.letterVersions))).toEqual(ids(history.letters));
					for (const call of calls) {
						const batch = [...call.resumeVersions, ...call.letterVersions];
						expect(batch.length).toBeGreaterThan(0);
						if (batch.length > 1) expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(8 * MB);
					}
				},
			),
			{ numRuns: 15 },
		);
	});

	it("never puts more records in a request than the API takes", async () => {
		answer();
		const resumes = Array.from({ length: 50_001 }, () => ({}));
		await runAccountImport({ ...withVersions, versions: { resumes, letters: [] } }, everything, () => {});
		expect(versionCalls().map((call) => call.resumeVersions.length)).toEqual([50_000, 1]);
	});

	it("waits for the request limit to reset, then sends the same batch again", async () => {
		vi.useFakeTimers({ now: new Date("2026-12-21T12:00:00.000Z") });
		answer();
		const refused = (data?: { reset: number }) => new ORPCError("TOO_MANY_REQUESTS", { data });
		importData.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty);
		importData.mockRejectedValueOnce(refused({ reset: Date.now() + 42_000 }));
		const done = runAccountImport(withVersions, everything, () => {});
		await vi.advanceTimersByTimeAsync(41_999);
		expect(importData).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(importData).toHaveBeenCalledTimes(4);
		expect(importData.mock.calls[3]?.[0]).toEqual(importData.mock.calls[2]?.[0]);
	});

	it.each([
		["an hour ahead of this clock", 3_600_000, 60_000],
		["an hour behind it", -3_600_000, 1000],
		["missing", null, 60_000],
	])("waits between a second and the limit's minute when the reset time is %s", async (_case, offset, wait) => {
		vi.useFakeTimers({ now: new Date("2026-12-21T12:00:00.000Z") });
		answer();
		importData.mockRejectedValueOnce(
			new ORPCError("TOO_MANY_REQUESTS", { data: offset === null ? undefined : { reset: Date.now() + offset } }),
		);
		const done = runAccountImport(withVersions, everything, () => {});
		await vi.advanceTimersByTimeAsync(wait - 1);
		expect(importData).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(importData).toHaveBeenCalledTimes(4);
	});

	it("imports a zip from Reactive Resume 6.0.3, which has no history, as before", async () => {
		// The files and fields that release's export wrote.
		const json = (value: unknown) => strToU8(`${JSON.stringify(value, null, 2)}\n`);
		const resume = { id: "r1", name: "Resume", slug: "resume", tags: [], data: {}, isPublic: false, isLocked: false };
		const application = { id: "a1", company: "Lumen", role: "Lead", resumeId: "r1", sentResumeVersionId: "v1" };
		const zip = zipSync({
			"account.json": json({ exportedAt: "2026-10-10T00:00:00.000Z", user: { id: "u1", name: "Sam" } }),
			"applications.json": json([application]),
			"career.json": json({ profile: null, facts: [], stories: [], threads: [] }),
			"resumes/resume-r1.json": json(resume),
		});
		answer();
		const steps: string[] = [];
		await runAccountImport(readAccountArchive(zip), everything, (step) => steps.push(step));
		expect(steps).toEqual(["documents", "applications"]);
		expect(sent[0]).toMatchObject({ area: "documents", resumes: [resume], letters: [] });
		expect(sent[1]).toMatchObject({ area: "applications", applications: [application] });
	});

	it("stops at a batch that fails for another reason", async () => {
		importData.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty);
		importData.mockRejectedValueOnce(new ORPCError("INTERNAL_SERVER_ERROR"));
		await expect(
			runAccountImport(withVersions, { ...everything, areas: { ...everything.areas, coach: "append" } }, () => {}),
		).rejects.toThrow();
		expect(importData).toHaveBeenCalledTimes(3);
	});
});

describe("uploaded files", () => {
	const MB = 1024 * 1024;
	const key = (name: string) => `uploads/old/pictures/${name}`;
	const url = (name: string) => `https://old.test/api/${key(name)}`;
	const file = (name: string, size = 3) => ({ key: key(name), bytes: new Uint8Array(size).fill(65) });
	const all = [
		"account.png",
		"resume.png",
		"letter.png",
		"linked.png",
		"version.png",
		"older.png",
		"sent.pdf",
		"cover.pdf",
		"posting.pdf",
	];
	const withFiles: AccountArchive = {
		...archive,
		user: { image: url("account.png") },
		resumes: [{ id: "r1", data: { picture: { url: url("resume.png") } } }],
		letters: [
			{ id: "l1", style: { picture: { url: url("letter.png") } }, content: `<a href="${url("linked.png")}">Work</a>` },
		],
		versions: {
			resumes: [{ id: "v1", resumeId: "r1", data: { picture: { url: url("version.png") } } }],
			letters: [{ id: "w1", coverLetterId: "l1", data: { style: { picture: { url: url("older.png") } } } }],
		},
		applications: [
			{
				id: "a1",
				resumeFileUrl: url("sent.pdf"),
				coverLetterUrl: url("cover.pdf"),
				postingFileUrl: url("posting.pdf"),
			},
		],
		career: { ...archive.career, attachments: [{ id: "x", storageKey: "uploads/old/agent/t1/x" }] },
		files: [...all.map((name) => file(name)), { key: "uploads/old/agent/t1/x", bytes: new Uint8Array(3) }],
		listedFiles: [...all.map(key), "uploads/old/agent/t1/x"],
	};
	type Call = { area: string; ids?: Record<string, Record<string, string>>; files?: { key: string; base64: string }[] };
	const sent: Call[] = [];
	const empty = { ids: {}, added: {}, skipped: [], madePrivate: 0, shortened: [] };
	const stored = (path: string) => path.replace("uploads/old/", "uploads/me/new-");
	/** Answers as the server does when everything comes in. */
	const accept = (input: Call, picture = true) => {
		if (input.area === "files")
			return {
				ids: { file: Object.fromEntries((input.files ?? []).map((item) => [item.key, stored(item.key)])) },
				added: { files: input.files?.length },
			};
		if (input.area === "documents") return { ids: { resume: { r1: "R1" }, letter: { l1: "L1" } } };
		if (input.area === "applications") return { ids: { application: { a1: "A1" } } };
		if (input.area === "versions") return { ids: { resumeVersion: { v1: "V1" }, letterVersion: { w1: "W1" } } };
		if (input.area === "settings" && picture) return { added: { picture: 1 } };
		return {};
	};
	const answer = (reply: (input: Call) => object = accept) =>
		importData.mockImplementation(async (input: Call) => {
			sent.push(structuredClone(input));
			return { ...empty, ...reply(input) };
		});
	const filesSent = () => sent.flatMap((call) => call.files ?? []).map((item) => item.key);
	const everything = {
		areas: { documents: "append", applications: "append", coach: "append" },
		settings: { preferences: true },
	} as const;

	beforeEach(() => {
		sent.length = 0;
	});

	it("go first, and their new paths go along with every later step", async () => {
		answer();
		const steps: string[] = [];
		const summary = await runAccountImport(withFiles, everything, (step) => steps.push(step));
		expect(steps).toEqual(["files", "documents", "applications", "versions", "coach", "settings"]);
		expect(filesSent()).toEqual(all.map(key));
		expect(sent[0]?.files?.[0]?.base64).toBe(Buffer.from("AAA").toString("base64"));
		for (const call of sent.slice(1)) expect(call.ids?.file?.[key("resume.png")]).toBe(stored(key("resume.png")));
		expect(summary.added.files).toBe(9);
		expect(summary.skipped).toEqual([]);
		expect(summary.attachments).toBe(1);
		expect(deleteFile).not.toHaveBeenCalled();
	});

	it.each([
		[
			"documents",
			{ areas: { documents: "append" }, settings: {} },
			["resume.png", "letter.png", "linked.png", "version.png", "older.png"],
		],
		["applications", { areas: { applications: "append" }, settings: {} }, ["sent.pdf", "cover.pdf", "posting.pdf"]],
		["preferences", { areas: {}, settings: { preferences: true } }, ["account.png"]],
		["knowledge", { areas: { knowledge: "append" }, settings: { aiLimits: true } }, []],
	] as const)("only the ones %s uses are sent", async (_name, choices, names) => {
		answer();
		const summary = await runAccountImport(withFiles, choices, () => {});
		expect(filesSent()).toEqual(names.map(key));
		expect(importSteps(withFiles, choices).includes("files")).toBe(names.length > 0);
		expect(summary.skipped).toEqual([]);
	});

	it("counts the listed files that can't be read and those nothing uses, but not another area's", async () => {
		answer();
		const broken: AccountArchive = {
			...withFiles,
			files: [file("resume.png"), file("loose.png")],
			listedFiles: [...all.map(key), key("loose.png"), "uploads/someone/pictures/a.png", "uploads/old/agent/t1/x"],
		};
		const summary = await runAccountImport(broken, { areas: { documents: "append" }, settings: {} }, () => {});
		expect(filesSent()).toEqual([key("resume.png")]);
		expect(summary.added.files).toBe(1);
		// The letter's two, the versions' and the other account's; the applications' files belong to an area nobody chose.
		expect(summary.skipped).toEqual([
			{ kind: "files", reason: "unreadable", count: 5 },
			{ kind: "files", reason: "unlinked", count: 1 },
		]);
	});

	it("adds the files the server refused to those the zip couldn't give", async () => {
		answer((input) =>
			input.area === "files" ? { skipped: [{ kind: "files", reason: "unreadable", count: 3 }] } : accept(input),
		);
		const summary = await runAccountImport(
			{ ...withFiles, listedFiles: [...(withFiles.listedFiles ?? []), "uploads/someone/pictures/a.png"] },
			{ areas: { documents: "append" }, settings: {} },
			() => {},
		);
		expect(summary.skipped).toEqual([{ kind: "files", reason: "unreadable", count: 4 }]);
	});

	it("has no step and no count for an older zip, which has no files", async () => {
		answer();
		const old = { ...withFiles, files: [], listedFiles: null };
		const summary = await runAccountImport(old, everything, () => {});
		expect(sent.map((call) => call.area)).toEqual(["documents", "applications", "versions", "coach", "settings"]);
		expect(summary.skipped).toEqual([]);
	});

	it("sends every needed file once, in requests of at most 16 MB and 50 files", async () => {
		const size = fc.constantFrom(0, 1, 1000, 5 * MB, 6 * MB - 60, 8 * MB);
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(
					fc.array(size, { minLength: 1, maxLength: 6 }),
					fc.constantFrom(50, 51, 120).map((n) => Array(n).fill(1)),
				),
				async (sizes: number[]) => {
					sent.length = 0;
					const files = sizes.map((bytes, i) => file(`${i}.png`, bytes));
					const resumes = files.map((item, i) => ({ id: `r${i}`, data: { picture: { url: `/${item.key}` } } }));
					const resume = Object.fromEntries(resumes.map(({ id }) => [id, id]));
					answer((input) => (input.area === "documents" ? { ids: { resume } } : accept(input)));
					await runAccountImport(
						{ ...archive, resumes, letters: [], files, listedFiles: files.map((item) => item.key) },
						{ areas: { documents: "append" }, settings: {} },
						() => {},
					);
					expect(filesSent()).toEqual(files.map((item) => item.key));
					for (const call of sent.filter(({ area }) => area === "files")) {
						expect(call.files?.length).toBeLessThanOrEqual(50);
						expect(JSON.stringify(call).length).toBeLessThanOrEqual(16 * MB);
					}
					expect(deleteFile).not.toHaveBeenCalled();
				},
			),
			{ numRuns: 12 },
		);
	});

	const deleted = () => deleteFile.mock.calls.map(([input]) => input.filename);

	it("deletes the stored files no saved record uses when the import stops", async () => {
		answer((input) => {
			if (input.area === "applications") throw new ORPCError("INTERNAL_SERVER_ERROR");
			return accept(input);
		});
		await expect(runAccountImport(withFiles, everything, () => {})).rejects.toThrow();
		await vi.waitFor(() =>
			expect(deleted()).toEqual(
				["account.png", "version.png", "older.png", "sent.pdf", "cover.pdf", "posting.pdf"].map((name) =>
					stored(key(name)),
				),
			),
		);
	});

	it("deletes every stored file when a later batch of files or the first area fails", async () => {
		const large = { ...withFiles, files: all.map((name) => file(name, 8 * MB)) };
		let batches = 0;
		answer((input) => {
			if (input.area === "files" && ++batches === 3) throw new ORPCError("INTERNAL_SERVER_ERROR");
			return accept(input);
		});
		await expect(runAccountImport(large, everything, () => {})).rejects.toThrow();
		await vi.waitFor(() => expect(deleted()).toEqual(all.slice(0, 2).map((name) => stored(key(name)))));
	});

	it.each([
		["no answer came back", new TypeError("Failed to fetch")],
		["only the proxy answered", new ORPCError("GATEWAY_TIMEOUT", { status: 504 })],
	])("keeps the files of a step that may have been saved: %s", async (_case, error) => {
		answer((input) => {
			if (input.area === "applications") throw error;
			return accept(input);
		});
		await expect(runAccountImport(withFiles, everything, () => {})).rejects.toBe(error);
		await vi.waitFor(() =>
			expect(deleted()).toEqual(["account.png", "version.png", "older.png"].map((name) => stored(key(name)))),
		);
	});

	it("shows the error at once, and waits out the limit for the deletions", async () => {
		vi.useFakeTimers();
		try {
			answer((input) => {
				if (input.area === "documents") throw new ORPCError("INTERNAL_SERVER_ERROR");
				return accept(input);
			});
			deleteFile.mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
			deleteFile.mockRejectedValueOnce(new ORPCError("TOO_MANY_REQUESTS", { data: { reset: Date.now() + 5000 } }));
			await expect(runAccountImport(withFiles, everything, () => {})).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(5000);
			expect(new Set(deleted())).toEqual(new Set(all.map((name) => stored(key(name)))));
			expect(deleteFile).toHaveBeenCalledTimes(10);
		} finally {
			vi.useRealTimers();
		}
	});

	it("deletes and counts the file of a record that was skipped", async () => {
		answer((input) =>
			input.area === "documents"
				? { ids: { letter: { l1: "L1" } }, skipped: [{ kind: "resumes", reason: "unreadable", count: 1 }] }
				: input.area === "versions"
					? { skipped: [{ kind: "resumeVersions", reason: "unlinked", count: 1 }] }
					: accept(input),
		);
		const summary = await runAccountImport(withFiles, { areas: { documents: "append" }, settings: {} }, () => {});
		await vi.waitFor(() =>
			expect(deleted()).toEqual(["resume.png", "version.png", "older.png"].map((name) => stored(key(name)))),
		);
		expect(summary.added.files).toBe(2);
		expect(summary.skipped).toContainEqual({ kind: "files", reason: "unlinked", count: 3 });
	});

	it("deletes the account picture's file when the account has one, unless a resume uses the same file", async () => {
		const exists = { skipped: [{ kind: "picture", reason: "exists", count: 1 }] };
		answer((input) => (input.area === "settings" ? exists : accept(input, false)));
		const summary = await runAccountImport(withFiles, everything, () => {});
		await vi.waitFor(() => expect(deleted()).toEqual([stored(key("account.png"))]));
		expect(summary.added.files).toBe(8);
		expect(summary.skipped).toEqual(exists.skipped);

		deleteFile.mockClear();
		await runAccountImport({ ...withFiles, user: { image: url("resume.png") } }, everything, () => {});
		expect(deleteFile).not.toHaveBeenCalled();
	});
});
