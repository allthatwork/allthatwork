import type { Application } from "@/features/applications/types";
// @vitest-environment happy-dom
import type { ApplicationReview } from "@reactive-resume/ai/application-review";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { PrepareReview } from "./prepare-review";

// What the disclosure reads: the linked resume and the account's conversations.
const data = vi.hoisted(() => ({
	resume: { applicationId: null as string | null },
	threads: [] as Array<Record<string, unknown>>,
}));
// The account's default connection as the screen reads it now; a test changes it to show what a result keeps.
const defaults = vi.hoisted(() => ({ provider: { label: "Default gateway", model: "m1" } }));
const workspace = vi.hoisted(() => ({
	answers: [{ id: "written", question: "Why us?", answer: "Written by hand", factIds: [] as string[] }],
	save: vi.fn(async (next: { answers: { id: string; question: string; answer: string; factIds: string[] }[] }) => {
		workspace.answers = next.answers;
		return true;
	}),
}));

vi.mock("../hooks", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks")>()),
	useDefaultProvider: () => ({ provider: defaults.provider }),
	useWorkspace: () => ({ settled: async () => ({ answers: workspace.answers }), save: workspace.save }),
}));
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useRouteContext: () => ({ session: { user: { id: "owner" } } }),
}));
vi.mock("@/features/resume/editor/proposals/proposal-list", () => ({ ChangeSet: () => null }));
vi.mock("@/libs/orpc/client", () => ({
	client: {},
	orpc: {
		resume: {
			getById: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ["resume", input.id],
					queryFn: async () => data.resume,
				}),
			},
		},
		agent: {
			threads: { list: { queryOptions: () => ({ queryKey: ["threads"], queryFn: async () => data.threads }) } },
		},
	},
}));

const view = (application: Partial<Application>) =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<PrepareReview
					application={
						{ id: "job", resumeId: "copy", jobDescription: "Posting", requirements: [], ...application } as Application
					}
					disabled={false}
				/>
			</I18nProvider>
		</QueryClientProvider>,
	);

afterEach(() => {
	vi.unstubAllGlobals();
});

// A prepared answer joins the ones already written; keeping it must never replace them.
it("keeps a prepared answer beside the existing answers without crypto.randomUUID (HTTP LAN origins)", async () => {
	vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const review: ApplicationReview = {
		threadId: null,
		assistantText: "",
		generationStatus: "ready",
		resume: { id: "resume", data: defaultResumeData, updatedAt: new Date(), isLocked: false },
		sets: [],
		letter: null,
		answers: [{ question: "Notice period?", answer: { answer: "Two weeks", factIds: [] }, note: null }],
		failed: [],
	};
	sessionStorage.setItem("career-draft:owner:prepare-review:job", JSON.stringify(review));
	view({ resumeId: null });
	fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
	expect(workspace.save).not.toHaveBeenCalled();
	fireEvent.click(await screen.findByRole("button", { name: "Keep answer" }));
	await waitFor(() => expect(workspace.save).toHaveBeenCalled());
	expect(await screen.findByText("Kept")).toBeVisible();
	expect(
		screen.queryByRole("textbox", { name: "Questions from the employer's form · optional" }),
	).not.toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Done" })).toBeVisible();
	const saved = workspace.save.mock.lastCall;
	expect(saved).toEqual([
		{
			answers: [
				{ id: "written", question: "Why us?", answer: "Written by hand", factIds: [] },
				{ id: expect.any(String), question: "Notice period?", answer: "Two weeks", factIds: [] },
			],
		},
		{ answers: [{ id: "written", question: "Why us?", answer: "Written by hand", factIds: [] }] },
	]);

	fireEvent.click(screen.getByRole("button", { name: "Undo" }));
	await screen.findByRole("button", { name: "Keep answer" });
	expect(workspace.answers).toEqual([{ id: "written", question: "Why us?", answer: "Written by hand", factIds: [] }]);
});

it("names the conversation's connection and the default one before Prepare sends to them", async () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	sessionStorage.clear();
	data.resume = { applicationId: "job" };
	data.threads = [
		{
			scope: "document",
			workingResumeId: "copy",
			coverLetterId: null,
			archivedAt: null,
			providerLabel: "Other gateway",
		},
	];
	view({ id: "job" });
	fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
	expect(
		await screen.findByText(
			"Sends the posting, your linked resume and Knowledge that's switched on to Other gateway, Default gateway. Your provider may charge.",
		),
	).toBeVisible();
	// The copy's conversation without a connection gets the default one when the review starts it.
	data.threads = [
		{ scope: "document", workingResumeId: "copy", coverLetterId: null, archivedAt: null, providerLabel: null },
	];
	cleanup();
	sessionStorage.clear();
	view({ id: "job" });
	fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
	expect(
		await screen.findByText(
			"Sends the posting, your linked resume and Knowledge that's switched on to Default gateway. Your provider may charge.",
		),
	).toBeVisible();
	// The conversation was switched to another connection since: the line names that one.
	data.threads = [
		{
			scope: "document",
			workingResumeId: "copy",
			coverLetterId: null,
			archivedAt: null,
			providerLabel: "Switched gateway",
		},
	];
	cleanup();
	sessionStorage.clear();
	view({ id: "job" });
	fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
	expect(
		await screen.findByText(
			"Sends the posting, your linked resume and Knowledge that's switched on to Switched gateway, Default gateway. Your provider may charge.",
		),
	).toBeVisible();
	// The default changed: the line names the new one.
	defaults.provider = { label: "New default", model: "m9" };
	cleanup();
	sessionStorage.clear();
	view({ id: "job" });
	fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
	expect(
		await screen.findByText(
			"Sends the posting, your linked resume and Knowledge that's switched on to Switched gateway, New default. Your provider may charge.",
		),
	).toBeVisible();
	defaults.provider = { label: "Default gateway", model: "m1" };
	// A resume that isn't the job's own gets a new copy, whose conversation starts on the default connection.
	data.resume = { applicationId: "another-job" };
	cleanup();
	sessionStorage.clear();
	view({ id: "job-2" });
	fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
	expect(
		await screen.findByText(
			"Sends the posting, your linked resume and Knowledge that's switched on to Default gateway. Your provider may charge.",
		),
	).toBeVisible();
});

it("names the connections saved with a result, whatever changed since, and the default for an older result", async () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const result = (id: string, madeBy?: ApplicationReview["madeBy"]) => {
		const review: ApplicationReview = {
			threadId: "thread",
			assistantText: "",
			generationStatus: "ready",
			...(madeBy ? { madeBy } : {}),
			resume: { id: "resume", data: defaultResumeData, updatedAt: new Date(), isLocked: false },
			sets: [],
			letter: null,
			answers: [],
			failed: [],
		};
		sessionStorage.setItem(`career-draft:owner:prepare-review:${id}`, JSON.stringify(review));
	};
	const headline = async (id: string, text: string) => {
		cleanup();
		view({ id, company: "Acme", role: "Designer" });
		fireEvent.click(screen.getByRole("button", { name: "Prepare drafts" }));
		expect(
			await screen.findByText(`Drafts for Acme · Designer, made by ${text}. Nothing is sent to the employer.`),
		).toBeVisible();
	};
	sessionStorage.clear();
	data.resume = { applicationId: "made" };
	data.threads = [
		{
			scope: "document",
			workingResumeId: "copy",
			coverLetterId: null,
			archivedAt: null,
			providerLabel: "Review gateway",
		},
	];

	// Made by one connection: reopened after the default changed, it still names that one only.
	result("one", [{ label: "Review gateway", model: "m2" }]);
	defaults.provider = { label: "Drafts gateway", model: "m3" };
	await headline("one", "Review gateway · m2");
	// Made by two: both, as saved.
	result("two", [
		{ label: "Review gateway", model: "m2" },
		{ label: "Default gateway", model: "m1" },
	]);
	await headline("two", "Review gateway · m2, Default gateway · m1");
	// The conversation switched to another connection since, or its connection was deleted: the saved names stay.
	data.threads = [
		{
			scope: "document",
			workingResumeId: "copy",
			coverLetterId: null,
			archivedAt: null,
			providerLabel: "Switched gateway",
		},
	];
	await headline("one", "Review gateway · m2");
	data.threads = [
		{ scope: "document", workingResumeId: "copy", coverLetterId: null, archivedAt: null, providerLabel: null },
	];
	await headline("one", "Review gateway · m2");
	// A result saved before the connections were saved with it shows what it showed before: the default.
	result("older");
	await headline("older", "Drafts gateway · m3");
	defaults.provider = { label: "Default gateway", model: "m1" };
});
