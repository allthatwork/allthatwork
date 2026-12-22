import type { AccountArchive, ImportListArea, ImportSetting } from "./archive";
import type { RouterOutput } from "@/libs/orpc/client";
import type { AccountImportKind } from "@reactive-resume/utils/account-import";
import { ORPCError } from "@orpc/client";
import { strFromU8 } from "fflate";
import { replaceUploadAddress, replaceUploadAddresses } from "@reactive-resume/utils/account-import";
import { accountBackupLimits } from "@reactive-resume/utils/account-zip";
import { rateLimitConfig } from "@reactive-resume/utils/rate-limit";
import { client } from "@/libs/orpc/client";

type ImportInput = Parameters<typeof client.auth.importData>[0];
type ImportResult = RouterOutput["auth"]["importData"];
type Ids = NonNullable<Extract<ImportInput, { area: "applications" }>["ids"]>;

export type ImportMode = "append" | "replace";

export type ImportChoices = {
	areas: Partial<Record<ImportListArea, ImportMode>>;
	settings: Partial<Record<ImportSetting, boolean>>;
};

export type ImportStep = ImportListArea | "files" | "versions" | "settings";

export type ImportSummary = {
	added: ImportResult["added"];
	skipped: ImportResult["skipped"];
	madePrivate: number;
	shortened: ImportResult["shortened"];
	attachments: number;
};

const mergeIds = (into: Ids, from: Ids) => {
	for (const [kind, map] of Object.entries(from) as Array<[keyof Ids, Record<string, string> | undefined]>) {
		if (map) into[kind] = { ...into[kind], ...map };
	}
};

// The API takes ids up to 64 characters; one longer id would fail the whole request.
const id = (value: unknown) => (typeof value === "string" && value.length <= 64 ? value : null);

function request(archive: AccountArchive, area: ImportListArea, mode: ImportMode, ids: Ids): ImportInput {
	const { career } = archive;
	switch (area) {
		case "documents":
			return { area, mode, ids, resumes: archive.resumes, letters: archive.letters };
		case "directory":
			return {
				area,
				mode,
				companies: archive.directory?.companies ?? [],
				contacts: archive.directory?.contacts ?? [],
				employment: archive.directory?.employment ?? [],
				notes: archive.directory?.notes ?? [],
				boards: archive.directory?.boards ?? [],
			};
		case "applications":
			return {
				area,
				mode,
				ids,
				applications: archive.applications,
				views: archive.applicationViews,
				stages: archive.applicationStages,
				workspaces: career.workspaces,
				letterLinks: archive.letters.flatMap((letter) => {
					const letterId = id(letter.id);
					const applicationId = id(letter.sourceApplicationId);
					return letterId && applicationId ? [{ letterId, applicationId }] : [];
				}),
				resumeLinks: archive.resumes.flatMap((resume) => {
					const resumeId = id(resume.id);
					const applicationId = id(resume.applicationId);
					return resumeId && applicationId ? [{ resumeId, applicationId }] : [];
				}),
			};
		case "knowledge":
			return {
				area,
				mode,
				ids,
				facts: career.facts,
				groups: career.factGroups,
				overrides: career.factOverrides,
				stories: career.stories,
				artifacts: career.artifacts,
			};
		case "jobSearch":
			return { area, mode, ids, opportunities: career.opportunities, schedules: career.schedules };
		case "coach":
			return { area, mode, ids, threads: career.threads, messages: career.messages, transcripts: career.transcripts };
	}
}

/** The most JSON one request of version history carries. A larger single version goes on its own. */
const VERSION_BATCH_BYTES = 8 * 1024 * 1024;

type Versions = AccountArchive["versions"];

function versionBatches(versions: Versions): Versions[] {
	const encoder = new TextEncoder();
	const batches: Versions[] = [];
	let bytes = 0;
	let count = 0;
	for (const kind of ["resumes", "letters"] as const) {
		for (const version of versions[kind]) {
			// With the comma or bracket around it.
			const size = encoder.encode(JSON.stringify(version)).byteLength + 1;
			// The API takes as many records a request as the archive has entries.
			if (count === 0 || bytes + size > VERSION_BATCH_BYTES || count === accountBackupLimits.archiveEntries) {
				batches.push({ resumes: [], letters: [] });
				bytes = 0;
				count = 0;
			}
			batches.at(-1)?.[kind].push(version);
			bytes += size;
			count++;
		}
	}
	return batches;
}

function versionRequests(archive: AccountArchive, withApplications: boolean, ids: Ids): ImportInput[] {
	const sentLinks = archive.applications.flatMap((application) => {
		const applicationId = id(application.id);
		const resumeVersionId = id(application.sentResumeVersionId);
		const coverLetterVersionId = id(application.sentCoverLetterVersionId);
		return applicationId && (resumeVersionId || coverLetterVersionId)
			? [{ applicationId, resumeVersionId, coverLetterVersionId }]
			: [];
	});
	return versionBatches(archive.versions).map((batch, index, batches) => ({
		area: "versions",
		ids,
		resumeVersions: batch.resumes,
		letterVersions: batch.letters,
		// Every version is in by the last batch, so a link can point to any of them.
		sentLinks: withApplications && index === batches.length - 1 ? sentLinks : [],
	}));
}

const LIMIT_WINDOW_MS = rateLimitConfig.betterAuth.global.window * 1000;

/** The most base64 one request of files carries, and the most files the API takes in one. */
const FILE_BATCH = { bytes: 16 * 1024 * 1024, files: 50 };

type FileUse = { step: ImportStep; kind: keyof Ids | "picture"; id: string; keys: string[] };

/** The uploaded files each record of the archive points to, found the way the server rewrites their addresses. */
function fileUses(archive: AccountArchive): FileUse[] {
	const uses: FileUse[] = [];
	const add = (
		step: ImportStep,
		kind: FileUse["kind"],
		id: unknown,
		visit: (note: (key: string) => string) => unknown,
	) => {
		const keys = new Set<string>();
		visit((key) => {
			keys.add(key);
			return "";
		});
		if (keys.size > 0) uses.push({ step, kind, id: typeof id === "string" ? id : "", keys: [...keys] });
	};
	const letterParts = (letter: unknown) => {
		const { style, recipient, content } = (letter ?? {}) as Record<string, unknown>;
		return { style, recipient, content };
	};
	for (const { id, data } of archive.resumes)
		add("documents", "resume", id, (note) => replaceUploadAddresses(data, note));
	for (const letter of archive.letters)
		add("documents", "letter", letter.id, (note) => replaceUploadAddresses(letterParts(letter), note));
	for (const { id, data } of archive.versions.resumes)
		add("versions", "resumeVersion", id, (note) => replaceUploadAddresses(data, note));
	for (const { id, data } of archive.versions.letters)
		add("versions", "letterVersion", id, (note) => replaceUploadAddresses(letterParts(data), note));
	for (const { id, resumeFileUrl, coverLetterUrl, postingFileUrl } of archive.applications)
		add("applications", "application", id, (note) => {
			for (const url of [resumeFileUrl, coverLetterUrl, postingFileUrl])
				if (typeof url === "string") replaceUploadAddress(url, note);
		});
	const { image } = archive.user;
	if (typeof image === "string") add("settings", "picture", "", (note) => replaceUploadAddress(image, note));
	return uses;
}

type FilePlan = {
	uses: FileUse[];
	send: AccountArchive["files"];
	/** Files that stay out: they can't be read, or nothing that could come in uses them. */
	unreadable: number;
	unlinked: number;
};

function planFiles(archive: AccountArchive, choices: ImportChoices): FilePlan {
	if (!archive.listedFiles) return { uses: [], send: [], unreadable: 0, unlinked: 0 };
	const all = fileUses(archive);
	const uses = all.filter(({ step }) =>
		step === "settings"
			? choices.settings.preferences
			: step === "versions"
				? choices.areas.documents
				: choices.areas[step as ImportListArea],
	);
	const needed = new Set(uses.flatMap(({ keys }) => keys));
	// Attachments have their own line in the result, and other files belong to an area nobody chose.
	const elsewhere = new Set([
		...all.flatMap(({ keys }) => keys),
		...archive.career.attachments.map((attachment) => attachment.storageKey),
	]);
	const readable = new Set(archive.files.map(({ key }) => key));
	const unused = archive.listedFiles.filter((key) => !needed.has(key) && !elsewhere.has(key));
	return {
		uses,
		send: archive.files.filter(({ key }) => needed.has(key)),
		unreadable: [...needed, ...unused].filter((key) => !readable.has(key)).length,
		unlinked: unused.filter((key) => readable.has(key)).length,
	};
}

/** Encodes a batch when it's about to be sent, so the files aren't all in memory twice. */
function* fileRequests(files: AccountArchive["files"]): Generator<ImportInput> {
	let batch: AccountArchive["files"] = [];
	let bytes = 0;
	const input = (): ImportInput => ({
		area: "files",
		files: batch.map((file) => ({ key: file.key, base64: btoa(strFromU8(file.bytes, true)) })),
	});
	for (const file of files) {
		// With the path and the JSON around it.
		const size = Math.ceil(file.bytes.byteLength / 3) * 4 + file.key.length + 50;
		if (batch.length > 0 && (bytes + size > FILE_BATCH.bytes || batch.length === FILE_BATCH.files)) {
			yield input();
			batch = [];
			bytes = 0;
		}
		batch.push(file);
		bytes += size;
	}
	if (batch.length > 0) yield input();
}

/** Sends one request, waiting out the account's request limit, which a long version history can use up. */
async function send<T>(request: () => Promise<T>): Promise<T> {
	for (;;) {
		try {
			return await request();
		} catch (error) {
			if (!(error instanceof ORPCError) || error.code !== "TOO_MANY_REQUESTS") throw error;
			// The reset time is on the server's clock; when this one is off, wait a second at least and the window at most.
			const reset = typeof error.data?.reset === "number" ? error.data.reset - Date.now() : LIMIT_WINDOW_MS;
			await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(reset, 1000), LIMIT_WINDOW_MS)));
		}
	}
}

export function importSteps(archive: AccountArchive, choices: ImportChoices): ImportStep[] {
	const order: ImportListArea[] = ["documents", "directory", "applications", "knowledge", "jobSearch", "coach"];
	const steps: ImportStep[] = order.filter((area) => choices.areas[area]);
	if (planFiles(archive, choices).send.length > 0) steps.unshift("files");
	// The history comes in with its documents, after the applications whose sent versions it links.
	if (choices.areas.documents && archive.versions.resumes.length + archive.versions.letters.length > 0)
		steps.splice(steps.indexOf(choices.areas.applications ? "applications" : "documents") + 1, 0, "versions");
	if (Object.values(choices.settings).some(Boolean)) steps.push("settings");
	return steps;
}

/** A step's requests, in order. They share `ids`, which each result adds to before the next one goes out. */
function requests(
	archive: AccountArchive,
	step: Exclude<ImportStep, "files">,
	choices: ImportChoices,
	ids: Ids,
): ImportInput[] {
	if (step === "versions") return versionRequests(archive, Boolean(choices.areas.applications), ids);
	if (step !== "settings") return [request(archive, step, choices.areas[step] ?? "append", ids)];
	const { settings } = choices;
	return [
		{
			area: step,
			ids,
			preferences: settings.preferences ? archive.user : null,
			aiLimits: settings.aiLimits ? archive.career.aiLimits : null,
			resumeRules: settings.resumeRules ? archive.career.resumeRules : null,
			profile: settings.profile ? archive.career.profile : null,
			applicationProfile: settings.profile ? archive.applicationProfile : null,
		},
	];
}

/** Deletes stored files. One that can't be deleted stays behind, which never fails the import. */
async function deleteFiles(paths: string[]) {
	for (const filename of paths) await send(() => client.storage.deleteFile({ filename })).catch(() => {});
}

/** False when the request may have been saved although it failed: no answer came back, or only a proxy's. */
const wasRefused = (error: unknown) => error instanceof ORPCError && error.status <= 500;

export async function runAccountImport(
	archive: AccountArchive,
	choices: ImportChoices,
	onStep: (step: ImportStep) => void,
): Promise<ImportSummary> {
	const ids: Ids = {};
	const summary: ImportSummary = { added: {}, skipped: [], madePrivate: 0, shortened: [], attachments: 0 };
	const skip = ({ kind, reason, count }: ImportResult["skipped"][number]) => {
		const same = summary.skipped.find((item) => item.kind === kind && item.reason === reason);
		if (same) same.count += count;
		else if (count > 0) summary.skipped.push({ kind, reason, count });
	};

	const plan = planFiles(archive, choices);
	skip({ kind: "files", reason: "unreadable", count: plan.unreadable });
	skip({ kind: "files", reason: "unlinked", count: plan.unlinked });
	/** The stored files that no imported record uses, as old and new path. Those of an `unsure` step count as used. */
	const unusedFiles = (unsure?: ImportStep) => {
		const saved = plan.uses.filter(
			({ step, kind, id }) => step === unsure || (kind === "picture" ? summary.added.picture : ids[kind]?.[id]),
		);
		const used = new Set(saved.flatMap(({ keys }) => keys));
		return Object.entries(ids.file ?? {}).filter(([key]) => !used.has(key));
	};

	let current: ImportStep | undefined;
	try {
		for (const step of importSteps(archive, choices)) {
			current = step;
			onStep(step);
			for (const input of step === "files" ? fileRequests(plan.send) : requests(archive, step, choices, ids)) {
				const result = await send(() => client.auth.importData(input));
				mergeIds(ids, result.ids);
				for (const [kind, count] of Object.entries(result.added) as Array<[AccountImportKind, number]>)
					summary.added[kind] = (summary.added[kind] ?? 0) + count;
				result.skipped.forEach(skip);
				summary.madePrivate += result.madePrivate;
				summary.shortened.push(...result.shortened);
			}
			if (step === "coach") summary.attachments = archive.career.attachments.length;
		}
	} catch (error) {
		// Not waited for: a long list runs into the request limit, and the person should see the error now.
		void deleteFiles(unusedFiles(wasRefused(error) ? undefined : current).map(([, path]) => path));
		throw error;
	}

	// A file whose record was skipped, or a picture for an account that has one.
	const unused = unusedFiles();
	if (unused.length > 0) {
		void deleteFiles(unused.map(([, path]) => path));
		summary.added.files = (summary.added.files ?? 0) - unused.length;
		if (summary.added.files <= 0) delete summary.added.files;
		// The picture has its own line.
		const picture = plan.uses.find(({ kind }) => kind === "picture")?.keys;
		skip({ kind: "files", reason: "unlinked", count: unused.filter(([key]) => !picture?.includes(key)).length });
	}
	return summary;
}
