import type { AccountArchive, ImportListArea, ImportSetting } from "./archive";
import type { RouterOutput } from "@/libs/orpc/client";
import { client } from "@/libs/orpc/client";

type ImportInput = Parameters<typeof client.auth.importData>[0];
type ImportResult = RouterOutput["auth"]["importData"];
type Ids = NonNullable<Extract<ImportInput, { area: "applications" }>["ids"]>;

export type ImportMode = "append" | "replace";

export type ImportChoices = {
	areas: Partial<Record<ImportListArea, ImportMode>>;
	settings: Partial<Record<ImportSetting, boolean>>;
};

export type ImportStep = ImportListArea | "settings";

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

function request(archive: AccountArchive, area: ImportStep, mode: ImportMode, ids: Ids): ImportInput {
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
		case "settings":
			return { area };
	}
}

export function importSteps(choices: ImportChoices): ImportStep[] {
	const order: ImportListArea[] = ["documents", "directory", "applications", "knowledge", "jobSearch", "coach"];
	const steps: ImportStep[] = order.filter((area) => choices.areas[area]);
	if (Object.values(choices.settings).some(Boolean)) steps.push("settings");
	return steps;
}

export async function runAccountImport(
	archive: AccountArchive,
	choices: ImportChoices,
	onStep: (step: ImportStep) => void,
): Promise<ImportSummary> {
	const ids: Ids = {};
	const summary: ImportSummary = { added: {}, skipped: [], madePrivate: 0, shortened: [], attachments: 0 };

	for (const step of importSteps(choices)) {
		onStep(step);
		const input =
			step === "settings"
				? {
						area: step,
						ids,
						preferences: choices.settings.preferences ? archive.user : null,
						aiLimits: choices.settings.aiLimits ? archive.career.aiLimits : null,
						resumeRules: choices.settings.resumeRules ? archive.career.resumeRules : null,
						profile: choices.settings.profile ? archive.career.profile : null,
					}
				: request(archive, step, choices.areas[step] ?? "append", ids);
		const result = await client.auth.importData(input);
		mergeIds(ids, result.ids);
		for (const [kind, count] of Object.entries(result.added)) summary.added[kind] = (summary.added[kind] ?? 0) + count;
		summary.skipped.push(...result.skipped);
		summary.madePrivate += result.madePrivate;
		summary.shortened.push(...result.shortened);
		if (step === "coach") summary.attachments = archive.career.attachments.length;
	}
	return summary;
}
