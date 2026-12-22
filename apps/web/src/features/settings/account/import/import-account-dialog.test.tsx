// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { accountImportKinds } from "@reactive-resume/utils/account-import";
import { buildAccountZip } from "@reactive-resume/utils/account-zip";

const importData = vi.hoisted(() => vi.fn());
const preview = vi.hoisted(() => vi.fn(async (): Promise<object | null> => null));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ invalidate: vi.fn() }) }));
vi.mock("@/libs/orpc/client", () => ({
	client: { auth: { importData }, storage: { deleteFile: async () => {} } },
	orpc: {
		auth: { importPreview: { queryOptions: () => ({ queryKey: ["import-preview"], queryFn: preview }) } },
	},
}));

const { ImportAccountDialog, KIND_LABELS } = await import("./import-account-dialog");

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
		applicationProfile: null,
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
	expect(
		screen.getByText("Some of this import may already be in your account, so check before you import again."),
	).toBeTruthy();
	expect(screen.queryByText(/Nothing from the failed step/)).toBeNull();
	expect(screen.getByText("Version history")).toBeTruthy();
});

it("lists Files first while it runs, then how many came in, couldn't be read, and the attachments left out", async () => {
	const key = (name: string) => `uploads/u1/pictures/${name}`;
	const file = (name: string) => ({ key: key(name), base64: btoa(name) });
	importData.mockImplementation(async (input: { area: string }) =>
		input.area === "files"
			? {
					...empty,
					ids: { file: { [key("a.png")]: "uploads/me/pictures/a.png" } },
					added: { files: 1 },
					skipped: [{ kind: "files", reason: "unreadable", count: 1 }],
				}
			: { ...empty, ids: input.area === "documents" ? { resume: { r1: "R1", r2: "R2" } } : {} },
	);
	const resume = (id: string, name: string) => ({
		id,
		name: id,
		data: { ...defaultResumeData, picture: { ...defaultResumeData.picture, url: `/${key(name)}` } },
	});
	let finish = () => {};
	const documents = new Promise<void>((resolve) => (finish = resolve));
	const answer = importData.getMockImplementation();
	importData.mockImplementation(async (input: { area: string }) => {
		if (input.area === "documents") await documents;
		return answer?.(input);
	});
	const attachments = ["x", "y"].map((id) => ({ id, storageKey: `uploads/u1/agent/t1/${id}` }));
	const zip = buildAccountZip({
		exportedAt: "2026-10-20T00:00:00.000Z",
		user: { id: "u1" },
		resumes: [resume("r1", "a.png"), resume("r2", "b.png")],
		coverLetters: [],
		applications: [],
		applicationViews: [],
		career: { profile: null, aiLimits: null, resumeRules: null, threads: [{ id: "t1" }], attachments },
		uploads: { files: [file("a.png"), file("b.png")], skipped: [] },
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
	fireEvent.click(await screen.findByRole("button", { name: "Import" }));
	const steps = await screen.findByRole("list", { name: "Import steps" });
	expect(
		within(steps)
			.getAllByRole("listitem")
			.map((item) => item.textContent),
	).toEqual(["Files", "Documents", "Career conversations with Dorel"]);
	finish();
	await screen.findByText("Import finished");
	expect(screen.getByText("Files").nextElementSibling?.textContent).toBe("1");
	expect(screen.getByText("Files: 1 couldn't be read")).toBeTruthy();
	expect(screen.getByText("2 conversation attachments stay out: attachments aren't imported.")).toBeTruthy();
});

it("offers the stages, boards and application profile with their areas, says what replacing deletes, and lists what came in", async () => {
	preview.mockResolvedValueOnce({
		documents: { resumes: 0, letters: 0, locked: 0 },
		directory: { companies: 2, contacts: 1, boards: 1 },
		applications: { applications: 5, linked: 0, views: 0, stages: 3 },
		knowledge: { facts: 0, stories: 0, groups: 0 },
		jobSearch: { opportunities: 0, schedules: 0 },
		coach: { threads: 0 },
	});
	importData.mockImplementation(async ({ area }: { area: string }) => ({
		...empty,
		...(area === "applications" && {
			added: { applications: 1, stages: 2 },
			skipped: [
				{ kind: "views", reason: "limit", count: 4 },
				{ kind: "stages", reason: "limit", count: 1 },
			],
		}),
		...(area === "directory" && { added: { boards: 1 } }),
		...(area === "settings" && { added: { applicationProfile: 1 } }),
	}));
	const stage = (id: string) => ({ id, category: "interview", label: id, systemKey: null, retiredAt: null });
	const zip = buildAccountZip({
		exportedAt: "2026-10-20T00:00:00.000Z",
		user: {},
		resumes: [],
		coverLetters: [],
		applications: [{ id: "a1" }],
		applicationPipeline: { revision: 1, lanes: [stage("s1"), stage("s2")] },
		applicationProfile: { data: {}, reviewedAt: "2026-10-01T00:00:00.000Z", revision: "r1" },
		directory: { companies: [{ id: "c1" }], contacts: [], employment: [], notes: [], boards: [{ companyId: "c1" }] },
		career: { profile: null, aiLimits: null, resumeRules: null },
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
	expect(await screen.findByText("1 application, 2 custom stages")).toBeTruthy();
	expect(screen.getByText("1 company, 0 contacts, 1 job board")).toBeTruthy();
	expect(screen.getByText(/and your application profile if you have none/)).toBeTruthy();
	fireEvent.click(screen.getByRole("switch", { name: /Career preferences/ }));
	for (const button of screen.getAllByText("Replace mine")) fireEvent.click(button);
	fireEvent.click(screen.getByRole("button", { name: "Import" }));

	const confirm = await screen.findByRole("alertdialog");
	await within(confirm).findByText(/5 applications, 3 custom stages/);
	expect(within(confirm).getByText(/2 companies, 1 contact, 1 job board/)).toBeTruthy();
	fireEvent.click(within(confirm).getByRole("button", { name: "Replace and import" }));
	await screen.findByText("Import finished");
	expect(screen.getByText("Stages").nextElementSibling?.textContent).toBe("2");
	expect(screen.getByText("Job boards").nextElementSibling?.textContent).toBe("1");
	expect(screen.getByText("Application profile").nextElementSibling?.textContent).toBe("1");
	expect(screen.getByText("Saved views: 4 were over the limit")).toBeTruthy();
	expect(screen.getByText("Stages: 1 were over the limit")).toBeTruthy();
});

it("has a label for every kind the server counts", async () => {
	const labels = KIND_LABELS();
	for (const kind of accountImportKinds) {
		expect(labels[kind], kind).toBeTruthy();
		expect(labels[kind], kind).not.toBe(kind);
	}
	importData.mockResolvedValue({ ...empty, added: { companies: 4 } });
	chooseHistoryZip();
	fireEvent.click(await screen.findByRole("button", { name: "Import" }));
	await screen.findByText("Import finished");
	expect(screen.getByText("Companies")).toBeTruthy();
	expect(screen.queryByText("companies")).toBeNull();
});
