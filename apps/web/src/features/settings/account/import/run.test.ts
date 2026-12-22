import type { AccountArchive } from "./archive";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const importData = vi.hoisted(() => vi.fn());
vi.mock("@/libs/orpc/client", () => ({ client: { auth: { importData } } }));

const { importSteps, runAccountImport } = await import("./run");

const archive: AccountArchive = {
	source: "allthatwork",
	exportedAt: null,
	user: { resumePages: 2 },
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
	applications: [{ id: "a1" }],
	applicationViews: [{ name: "Ready to apply" }],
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
		});
		expect(summary).toMatchObject({
			madePrivate: 1,
			attachments: 1,
			shortened: [{ kind: "applications", field: "jobDescription", max: 20_000, count: 2 }],
		});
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
		expect(importSteps({ areas: {}, settings: { preferences: false } })).toEqual([]);
	});
});
