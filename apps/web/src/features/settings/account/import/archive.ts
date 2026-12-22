import { t } from "@lingui/core/macro";
import { strFromU8, unzipSync } from "fflate";
import { replaceUploadAddress } from "@reactive-resume/utils/account-import";
import { accountBackupLimits, isAccountUploadKey } from "@reactive-resume/utils/account-zip";
import { APP_NAME } from "@reactive-resume/utils/brand";

type Rows = Record<string, unknown>[];

export type AccountArchive = {
	source: "allthatwork" | "reactive-resume";
	exportedAt: string | null;
	user: Record<string, unknown>;
	/** The uploaded files that came along and can be read, by their old storage path. */
	files: { key: string; bytes: Uint8Array }[];
	/** Every path the manifest lists as included, readable or not; null for an older export, which has no files. */
	listedFiles: string[] | null;
	resumes: Rows;
	letters: Rows;
	versions: { resumes: Rows; letters: Rows };
	applications: Rows;
	applicationViews: Rows;
	applicationStages: Rows;
	/** The saved answers for application forms, with when they were last looked over. */
	applicationProfile: Record<string, unknown> | null;
	directory?: { companies: Rows; contacts: Rows; employment: Rows; notes: Rows; boards: Rows };
	career: {
		profile: Record<string, unknown> | null;
		aiLimits: Record<string, unknown> | null;
		resumeRules: Record<string, unknown> | null;
		facts: Rows;
		factGroups: Rows;
		factOverrides: Rows;
		stories: Rows;
		artifacts: Rows;
		workspaces: Rows;
		opportunities: Rows;
		schedules: Rows;
		threads: Rows;
		messages: Rows;
		transcripts: Rows;
		attachments: Rows;
	};
};

const MAX_ENTRY_BYTES = 200 * 1024 * 1024;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

const wanted = (name: string) =>
	name === "account.json" ||
	name === "applications.json" ||
	name === "application-views.json" ||
	name === "application-stages.json" ||
	name === "application-profile.json" ||
	name === "career.json" ||
	name === "directory.json" ||
	name === "document-versions.json" ||
	name === "upload-manifest.json" ||
	/^(resumes|letters)\/[^/]+\.json$/.test(name);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const rows = (value: unknown): Rows => (Array.isArray(value) ? value.filter(isRecord) : []);

// The server counts what it can't read, so an entry that isn't a record goes along as an empty one.
const versionRows = (value: unknown): Rows =>
	Array.isArray(value) ? value.map((item) => (isRecord(item) ? item : {})) : [];

export class ArchiveError extends Error {}

/** The files the manifest lists, from the exported account's own folder only and within the export's limits. */
function readUploads(
	zip: Uint8Array,
	manifest: unknown,
	userId: unknown,
): Pick<AccountArchive, "files" | "listedFiles"> {
	if (!isRecord(manifest)) return { files: [], listedFiles: null };
	const listed = new Set<string>();
	const own = new Set<string>();
	for (const { key, path } of rows(manifest.included)) {
		if (typeof key !== "string") continue;
		listed.add(key);
		// The API takes paths up to 512 characters.
		if (key === path && key.length <= 512 && typeof userId === "string" && isAccountUploadKey(key, userId))
			own.add(key);
	}

	const keys = new Set<string>();
	let total = 0;
	unzipSync(zip, {
		filter: ({ name, originalSize }) => {
			const fits =
				originalSize <= accountBackupLimits.fileBytes &&
				total + originalSize <= accountBackupLimits.uploadBytes &&
				keys.size < accountBackupLimits.files;
			if (own.has(name) && !keys.has(name) && fits) {
				keys.add(name);
				total += originalSize;
			}
			return false;
		},
	});
	const read = (wantedKeys: ReadonlySet<string>) => unzipSync(zip, { filter: ({ name }) => wantedKeys.has(name) });
	let files: Record<string, Uint8Array> = {};
	try {
		files = read(keys);
	} catch {
		// One damaged file fails them all, so read them one by one and leave that one out.
		for (const key of keys) {
			try {
				Object.assign(files, read(new Set([key])));
			} catch {}
		}
	}
	return { files: Object.entries(files).map(([key, bytes]) => ({ key, bytes })), listedFiles: [...listed] };
}

export function readAccountArchive(bytes: Uint8Array): AccountArchive {
	let files: Record<string, Uint8Array>;
	let total = 0;
	let entries = 0;
	let tooLarge = false;
	try {
		files = unzipSync(bytes, {
			filter: (file) => {
				entries++;
				if (!wanted(file.name)) return false;
				total += file.originalSize;
				if (
					file.originalSize > MAX_ENTRY_BYTES ||
					total > MAX_TOTAL_BYTES ||
					entries > accountBackupLimits.archiveEntries
				)
					tooLarge = true;
				return !tooLarge;
			},
		});
	} catch {
		throw new ArchiveError(t`This file couldn't be read as a zip. Choose the zip that Export everything downloaded.`);
	}
	if (tooLarge) throw new ArchiveError(t`This zip is too large to be an account export.`);

	const json = (name: string): unknown => {
		const file = files[name];
		if (!file) return undefined;
		try {
			return JSON.parse(strFromU8(file));
		} catch {
			throw new ArchiveError(t`${name} in this zip isn't valid JSON.`);
		}
	};

	const account = json("account.json");
	const career = json("career.json");
	const directory = json("directory.json");
	const versions = json("document-versions.json");
	const stages = json("application-stages.json");
	const applicationProfile = json("application-profile.json");
	if (!isRecord(account) || !isRecord(career)) {
		throw new ArchiveError(
			t`This zip isn't an account export. Use the zip from Settings, Your data, Export everything, in Reactive Resume or ${APP_NAME}.`,
		);
	}

	const user = isRecord(account.user) ? account.user : {};
	const documents = (folder: string) =>
		Object.keys(files)
			.filter((name) => name.startsWith(`${folder}/`))
			.toSorted()
			.map((name) => json(name))
			.filter(isRecord);

	return {
		source:
			"factGroups" in career || "factOverrides" in career || "review" in career ? "allthatwork" : "reactive-resume",
		exportedAt: typeof account.exportedAt === "string" ? account.exportedAt : null,
		user,
		...readUploads(bytes, json("upload-manifest.json"), user.id),
		resumes: documents("resumes"),
		letters: documents("letters"),
		versions: {
			resumes: versionRows(isRecord(versions) ? versions.resumes : []),
			letters: versionRows(isRecord(versions) ? versions.letters : []),
		},
		applications: rows(json("applications.json")),
		applicationViews: rows(json("application-views.json")),
		applicationStages: rows(isRecord(stages) ? stages.lanes : []),
		applicationProfile: isRecord(applicationProfile) ? applicationProfile : null,
		directory: {
			companies: rows(isRecord(directory) ? directory.companies : []),
			contacts: rows(isRecord(directory) ? directory.contacts : []),
			employment: rows(isRecord(directory) ? directory.employment : []),
			notes: rows(isRecord(directory) ? directory.notes : []),
			boards: rows(isRecord(directory) ? directory.boards : []),
		},
		career: {
			profile: isRecord(career.profile) ? career.profile : null,
			aiLimits: isRecord(career.aiLimits) ? career.aiLimits : null,
			resumeRules: isRecord(career.resumeRules) ? career.resumeRules : null,
			facts: rows(career.facts),
			factGroups: rows(career.factGroups),
			factOverrides: rows(career.factOverrides),
			stories: rows(career.stories),
			artifacts: rows(career.artifacts),
			workspaces: rows(career.workspaces),
			opportunities: rows(career.opportunities),
			schedules: rows(career.schedules),
			threads: rows(career.threads),
			messages: rows(career.messages),
			transcripts: rows(career.transcripts),
			attachments: rows(career.attachments),
		},
	};
}

export const IMPORT_AREAS = ["documents", "directory", "applications", "knowledge", "jobSearch", "coach"] as const;
export type ImportListArea = (typeof IMPORT_AREAS)[number];

const live = (list: Rows) => list.filter((row) => !row.deletedAt && row.status !== "deleted");

export function archiveCounts(archive: AccountArchive) {
	const { career } = archive;
	return {
		directory: {
			companies: archive.directory?.companies.length ?? 0,
			contacts: archive.directory?.contacts.length ?? 0,
			boards: archive.directory?.boards.length ?? 0,
		},
		documents: { resumes: archive.resumes.length, letters: archive.letters.length },
		applications: {
			applications: archive.applications.length,
			views: archive.applicationViews.length,
			// The ones the person added; the built-in stages are in every account.
			stages: archive.applicationStages.filter((stage) => !stage.systemKey && !stage.retiredAt).length,
		},
		knowledge: {
			facts: career.facts.filter((fact) => fact.status !== "forgotten").length,
			stories: career.stories.length,
			groups: career.factGroups.length,
		},
		jobSearch: { opportunities: career.opportunities.length, schedules: career.schedules.length },
		coach: { threads: live(career.threads).length },
	} satisfies Record<ImportListArea, Record<string, number>>;
}

const PREFERENCE_KEYS = [
	"resumePages",
	"noReplyDays",
	"stalledDays",
	"interviewReminders",
	"postingChecks",
	"applicationsLayout",
];

/** The account picture, when it can come in: its file is in the zip, or it isn't one the app stored. */
export function archivePicture({ user, files }: AccountArchive): string | null {
	if (typeof user.image !== "string") return null;
	return replaceUploadAddress(user.image, (key) => (files.some((file) => file.key === key) ? key : "")) || null;
}

export function archiveSettings(archive: AccountArchive) {
	return {
		preferences: PREFERENCE_KEYS.some((key) => key in archive.user) || archivePicture(archive) !== null,
		aiLimits: archive.career.aiLimits !== null,
		resumeRules: archive.career.resumeRules !== null,
		profile: archive.career.profile !== null || archive.applicationProfile !== null,
	};
}

export type ImportSetting = keyof ReturnType<typeof archiveSettings>;
