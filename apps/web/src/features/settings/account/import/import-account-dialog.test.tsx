// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { buildAccountZip } from "@reactive-resume/utils/account-zip";

const importData = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ invalidate: vi.fn() }) }));
vi.mock("@/libs/orpc/client", () => ({
	client: { auth: { importData } },
	orpc: {
		auth: { importPreview: { queryOptions: () => ({ queryKey: ["import-preview"], queryFn: async () => null }) } },
	},
}));

const { ImportAccountDialog } = await import("./import-account-dialog");

beforeAll(() => i18n.loadAndActivate({ locale: "en-US", messages: {} }));
afterEach(() => {
	cleanup();
	importData.mockReset();
});

it("brings resume rules back when their switch is on, with the resume ids from the documents step", async () => {
	importData.mockImplementation(async (input: { area: string }) => ({
		ids: input.area === "documents" ? { resume: { r1: "R1" } } : {},
		added: { [input.area]: 1 },
		skipped: [],
		madePrivate: 0,
		shortened: [],
	}));
	const resumeRules = { notes: ["Keep bullets to one line."], baseResumeId: "r1" };
	const zip = buildAccountZip({
		exportedAt: "2026-10-20T00:00:00.000Z",
		user: {},
		resumes: [{ id: "r1", name: "Resume", data: defaultResumeData }],
		coverLetters: [],
		applications: [],
		applicationViews: [],
		career: { profile: null, aiLimits: null, resumeRules, factGroups: [], factOverrides: [] },
		aiContentReports: [],
	} as never);
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<ImportAccountDialog open onOpenChange={() => {}} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	fireEvent.change(screen.getByLabelText("Choose an account export"), {
		target: { files: [new File([zip as BlobPart], "export.zip", { type: "application/zip" })] },
	});
	fireEvent.click(await screen.findByRole("switch", { name: /Resume rules/ }));
	fireEvent.click(screen.getByRole("button", { name: "Import" }));

	await waitFor(() => expect(importData).toHaveBeenCalledTimes(2));
	expect(importData.mock.calls[0]?.[0]).toMatchObject({ area: "documents" });
	expect(importData.mock.calls[1]?.[0]).toEqual({
		area: "settings",
		ids: { resume: { r1: "R1" } },
		preferences: null,
		aiLimits: null,
		resumeRules,
		profile: null,
	});
});

const chooseHistoryZip = () => {
	const zip = buildAccountZip({
		exportedAt: "2026-10-20T00:00:00.000Z",
		user: {},
		resumes: [{ id: "r1", name: "Resume", data: defaultResumeData }],
		coverLetters: [],
		applications: [{ id: "a1", sentResumeVersionId: "v1" }],
		applicationViews: [],
		career: { profile: null, aiLimits: null, resumeRules: null },
		documentVersions: { resumes: [{ id: "v1", resumeId: "r1" }], letters: [{ id: "w1", coverLetterId: "l1" }] },
		aiContentReports: [],
	} as never);
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<ImportAccountDialog open onOpenChange={() => {}} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	fireEvent.change(screen.getByLabelText("Choose an account export"), {
		target: { files: [new File([zip as BlobPart], "export.zip", { type: "application/zip" })] },
	});
};
const empty = { ids: {}, added: {}, skipped: [], madePrivate: 0, shortened: [] };

it("lists Version history while it runs, and the versions that came in with the results", async () => {
	let finish = (_result: object) => {};
	importData.mockImplementation((input: { area: string }) =>
		input.area === "versions" ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(empty),
	);
	chooseHistoryZip();
	fireEvent.click(await screen.findByRole("button", { name: "Import" }));

	const steps = await screen.findByRole("list", { name: "Import steps" });
	await waitFor(() => expect(importData).toHaveBeenCalledTimes(3));
	expect(
		within(steps)
			.getAllByRole("listitem")
			.map((item) => item.textContent),
	).toEqual(["Documents", "Applications", "Version history"]);
	finish({
		...empty,
		added: { resumeVersions: 12, letterVersions: 3 },
		skipped: [{ kind: "letterVersions", reason: "unreadable", count: 1 }],
	});
	await screen.findByText("Import finished");
	expect(screen.getByText("Resume versions").nextElementSibling?.textContent).toBe("12");
	expect(screen.getByText("Letter versions").nextElementSibling?.textContent).toBe("3");
	expect(screen.getByText("Letter versions: 1 couldn't be read")).toBeTruthy();
});

it("shows the stopped import when a batch of the history fails", async () => {
	importData.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockRejectedValueOnce({});
	chooseHistoryZip();
	fireEvent.click(await screen.findByRole("button", { name: "Import" }));
	expect((await screen.findByRole("alert")).textContent).toBe("The import stopped. Try again.");
	expect(screen.getByText(/The steps marked done were imported/)).toBeTruthy();
	expect(screen.getByText("Version history")).toBeTruthy();
});
