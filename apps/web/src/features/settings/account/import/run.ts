import type { AccountArchive, ImportListArea, ImportSetting } from "./archive";
import type { RouterOutput } from "@/libs/orpc/client";
import { ORPCError } from "@orpc/client";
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

export type ImportStep = ImportListArea | "versions" | "settings";

export type ImportSummary = {
	added: Record<string, number>;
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
			return { area, mode, resumes: archive.resumes, letters: archive.letters };
		case "directory":
			return {
				area,
				mode,
				companies: archive.directory?.companies ?? [],
				contacts: archive.directory?.contacts ?? [],
				employment: archive.directory?.employment ?? [],
				notes: archive.directory?.notes ?? [],
			};
		case "applications":
			return {
				area,
				mode,
				ids,
				applications: archive.applications,
				views: archive.applicationViews,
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

/** Sends one request, waiting out the account's request limit, which a long version history can use up. */
async function send(input: ImportInput): Promise<ImportResult> {
	for (;;) {
		try {
			return await client.auth.importData(input);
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
	// The history comes in with its documents, after the applications whose sent versions it links.
	if (choices.areas.documents && archive.versions.resumes.length + archive.versions.letters.length > 0)
		steps.splice(steps.indexOf(choices.areas.applications ? "applications" : "documents") + 1, 0, "versions");
	if (Object.values(choices.settings).some(Boolean)) steps.push("settings");
	return steps;
}

/** A step's requests, in order. They share `ids`, which each result adds to before the next one goes out. */
function requests(archive: AccountArchive, step: ImportStep, choices: ImportChoices, ids: Ids): ImportInput[] {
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
		},
	];
}

export async function runAccountImport(
	archive: AccountArchive,
	choices: ImportChoices,
	onStep: (step: ImportStep) => void,
): Promise<ImportSummary> {
	const ids: Ids = {};
	const summary: ImportSummary = { added: {}, skipped: [], madePrivate: 0, shortened: [], attachments: 0 };

	for (const step of importSteps(archive, choices)) {
		onStep(step);
		for (const input of requests(archive, step, choices, ids)) {
			const result = await send(input);
			mergeIds(ids, result.ids);
			for (const [kind, count] of Object.entries(result.added))
				summary.added[kind] = (summary.added[kind] ?? 0) + count;
			for (const skip of result.skipped) {
				const same = summary.skipped.find(({ kind, reason }) => kind === skip.kind && reason === skip.reason);
				if (same) same.count += skip.count;
				else summary.skipped.push({ ...skip });
			}
			summary.madePrivate += result.madePrivate;
			summary.shortened.push(...result.shortened);
		}
		if (step === "coach") summary.attachments = archive.career.attachments.length;
	}
	return summary;
}
