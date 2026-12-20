// @vitest-environment happy-dom
import type { Build } from "./queries";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, it, expect, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RUN_POLL_MS } from "./limits";
import { ApplicationBuild, RunCard, BesideApplication } from "./run-card";
import { setAccountScope } from "@/libs/auth/account-scope";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	list: vi.fn(),
	resume: vi.fn(),
	retry: vi.fn(),
	cancel: vi.fn(),
	update: vi.fn(),
	confirm: vi.fn(),
	job: vi.fn(),
	profile: vi.fn(),
	providers: vi.fn(),
	enabled: true,
}));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ flags: { builtInBuilds: api.enabled }, session: { user: { timezone: "UTC" } } }),
	Link: ({ children, params }: { children: string; params: { resumeId: string } }) => (
		<a href={`/builder/${params.resumeId}`}>{children}</a>
	),
	createLink: (component: unknown) => component,
}));
vi.mock("@/features/applications/use-application-actions", () => ({ useInvalidateApplications: () => vi.fn() }));
vi.mock("@/features/applications/components/detail/assessments", () => ({
	TargetingNoteButton: () => <button type="button">Note</button>,
}));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => api.confirm }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, read: () => unknown) => ({
		queryOptions: () => ({ queryKey: [name], queryFn: read }),
	});
	return {
		client: {
			runs: { get: api.get, forApplication: api.list, resume: api.resume, retry: api.retry, cancel: api.cancel },
			applications: { getById: api.job, update: api.update },
			career: { profile: api.profile },
			aiProviders: { list: api.providers },
		},
		orpc: {
			applications: { getById: endpoint("job", api.job) },
			career: { profile: endpoint("profile", api.profile) },
			aiProviders: { list: endpoint("providers", api.providers) },
		},
	};
});

function build(status: Build["status"]): Build {
	const stoppedAt = status === "paused" ? 0 : status === "failed" ? 4 : null;
	const count = status === "completed" ? 6 : (stoppedAt ?? 0);
	const date = new Date("2026-12-19T12:30:00Z");
	const steps = ["Save the posting", "Draft", "Fit", "Checks", "Editor", "Review round 1"].map(
		(label, position): Build["steps"][number] => ({
			position,
			key: "private-step",
			model: "private-model",
			output: "private-output",
			error: "private-error",
			usage: null,
			startedAt: null,
			finishedAt: null,
			attempts: 1,
			pauseReason: null,
			status:
				position < count
					? "done"
					: position === stoppedAt && status === "failed"
						? "failed"
						: position === 0 && status === "running"
							? "running"
							: "pending",
			display: {
				label,
				summary: position === 1 ? "Saved draft" : null,
				model: position === 1 ? "Local writer" : null,
				durationMs: 3000,
				members:
					position !== 5
						? []
						: [
								{ letter: "A", model: "First model", score: 88, verdict: "yes", note: "Independent", status: "ran" },
								{
									letter: "B",
									model: null,
									score: null,
									verdict: null,
									note: "Waiting for the provider limit to reset.",
									status: "limited",
								},
							],
			},
		}),
	);
	return {
		id: "run",
		applicationId: "job",
		procedure: "resume-package",
		status,
		steps,
		attempts: 1,
		error: "private-failure",
		pauseReason: null,
		createdAt: date,
		updatedAt: date,
		display: {
			subject: { company: "Halden", role: "Engineer" },
			stoppedAt,
			kept: steps.slice(0, count).map((s) => s.position),
			startedAt: date,
			finishedAt: status === "completed" ? date : null,
			durationMs: 660000,
			failure: status === "failed" ? "No reply." : null,
			pause: status === "paused" ? { kind: "needs-input", posting: true, explanation: "Paste the posting." } : null,
			delivered: { resumeId: null, targetingNote: false },
		},
	};
}

const button = (name: string) => screen.findByRole("button", { name });
const section = <ApplicationBuild application={{ id: "job", targetingBuildStatus: null }} />;
const card = <RunCard data={{ runId: "run" }} />;
function mount(run: Build, child = section) {
	api.get.mockResolvedValue(run);
	api.job.mockResolvedValue({
		id: "job",
		targetingNotes: "Saved",
		targetingBuildStatus: run.status === "completed" ? "built" : run.status === "failed" ? "failed" : "building",
	});
	const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(child, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={cache}>
				<I18nProvider i18n={i18n}>{children}</I18nProvider>
			</QueryClientProvider>
		),
	});
}

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	setAccountScope("alice");
	vi.resetAllMocks();
	api.enabled = true;
	api.list.mockResolvedValue([
		{ id: "other", procedure: "search" },
		{ id: "run", procedure: "resume-package" },
		{ id: "past", procedure: "resume-package" },
	]);
	api.profile.mockResolvedValue({ builtInBuilds: true });
	api.providers.mockResolvedValue([{ enabled: true, testStatus: "success" }]);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

it("omits the section without a package, even when other procedures exist", async () => {
	api.list.mockResolvedValue([{ procedure: "search" }]);
	const view = mount(build("queued"));
	expect(screen.getByText("Loading build…")).toBeVisible();
	await waitFor(() => expect(view.container).toBeEmptyDOMElement());
	expect(api.get).not.toHaveBeenCalled();
});
it("selects the newest package, hides private fields, shows retained steps and retries", async () => {
	mount(build("failed"));
	expect(await screen.findByText("Editor failed")).toBeVisible();
	expect(document.body).toHaveTextContent("at step 5 of 6");
	expect(document.body).toHaveTextContent("No reply. Steps 1 to 4 are kept.");
	expect(document.body).not.toHaveTextContent("private-");
	fireEvent.click(await button("Retry"));
	await waitFor(() => expect(api.retry).toHaveBeenCalledWith({ id: "run" }, { context: { accountId: "alice" } }));
});
it.each(["A posting for a platform engineer", "https://example.com/job"])(
	"resumes with %s and keeps rejected input for correction",
	async (input) => {
		api.resume.mockRejectedValueOnce({ code: "CONFLICT", message: "private-error" });
		mount(build("paused"));
		const field = await screen.findByRole("textbox", { name: "Posting text or link" });
		fireEvent.change(field, { target: { value: input } });
		fireEvent.click(await button("Resume"));
		expect(await screen.findByRole("alert")).toHaveTextContent("saved posting");
		expect(field).toHaveValue(input);
		expect(api.resume.mock.calls[0]?.[0]).toEqual({ id: "run", input });
		fireEvent.click(await button("Use saved posting"));
		await waitFor(() => expect(api.resume.mock.calls[1]?.[0]).toEqual({ id: "run" }));
	},
);
it("explains a provider wait, including the reset time, and sends no posting", async () => {
	const run = build("paused");
	run.display.pause = { kind: "provider-limit", provider: "Work", until: run.createdAt };
	mount(run);
	expect(await screen.findByText("Waiting for Work")).toBeVisible();
	expect(document.body).toHaveTextContent("12:30");
	expect(screen.queryByRole("textbox")).toBeNull();
	fireEvent.click(await button("Resume now"));
	await waitFor(() => expect(api.resume.mock.calls[0]?.[0]).toEqual({ id: "run" }));
});
it("asks before canceling and never lets an old confirmation act after an account change", async () => {
	api.confirm.mockResolvedValueOnce(false).mockImplementationOnce(() => {
		setAccountScope("bob");
		return true;
	});
	mount(build("queued"));
	fireEvent.click(await button("Cancel this run"));
	await waitFor(() => expect(api.confirm).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(screen.getByText("Cancel this run")).toBeEnabled());
	fireEvent.click(await button("Cancel this run"));
	await waitFor(() => expect(api.confirm).toHaveBeenCalledTimes(2));
	expect(api.cancel).not.toHaveBeenCalled();
});
it("cancels only the confirmed run", async () => {
	api.confirm.mockResolvedValue(true);
	mount(build("paused"));
	fireEvent.click(await button("Cancel this run"));
	await waitFor(() => expect(api.cancel.mock.calls[0]?.[0]).toEqual({ id: "run" }));
});
it("refuses a superseded run during preflight", async () => {
	mount(build("failed"));
	const retry = await button("Retry");
	api.list.mockResolvedValue([{ id: "newer", procedure: "resume-package" }]);
	fireEvent.click(retry);
	await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
	expect(api.retry).not.toHaveBeenCalled();
});
it("shows a conversation card, expands reviews and links only delivered outputs", async () => {
	const run = build("completed");
	run.display.delivered = { resumeId: "copy", targetingNote: true };
	mount(run, card);
	fireEvent.click(await button("Steps"));
	expect(await screen.findByText("Local writer")).toBeVisible();
	expect(document.body).toHaveTextContent("11 min");
	fireEvent.click(screen.getByRole("button", { name: /Review round/ }));
	expect(screen.getByText("First model")).toBeVisible();
	expect(document.body).toHaveTextContent("88% · Yes");
	expect(document.body).toHaveTextContent("Provider limit");
	expect(document.body).not.toHaveTextContent("Waiting");
	expect(screen.queryByRole("button", { name: "Resume now" })).toBeNull();
	expect(screen.getByRole("link")).toHaveAttribute("href", "/builder/copy");
	expect(await button("Note")).toBeVisible();
	expect(document.body).not.toHaveTextContent("private-");
	fireEvent.click(await button("Rebuild"));
	await waitFor(() => expect(api.update.mock.calls[0]?.[0]).toEqual({ id: "job", targetingBuildStatus: "build" }));
	fireEvent.click(await button("Hide steps"));
	expect(screen.queryByRole("list")).toBeNull();
});
it.each(["server", "profile", "provider"])("offers no rebuild without the %s", async (missing) => {
	api.enabled = missing !== "server";
	api.profile.mockResolvedValue({ builtInBuilds: missing !== "profile" });
	if (missing === "provider") api.providers.mockResolvedValue([]);
	mount(build("completed"));
	await waitFor(() => expect(api.providers).toHaveBeenCalled());
	expect(screen.queryByRole("link")).toBeNull();
	expect(screen.queryByRole("button", { name: "Rebuild" })).toBeNull();
});
it("offers a jump only beside this run and falls back if its section is hidden", async () => {
	const view = mount(
		build("canceled"),
		<BesideApplication value="job">
			{section}
			{card}
		</BesideApplication>,
	);
	const jump = await button("See the steps");
	const target = screen.getByRole("region", { name: "Build" });
	vi.spyOn(target, "getClientRects").mockReturnValueOnce([new DOMRect()] as unknown as DOMRectList);
	const scroll = vi.spyOn(target, "scrollIntoView");
	fireEvent.click(jump);
	expect(scroll).toHaveBeenCalled();
	view.rerender(
		<BesideApplication value="another">
			{section}
			{card}
		</BesideApplication>,
	);
	fireEvent.click(await button("Steps"));
	expect(await button("Hide steps")).toBeVisible();
});
it("hides stale detail after a failed read and allows a fresh attempt", async () => {
	api.get.mockRejectedValueOnce(new Error("private-error"));
	mount(build("canceled"), card);
	fireEvent.click(await button("Try again"));
	expect(await screen.findByText("Canceled")).toBeVisible();
	expect(document.body).not.toHaveTextContent("private-");
});
it("polls queued and running detail only, stopping on pause", async () => {
	vi.useFakeTimers();
	api.get.mockResolvedValueOnce(build("queued")).mockResolvedValueOnce(build("running"));
	mount(build("paused"), card);
	for (const elapsed of [1, RUN_POLL_MS, RUN_POLL_MS, 3 * RUN_POLL_MS])
		await act(async () => {
			await vi.advanceTimersByTimeAsync(elapsed);
		});
	expect(api.get).toHaveBeenCalledTimes(3);
	expect(document.body).toHaveTextContent("Paused");
});

it("keeps the note but hides the old copy and rebuild after a newer run", async () => {
	const run = build("completed");
	run.display.delivered = { resumeId: null, targetingNote: true };
	api.list.mockResolvedValue([{ id: "later", procedure: "resume-package" }]);
	mount(run, card);
	fireEvent.click(await button("Steps"));
	expect(await button("Note")).toBeVisible();
	expect(screen.queryByRole("link")).toBeNull();
	expect(screen.queryByRole("button", { name: "Rebuild" })).toBeNull();
});

it("keeps an unsent posting when the preflight read fails", async () => {
	mount(build("paused"));
	const field = await screen.findByRole("textbox", { name: "Posting text or link" });
	fireEvent.change(field, { target: { value: "A posting that should survive" } });
	api.get.mockRejectedValue(new Error("private-error"));
	fireEvent.click(await button("Resume"));
	expect(await screen.findByRole("alert")).not.toHaveTextContent("private-error");
	expect(field).toBeVisible();
	expect(field).toHaveValue("A posting that should survive");
	expect(api.resume).not.toHaveBeenCalled();
});

it("drops an old reply and open steps when a message switches runs", async () => {
	const view = mount(build("paused"), card);
	fireEvent.click(await button("Steps"));
	const field = await screen.findByRole("textbox", { name: "Posting text or link" });
	fireEvent.change(field, { target: { value: "Only for the original build" } });
	api.get.mockResolvedValue({ ...build("paused"), id: "later" });
	api.list.mockResolvedValue([{ id: "later", procedure: "resume-package" }]);
	view.rerender(<RunCard data={{ runId: "later" }} />);
	fireEvent.click(await button("Steps"));
	expect(await screen.findByRole("textbox", { name: "Posting text or link" })).toHaveValue("");
});

it("never shows a build or its actions from the wrong application", async () => {
	mount({ ...build("failed"), applicationId: "different" });
	expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load this build.");
	expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});
