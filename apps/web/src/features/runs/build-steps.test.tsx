// @vitest-environment happy-dom
import type { Build } from "./queries";
import type { RunSummary } from "@reactive-resume/schema/runs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, afterEach, describe, it, expect, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query";
import { failure, NOTES, STEP_LABELS, summaryText } from "@reactive-resume/api/features/runs/words";
import { detailKey } from "./build-updates";
import { RUN_POLL_MS } from "./limits";
import { ApplicationBuild, RunCard, BesideApplication } from "./run-card";
import { applicationDetailQueryOptions } from "@/features/applications/queries";
import { ApplicationConversation } from "@/features/dorel/application-conversation";
import { useDorelPanel } from "@/features/dorel/store";
import { getAccountGeneration, setAccountScope } from "@/libs/auth/account-scope";
import { getLocaleMessages } from "@/libs/locale";
import { getQueryClient } from "@/libs/query/client";

const api = vi.hoisted(() => ({
	toast: vi.fn(),
	threads: vi.fn(),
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
	breakpoint: "wide" as "mobile" | "wide",
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast } }));
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => vi.fn(),
	useRouteContext: () => ({ flags: { builtInBuilds: api.enabled }, session: { user: { timezone: "UTC" } } }),
	Link: (props: { children: string; params: { resumeId: string }; onClick?: () => void }) => (
		<a href={`/builder/${props.params.resumeId}`} onClick={props.onClick}>
			{props.children}
		</a>
	),
	createLink: (component: unknown) => component,
}));
vi.mock("@/features/applications/components/detail/assessments", () => ({
	TargetingNoteButton: () => <button type="button">Note</button>,
}));
vi.mock("@/features/settings/ai/web-access", () => ({ WebAccessAttention: () => null }));
vi.mock("@/features/career/coach-thread", () => ({
	CoachThread: ({ threadId }: { threadId: string }) => threadId && <RunCard data={{ runId: "run" }} />,
	useCoachKnowledge: () => ({ kept: 0 }),
	useWebSearch: () => ({ canSearch: false }),
	connectionName: (label: string) => label,
	WebResearchChip: () => null,
}));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => api.confirm }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, read: () => unknown) => ({
		queryOptions: () => ({ queryKey: [name], queryFn: read }),
		queryKey: () => [name],
	});
	return {
		client: {
			runs: { get: api.get, forApplication: api.list, resume: api.resume, retry: api.retry, cancel: api.cancel },
			applications: { getById: api.job, update: api.update },
			career: { profile: api.profile },
			aiProviders: { list: api.providers },
		},
		orpc: {
			agent: {
				threads: {
					list: { ...endpoint("threads", api.threads), key: () => ["threads"] },
					attention: { key: () => ["attention"] },
				},
			},
			applications: {
				getById: endpoint("job", api.job),
				listSummary: endpoint("summary", api.job),
				list: endpoint("jobs", api.job),
			},
			career: { workspace: endpoint("workspace", api.job), profile: endpoint("profile", api.profile) },
			aiProviders: { list: endpoint("providers", api.providers) },
			documents: { list: { key: () => ["documents"] } },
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
				summaryCode: null,
				model: position === 1 ? "Local writer" : null,
				durationMs: 3000,
				members:
					position !== 5
						? []
						: [
								{
									letter: "A",
									model: "First model",
									score: 88,
									verdict: "yes",
									note: "Independent",
									noteCode: null,
									status: "ran",
								},
								{
									letter: "B",
									model: null,
									score: null,
									verdict: null,
									note: "Waiting for the provider limit to reset.",
									noteCode: "waiting",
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
			failureCode: null,
			failureValues: null,
			pause: status === "paused" ? { kind: "needs-input", posting: true, explanation: "Paste the posting." } : null,
			switch: null,
			delivered: { resumeId: null, targetingNote: false },
		},
	};
}

const button = (name: string) => screen.findByRole("button", { name });
const section = <ApplicationBuild application={{ id: "job", targetingBuildStatus: null }} />;
const card = <RunCard data={{ runId: "run" }} />;
function mount(run: Build, child = section, cache = getQueryClient()) {
	api.get.mockResolvedValue(run);
	api.job.mockResolvedValue({
		id: "job",
		targetingNotes: "Saved",
		targetingBuildStatus: run.status === "completed" ? "built" : run.status === "failed" ? "failed" : "building",
	});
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
	api.breakpoint = "wide";
	api.list.mockResolvedValue([
		{ id: "other", procedure: "search" },
		{ id: "run", procedure: "resume-package" },
		{ id: "past", procedure: "resume-package" },
	]);
	api.profile.mockResolvedValue({ builtInBuilds: true });
	api.providers.mockResolvedValue([{ enabled: true, testStatus: "success" }]);
	api.confirm.mockResolvedValue(true);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	onlineManager.setOnline(true);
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
	const retry = await button("Retry");
	expect(document.body).toHaveTextContent(
		"No reply. Steps 1 to 4 are kept. Retry starts at Editor with what this build read at the start.",
	);
	expect(document.body).not.toHaveTextContent("private-");
	fireEvent.click(retry);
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
it.each(["Resume", "Retry"] as const)("shows the panel's own error when %s is over the AI limit", async (name) => {
	const refused = { code: "TOO_MANY_REQUESTS", message: "private-error" };
	(name === "Resume" ? api.resume : api.retry).mockRejectedValueOnce(refused);
	mount(build(name === "Resume" ? "paused" : "failed"));
	if (name === "Resume")
		fireEvent.change(await screen.findByRole("textbox", { name: "Posting text or link" }), {
			target: { value: "A posting for a platform engineer" },
		});
	fireEvent.click(await button(name));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Couldn't update the build. Check the application and try again.",
	);
	expect(document.body).not.toHaveTextContent("private-error");
});
it("takes focus on the newest build, with its Retry, when a link asks for it, past a failed first read", async () => {
	const shown = vi.fn();
	// A failed read has nothing to show yet; its own Retry goes on to the build.
	api.list.mockRejectedValueOnce(new Error("offline"));
	mount(build("failed"), <ApplicationBuild application={{ id: "job", targetingBuildStatus: null }} onShown={shown} />);
	const again = await button("Try again");
	expect(shown).not.toHaveBeenCalled();
	fireEvent.click(again);
	const region = await screen.findByRole("region", { name: "Build" });
	await waitFor(() => expect(region).toHaveFocus());
	expect(region).toHaveAttribute("data-build", "run");
	expect(within(region).getByRole("button", { name: "Retry" })).toBeVisible();
	expect(shown).toHaveBeenCalledOnce();
	expect(api.retry).not.toHaveBeenCalled();
});
it("reads the newest build again before moving to it on a page that was already open", async () => {
	const shown = vi.fn();
	const application = { id: "job", targetingBuildStatus: null };
	api.list.mockResolvedValueOnce([]);
	const view = mount(build("failed"), <ApplicationBuild application={application} />);
	await waitFor(() => expect(view.container).toBeEmptyDOMElement());
	// The build ran elsewhere since; this page never heard of it.
	view.rerender(<ApplicationBuild application={application} onShown={shown} />);
	expect(await screen.findByRole("region", { name: "Build" })).toHaveFocus();
	expect(shown).toHaveBeenCalledOnce();
});
it("waits for the build's own fresh read before moving to it, though an older copy already shows", async () => {
	const shown = vi.fn();
	const view = mount(build("failed"), card);
	expect(await button("Steps")).toBeVisible();
	let arrive = (_: Build) => {};
	api.get.mockReturnValueOnce(new Promise<Build>((resolve) => (arrive = resolve)));
	view.rerender(
		<>
			{card}
			<ApplicationBuild application={{ id: "job", targetingBuildStatus: null }} onShown={shown} />
		</>,
	);
	const region = await screen.findByRole("region", { name: "Build" });
	await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
	expect(region).not.toHaveFocus();
	expect(shown).not.toHaveBeenCalled();
	act(() => arrive(build("failed")));
	await waitFor(() => expect(region).toHaveFocus());
	expect(shown).toHaveBeenCalledOnce();
});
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
	await waitFor(() => expect(api.confirm).toHaveBeenCalledWith("Build this resume again?", expect.anything()));
	await waitFor(() =>
		expect(api.update.mock.calls[0]?.[0]).toEqual({
			id: "job",
			targetingBuildStatus: "build",
			expectedBuild: { runId: "run", status: "completed" },
		}),
	);
	fireEvent.click(await button("Hide steps"));
	expect(screen.queryByRole("list")).toBeNull();
});
it("starts no rebuild when you answer Cancel", async () => {
	api.confirm.mockResolvedValue(false);
	mount(build("completed"));
	fireEvent.click(await button("Rebuild"));
	await waitFor(() => expect(api.confirm).toHaveBeenCalledOnce());
	expect(await button("Rebuild")).toBeEnabled();
	expect(api.update).not.toHaveBeenCalled();
});
it("links to the answers a build drafted, and only then", async () => {
	const run = build("completed");
	const last = run.steps.at(-1);
	if (!last) throw new Error("No steps");
	last.display.summaryCode = { code: "answers", drafted: 0 };
	const view = mount(run);
	await button("Rebuild");
	expect(screen.queryByText("Read the answers")).toBeNull();
	view.unmount();
	last.display.summaryCode = { code: "answers", drafted: 3 };
	mount(run);
	expect(await screen.findByText("Read the answers")).toBeVisible();
});
it.each([
	["mobile", false],
	["wide", true],
] as const)("closes the panel for the answers only where it covers their page (%s)", async (breakpoint, open) => {
	api.breakpoint = breakpoint;
	useDorelPanel.setState({ open: true });
	const run = build("completed");
	const last = run.steps.at(-1);
	if (!last) throw new Error("No steps");
	last.display.summaryCode = { code: "answers", drafted: 3 };
	mount(run);
	fireEvent.click(await screen.findByText("Read the answers"));
	expect(useDorelPanel.getState().open).toBe(open);
});
it("reads the documents again when a build ends, for the resume it made", async () => {
	const cache = getQueryClient();
	cache.setQueryData(["documents"], []);
	mount(build("running"), section, cache);
	await button("Cancel this run");
	expect(cache.getQueryState(["documents"])?.isInvalidated).toBe(false);
	api.get.mockResolvedValue(build("completed"));
	await act(async () => void (await cache.refetchQueries({ queryKey: detailKey(getAccountGeneration(), "run") })));
	await waitFor(() => expect(cache.getQueryState(["documents"])?.isInvalidated).toBe(true));
});
it("says No model for a step that asked none, and Not recorded where a model's name is missing", async () => {
	const run = build("completed");
	const [setup, draft, fit] = run.steps;
	if (!setup || !draft || !fit) throw new Error("No steps");
	Object.assign(setup, { key: "setup" });
	Object.assign(draft, { key: "draft", display: { ...draft.display, model: null } });
	Object.assign(fit, { key: "fit_draft" });
	mount(run);
	const model = async (name: RegExp) =>
		(await screen.findAllByRole("listitem")).find((row) => name.test(row.textContent ?? ""))?.textContent;
	expect(await model(/Save the posting/)).toContain("No model");
	expect(await model(/Draft/)).toContain("Not recorded");
	expect(await model(/Fit the draft/)).toContain("No model");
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
it.each([
	["failed", "Failed", "Retry", "retry"],
	["paused", "Paused", "Resume now", "resume"],
	["running", "Searching", null, null],
	["completed", "Finished", null, null],
] as const)(
	"shows an AI search that is %s in its conversation, with what can be done",
	async (status, word, name, call) => {
		const run = { ...build(status), applicationId: null, procedure: "role-search" };
		run.display = { ...run.display, subject: null, pause: null };
		mount(run, card);
		expect(await screen.findByText("AI search")).toBeVisible();
		expect(document.body).toHaveTextContent(word);
		fireEvent.click(await button("Steps"));
		expect(await screen.findByRole("list", { name: "Search steps" })).toBeVisible();
		for (const other of ["Retry", "Resume now", "Switch model", "Rebuild", "Start over", "Cancel this run"])
			expect(screen.queryAllByRole("button", { name: other })).toHaveLength(other === name ? 1 : 0);
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(document.body.textContent).not.toMatch(/private-|build/i);
		if (!name) return;
		api[call].mockRejectedValueOnce(new ORPCError("CONFLICT", { message: "private-error" }));
		fireEvent.click(await button(name));
		await waitFor(() => expect(api[call]).toHaveBeenCalledWith({ id: "run" }, { context: { accountId: "alice" } }));
		await waitFor(() =>
			expect(api.toast).toHaveBeenCalledWith({
				type: "error",
				description: "The AI search changed since. Check its steps before trying again.",
			}),
		);
	},
);
it("offers no Retry on a failed AI search that needs a new one, and says why a Retry was refused", async () => {
	const run = { ...build("failed"), applicationId: null, procedure: "role-search" };
	run.display = { ...run.display, subject: null };
	api.retry
		.mockRejectedValueOnce(new ORPCError("CONFLICT", { data: { reason: "run-active" } }))
		.mockRejectedValueOnce(new ORPCError("CONFLICT", { data: { reason: "run-superseded" } }));
	mount(run, card);
	fireEvent.click(await button("Steps"));
	for (const description of ["An AI search is already running.", "A newer AI search has run since this one."]) {
		if (description.startsWith("A newer"))
			api.get.mockResolvedValue({ ...run, display: { ...run.display, retryable: false } });
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
		fireEvent.click(await button("Retry"));
		await waitFor(() => expect(api.toast).toHaveBeenLastCalledWith({ type: "error", description }));
	}
	await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
	expect(screen.getByRole("list", { name: "Search steps" })).toBeVisible();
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

function channels() {
	const clients = new Set<Channel>();
	const sent = vi.fn();
	class Channel {
		onmessage?: (message: { data: unknown }) => void;
		name: string;
		constructor(name: string) {
			this.name = name;
			clients.add(this);
		}
		postMessage(data: unknown) {
			sent(data);
			for (const client of clients) if (client !== this && client.name === this.name) client.onmessage?.({ data });
		}
		close() {
			clients.delete(this);
		}
	}
	vi.stubGlobal("BroadcastChannel", Channel);
	return { sent, clients };
}

it.each([
	["paused", "Resume", "resume", "queued"],
	["failed", "Retry", "retry", "running"],
	["running", "Cancel this run", "cancel", "canceled"],
	["completed", "Rebuild", "update", "completed"],
	["failed", "Start over", "update", "failed"],
] as const)(
	"refreshes a second window after %s action without sending content or echoing",
	async (status, label, write, next) => {
		const { sent, clients } = channels();
		const run = build(status);
		const peer = getQueryClient();
		const owner = getAccountGeneration();
		const banner = ["window-application", "alice", owner, "job"];
		peer.setQueryData(banner, {});
		peer.setQueryData(["unrelated"], {});
		const sender = mount(run);
		const reader = mount(run, card, peer);
		const scoped = within(sender.container);
		fireEvent.click(await within(reader.container).findByRole("button", { name: "Steps" }));
		await within(reader.container).findByRole("button", { name: label });
		if (status === "paused")
			fireEvent.change(await scoped.findByRole("textbox"), {
				target: { value: "Never send this posting to another window" },
			});
		api.confirm.mockResolvedValue(true);
		const observed = vi.spyOn(peer, "invalidateQueries");
		api[write].mockImplementationOnce(() => {
			api.get.mockResolvedValue(build(next));
		});
		fireEvent.click(await scoped.findByRole("button", { name: label }));
		await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
		expect(sent).toHaveBeenCalledWith({ applicationId: "job", runId: "run" });
		await waitFor(() => expect(peer.getQueryData<Build>(["builds", owner, "detail", "run"])?.status).toBe(next));
		for (const queryKey of [
			["builds", owner, "detail", "run"],
			["builds", owner, "latest", "job"],
			["job"],
			banner,
			["threads"],
			["attention"],
		])
			expect(observed).toHaveBeenCalledWith({ queryKey });
		expect(peer.getQueryState(["unrelated"])?.isInvalidated).toBe(false);
		expect(api[write]).toHaveBeenCalledTimes(1);
		expect(sent).toHaveBeenCalledTimes(1);
		sender.unmount();
		reader.unmount();
		expect(clients.size).toBe(0);
	},
);

it("ignores messages about another owner, generation, package or application", async () => {
	channels();
	const cache = getQueryClient();
	mount(build("paused"), section, cache);
	await button("Resume");
	const refresh = vi.spyOn(cache, "invalidateQueries");
	const change = { applicationId: "job", runId: "run" };
	new BroadcastChannel("atw-builds:bob").postMessage(change);
	const source = new BroadcastChannel("atw-builds:alice");
	for (const data of [
		null,
		{ ...change, runId: "other" },
		{ ...change, applicationId: "other" },
		{ ...change, action: "resume" },
	])
		source.postMessage(data);
	setAccountScope("bob");
	setAccountScope("alice");
	source.postMessage(change);
	expect(refresh).not.toHaveBeenCalled();
	expect(api.resume).not.toHaveBeenCalled();
});

it.each(["preflight", "submit"])(
	"keeps the paste offline through failed %s and failed later reads with production invalidation",
	async (stage) => {
		const { sent } = channels();
		const cache = getQueryClient();
		mount(build("paused"), section, cache);
		const text = "Do not discard this draft";
		const field = await screen.findByRole("textbox");
		fireEvent.change(field, { target: { value: text } });
		const disconnect = () => {
			for (const read of [api.get, api.list, api.job]) read.mockRejectedValue(new Error("private-error"));
			throw new Error("private-error");
		};
		(stage === "preflight" ? api.get : api.resume).mockImplementationOnce(disconnect);
		const refresh = vi.spyOn(cache, "invalidateQueries");
		onlineManager.setOnline(false);
		fireEvent.click(await button("Resume"));
		expect(await screen.findByRole("alert")).not.toHaveTextContent("private-error");
		expect(refresh).not.toHaveBeenCalled();
		expect(sent).not.toHaveBeenCalled();
		expect(api.resume).toHaveBeenCalledTimes(stage === "preflight" ? 0 : 1);
		expect(field).toHaveValue(text);
		onlineManager.setOnline(true);
		await act(async () => {
			await cache.invalidateQueries();
		});
		await waitFor(() => expect(screen.queryByRole("button", { name: "Resume" })).toBeNull());
		expect(screen.getByRole("textbox")).toHaveValue(text);
	},
);

it.each(["running", "queued"] as const)("cancels the same %s build across a lease renewal", async (status) => {
	const run = build(status);
	mount(run);
	api.confirm.mockImplementationOnce(() => {
		api.get.mockResolvedValue({ ...run, updatedAt: new Date(run.updatedAt.getTime() + 5000) });
		return true;
	});
	fireEvent.click(await button("Cancel this run"));
	await waitFor(() => expect(api.cancel).toHaveBeenCalledTimes(1));
});
it.each(["superseded", "ended", "wrong job"] as const)(
	"rejects cancellation after the confirmation becomes stale (%s)",
	async (reason) => {
		const run = build("running");
		mount(run);
		api.confirm.mockImplementationOnce(() => {
			if (reason === "superseded") api.list.mockResolvedValue([{ id: "other", procedure: "resume-package" }]);
			else api.get.mockResolvedValue(reason === "ended" ? build("completed") : { ...run, applicationId: "other" });
			return true;
		});
		fireEvent.click(await button("Cancel this run"));
		await waitFor(() => expect(api.confirm).toHaveBeenCalled());
		await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel this run" })).toBeNull());
		expect(api.cancel).not.toHaveBeenCalled();
	},
);
it.each([
	["failed", "Retry"],
	["paused", "Use saved posting"],
	["completed", "Rebuild"],
	["failed", "Start over"],
] as const)("refuses a changed %s version before dispatch", async (status, label) => {
	const run = build(status);
	const cache = getQueryClient();
	mount(run, section, cache);
	const action = await button(label);
	api.get.mockResolvedValue({ ...run, updatedAt: new Date(run.updatedAt.getTime() + 1) });
	const refresh = vi.spyOn(cache, "invalidateQueries");
	fireEvent.click(action);
	await waitFor(() => expect(refresh).toHaveBeenCalled());
	expect(api.retry).not.toHaveBeenCalled();
	expect(api.resume).not.toHaveBeenCalled();
	expect(api.update).not.toHaveBeenCalled();
});

const tick = async (ms: number) =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
function waiting(ms: number) {
	const run = build("paused");
	run.display.pause = { kind: "provider-limit", provider: "Writer & Co.", until: new Date(Date.now() + ms) };
	return run;
}
it("waits for the reset, allows delayed pickup, then follows the worker to completion", async () => {
	vi.useFakeTimers();
	const run = waiting(6 * RUN_POLL_MS);
	api.get
		.mockResolvedValueOnce(run)
		.mockResolvedValueOnce(run)
		.mockResolvedValueOnce(build("queued"))
		.mockResolvedValueOnce(build("running"));
	mount(build("completed"), card);
	await tick(10);
	await tick(6 * RUN_POLL_MS - 20);
	expect(api.get).toHaveBeenCalledTimes(1);
	for (const state of ["Paused", "Queued", "Building", "Built"]) {
		await tick(state === "Paused" ? 20 : RUN_POLL_MS);
		expect(document.body).toHaveTextContent(state);
	}
	await tick(10 * RUN_POLL_MS);
	expect(api.get).toHaveBeenCalledTimes(5);
	expect(api.resume).not.toHaveBeenCalled();
});
it.each([-1, 2000])("bounds pickup checks for an unchanged reset (%i ms)", async (offset) => {
	vi.useFakeTimers();
	mount(waiting(offset), card);
	await tick(1);
	await tick(5 * RUN_POLL_MS);
	expect(api.get).toHaveBeenCalledTimes(offset < 0 ? 2 : 4);
	expect(api.resume).not.toHaveBeenCalled();
});
it("drops scheduled reads on unmount and account changes", async () => {
	vi.useFakeTimers();
	const first = mount(waiting(1000), card);
	await tick(5);
	first.unmount();
	mount(waiting(1000), card);
	await tick(5);
	setAccountScope("bob");
	await tick(10 * RUN_POLL_MS);
	expect(api.get).toHaveBeenCalledTimes(2);
});
it("distinguishes a new posting pause after queue and pickup from a stale draft", async () => {
	vi.useFakeTimers();
	const run = build("paused");
	mount(run);
	await tick(20);
	fireEvent.change(screen.getByRole("textbox"), { target: { value: "This was already sent" } });
	api.resume.mockImplementationOnce(() => {
		api.get
			.mockResolvedValueOnce(build("queued"))
			.mockResolvedValueOnce(build("running"))
			.mockResolvedValue({ ...run, attempts: 2, updatedAt: new Date() });
	});
	fireEvent.click(screen.getByRole("button", { name: "Resume" }));
	await tick(30);
	expect(document.body).toHaveTextContent("Queued");
	await tick(RUN_POLL_MS);
	expect(document.body).toHaveTextContent("Building");
	await tick(RUN_POLL_MS);
	expect(screen.getByRole("textbox")).toHaveValue("");
	await tick(4 * RUN_POLL_MS);
	expect(api.get).toHaveBeenCalledTimes(5);
	expect(api.resume).toHaveBeenCalledTimes(1);
});

it("returns to the visible retained Split section after A, B, A and falls back inline when hidden", async () => {
	const retained = (selected: string, second: boolean) => (
		<BesideApplication value={selected}>
			<div hidden={selected !== "job"}>{section}</div>
			{second && (
				<div hidden={selected !== "b"}>
					<ApplicationBuild application={{ id: "b", targetingBuildStatus: null }} />
				</div>
			)}
			{card}
		</BesideApplication>
	);
	api.list.mockImplementation(({ applicationId }) =>
		Promise.resolve([{ id: applicationId === "b" ? "other" : "run", procedure: "resume-package" }]),
	);
	const view = mount(build("canceled"), retained("job", false));
	await button("See the steps");
	const a = screen.getByRole("region", { name: "Build" });
	vi.spyOn(a, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
	const scroll = vi.spyOn(a, "scrollIntoView");
	api.get.mockImplementation(async ({ id }) => ({
		...build("canceled"),
		id,
		applicationId: id === "other" ? "b" : "job",
	}));
	view.rerender(retained("b", true));
	const b = await screen.findByRole("region", { name: "Build" });
	const other = vi.spyOn(b, "scrollIntoView");
	expect(b).not.toBe(a);
	expect(await button("Steps")).toBeVisible();
	view.rerender(retained("job", true));
	fireEvent.click(await button("See the steps"));
	expect(a).toHaveFocus();
	expect(scroll).toHaveBeenCalledOnce();
	expect(other).not.toHaveBeenCalled();
	a.hidden = true;
	fireEvent.click(await button("See the steps"));
	expect(await button("Hide steps")).toBeVisible();
	expect(scroll).toHaveBeenCalledOnce();
});

it("shows every recorded reviewer, including AA", async () => {
	const run = build("completed");
	const review = run.steps.at(-1)?.display;
	const member = review?.members[0];
	if (!review || !member) throw new Error("Missing review fixture");
	review.members = Array.from({ length: 27 }, (_, index) => ({
		...member,
		letter: index === 26 ? "AA" : String.fromCharCode(65 + index),
		model: "Recorded member " + (index + 1),
	}));
	mount(run);
	fireEvent.click(await screen.findByRole("button", { name: /Review round 1/ }));
	expect(screen.getAllByText(/^Recorded member /)).toHaveLength(27);
	expect(screen.getByText("AA")).toBeVisible();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

it("guards a rebuild even if another window cancels a newer package during the connection check", async () => {
	const { sent } = channels();
	mount(build("completed"), card);
	fireEvent.click(await button("Steps"));
	const rebuild = await button("Rebuild");
	const pending = deferred<{ builtInBuilds: boolean }>();
	api.profile.mockReturnValueOnce(pending.promise);
	api.update.mockRejectedValueOnce({ code: "CONFLICT", message: "private error" });
	fireEvent.click(rebuild);
	await waitFor(() => expect(api.profile).toHaveBeenCalledTimes(2));
	api.list.mockResolvedValue([{ id: "new", procedure: "resume-package" }]);
	api.job.mockResolvedValue({ id: "job", targetingBuildStatus: null });
	pending.resolve({ builtInBuilds: true });
	expect(await screen.findByRole("alert")).toHaveTextContent("The build changed");
	expect(api.update.mock.calls[0]?.[0]).toEqual({
		id: "job",
		targetingBuildStatus: "build",
		expectedBuild: { runId: "run", status: "completed" },
	});
	expect(sent).not.toHaveBeenCalled();
	expect(screen.queryByRole("button", { name: "Rebuild" })).toBeNull();
});

it("reports a refused application Rebuild after the section switches to the newer run", async () => {
	mount(build("completed"));
	api.update.mockImplementationOnce(async () => {
		api.list.mockResolvedValue([{ id: "new", procedure: "resume-package" }]);
		api.get.mockResolvedValue({ ...build("canceled"), id: "new" });
		throw { code: "CONFLICT" };
	});
	fireEvent.click(await button("Rebuild"));
	await screen.findByText("Canceled");
	expect(screen.queryByRole("button", { name: "Rebuild" })).toBeNull();
	expect(api.toast).toHaveBeenCalledWith(
		expect.objectContaining({ type: "error", description: expect.stringContaining("The build changed") }),
	);
});

it("shares overdue checks across staggered views until the last reader leaves", async () => {
	vi.useFakeTimers();
	const cache = getQueryClient();
	const run = waiting(-1);
	const first = mount(run, card, cache);
	await tick(31000);
	const second = mount(run, section, cache);
	await tick(50);
	const afterMount = api.get.mock.calls.length;
	await tick(60000);
	expect(api.get).toHaveBeenCalledTimes(afterMount + 1);
	first.unmount();
	await tick(120000);
	expect(api.get).toHaveBeenCalledTimes(afterMount + 3);
	second.unmount();
	await tick(120000);
	expect(api.get).toHaveBeenCalledTimes(afterMount + 3);
});

it("checks an overdue provider after a long lease and resumes normal polling", async () => {
	vi.useFakeTimers();
	mount(waiting(1000), card);
	await tick(5);
	await tick(32000);
	expect(api.get).toHaveBeenCalledTimes(4);
	api.get.mockResolvedValueOnce(build("running")).mockResolvedValue(build("completed"));
	await tick(60000);
	expect(document.body).toHaveTextContent("Building");
	await tick(RUN_POLL_MS);
	expect(document.body).toHaveTextContent("Built");
	await tick(180000);
	expect(api.get).toHaveBeenCalledTimes(6);
	expect(api.resume).not.toHaveBeenCalled();
});

it("suspends overdue pickup checks while hidden and stops after unmount", async () => {
	vi.useFakeTimers();
	const view = mount(waiting(-1), card);
	await tick(5);
	await tick(31000);
	expect(api.get).toHaveBeenCalledTimes(2);
	const visibility = vi.spyOn(document, "visibilityState", "get");
	try {
		visibility.mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		await tick(180000);
		expect(api.get).toHaveBeenCalledTimes(2);
		visibility.mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await tick(50);
		const onReturn = api.get.mock.calls.length;
		await tick(60000);
		expect(api.get).toHaveBeenCalledTimes(onReturn + 1);
		view.unmount();
		await tick(180000);
		expect(api.get).toHaveBeenCalledTimes(onReturn + 1);
	} finally {
		visibility.mockRestore();
	}
});

it.each([false, true])("keeps a draft through a failed reconnect in This application (popup %s)", async (followed) => {
	const cache = getQueryClient();
	cache.setDefaultOptions({ queries: { ...cache.getDefaultOptions().queries, retry: false, staleTime: 0 } });
	api.threads.mockResolvedValue([
		{ id: "thread", scope: "application", applicationId: "job", archivedAt: null, lastMessageAt: new Date() },
	]);
	mount(
		build("paused"),
		<ApplicationConversation
			followed={followed}
			application={{ id: "job", company: "Example", role: "Developer", status: "saved" }}
			tab={undefined}
			modelSlot={null}
		/>,
		cache,
	);
	fireEvent.click(await button("Steps"));
	const field = await screen.findByRole("textbox");
	fireEvent.change(field, { target: { value: "Keep my posting here" } });
	onlineManager.setOnline(false);
	api.get.mockRejectedValue(new Error("offline"));
	api.threads.mockRejectedValue(new Error("unreachable"));
	fireEvent.click(await button("Resume"));
	await screen.findByRole("alert");
	onlineManager.setOnline(true);
	await waitFor(() => expect(cache.getQueryState(["threads"])?.status).toBe("error"));
	await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Keep my posting here"));
	expect(screen.queryByText("This conversation couldn't be opened.")).toBeNull();
	expect(api.resume).not.toHaveBeenCalled();
});

it("rechecks a paused snapshot when a matching signal arrived during the first read", async () => {
	channels();
	const pending = deferred<Build>();
	api.get.mockReturnValueOnce(pending.promise);
	mount(build("completed"), card);
	await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
	const peer = new BroadcastChannel("atw-builds:alice");
	peer.postMessage({ applicationId: "job", runId: "run" });
	peer.postMessage({ applicationId: "job", runId: "run" });
	pending.resolve(build("paused"));
	expect(await screen.findByText("Built")).toBeVisible();
	expect(api.get).toHaveBeenCalledTimes(2);
	expect(api.resume).not.toHaveBeenCalled();
});

it("shows the final recorded reviewer scores on the closed card without inventing a missing score", async () => {
	const run = build("completed");
	const first = run.steps.at(-1);
	if (!first?.display.members[0]) throw new Error("Missing review fixture");
	const second = structuredClone(first);
	first.display.members[0].score = 73;
	second.position++;
	second.display.label = "Review round 2";
	run.steps.push(second);
	run.display.kept.push(second.position);
	mount(run, card);
	const group = await screen.findByRole("group", { name: "Review round 2" });
	expect(document.body).not.toHaveTextContent("73%");
	expect(group).toHaveTextContent("A 88%");
	expect(group).toHaveTextContent("B Not recorded");
	expect(screen.queryByRole("list")).toBeNull();
	expect(document.body).not.toHaveTextContent("private-");
});
it("names the stopped step and provider reset before opening and uses first person in the panel", async () => {
	const run = waiting(0);
	run.display.pause = { kind: "provider-limit", provider: "Work", until: run.createdAt };
	mount(run, card);
	await button("Steps");
	const status = screen.getByRole("status");
	await waitFor(() => expect(status).toHaveTextContent("Save the posting"));
	expect(status.textContent).toMatch(/goes on at .*12:30/);
	fireEvent.click(await button("Steps"));
	expect(document.body.textContent).toMatch(/I go on at .*12:30/);
});
it("puts Rebuild beside the application Build heading", async () => {
	mount(build("completed"));
	const action = await button("Rebuild");
	expect(action.closest("h2")).toHaveTextContent("Build");
});

const CHANGED = "The build changed. Check the latest build before starting a new one.";
const surfaces = [
	["application", section],
	["conversation", card],
] as const;
/** The failed box, opened first in the conversation. */
async function failedBox(child: typeof section, cache = getQueryClient()) {
	mount(build("failed"), child, cache);
	if (child === card) fireEvent.click(await button("Steps"));
	const retry = await button("Retry");
	return { retry, box: retry.closest<HTMLElement>(".bg-danger-soft") };
}

it.each(surfaces)("starts a failed build over from the box beside Retry (%s)", async (_name, child) => {
	const { retry, box } = await failedBox(child);
	const again = await button("Start over");
	expect(box).toContainElement(again);
	expect(within(box as HTMLElement).getAllByRole("button")).toEqual([retry, again]);
	expect(box).toHaveTextContent(
		"No reply. Steps 1 to 4 are kept. Retry starts at Editor with what this build read at the start. Start over reads your resume, length and facts again.",
	);
	const sent = deferred<void>();
	api.update.mockReturnValueOnce(sent.promise);
	fireEvent.click(again);
	await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
	expect(api.update).toHaveBeenCalledWith(
		{ id: "job", targetingBuildStatus: "build", expectedBuild: { runId: "run", status: "failed" } },
		{ context: { accountId: "alice" } },
	);
	expect(retry).toBeDisabled();
	expect(again).toBeDisabled();
	// A second press while the first is on its way sends nothing.
	fireEvent.click(again);
	sent.resolve();
	await waitFor(() => expect(again).toBeEnabled());
	expect(api.update).toHaveBeenCalledTimes(1);
	expect(api.confirm).not.toHaveBeenCalled();
	expect(api.retry).not.toHaveBeenCalled();
});

it("disables Start over while Retry is on its way", async () => {
	const { retry } = await failedBox(section);
	const again = await button("Start over");
	const sent = deferred<void>();
	api.retry.mockReturnValueOnce(sent.promise);
	fireEvent.click(retry);
	await waitFor(() => expect(again).toBeDisabled());
	expect(retry).toBeDisabled();
	sent.resolve();
	await waitFor(() => expect(again).toBeEnabled());
	expect(api.update).not.toHaveBeenCalled();
});

it.each(
	surfaces.flatMap(([name, child]) =>
		["server", "account", "loading profile", "failed profile", "connection", "tested connection"].map(
			(missing) => [name, missing, child] as const,
		),
	),
)("shows only Retry in the %s without the %s", async (_name, missing, child) => {
	api.enabled = missing !== "server";
	if (missing === "account") api.profile.mockResolvedValue({ builtInBuilds: false });
	if (missing === "loading profile") api.profile.mockReturnValue(new Promise(() => {}));
	if (missing === "failed profile") api.profile.mockRejectedValue(new Error("offline"));
	if (missing === "connection") api.providers.mockResolvedValue([]);
	if (missing === "tested connection") api.providers.mockResolvedValue([{ enabled: true, testStatus: "failure" }]);
	const { box } = await failedBox(child);
	await waitFor(() => expect(api.providers).toHaveBeenCalled());
	await act(async () => {
		await new Promise((done) => setTimeout(done, 20));
	});
	expect(within(box as HTMLElement).getAllByRole("button")).toHaveLength(1);
	expect(box).toHaveTextContent("Retry starts at Editor with what this build read at the start.");
	expect(box).not.toHaveTextContent("Start over");
});

it.each(surfaces)("says inline that the build changed when Start over is refused (%s)", async (_name, child) => {
	const { box } = await failedBox(child);
	const again = await button("Start over");
	api.update.mockRejectedValueOnce({ code: "CONFLICT", message: "private-error" });
	fireEvent.click(again);
	const message = await screen.findByRole("alert");
	expect(message).toHaveTextContent(CHANGED);
	expect(box?.nextElementSibling).toBe(message);
	expect(api.toast).not.toHaveBeenCalled();
});

it.each(["preflight", "submit"])(
	"says the build changed after the application switches to the newer run (%s)",
	async (stage) => {
		await failedBox(section);
		const again = await button("Start over");
		const newer = () => {
			api.list.mockResolvedValue([{ id: "new", procedure: "resume-package" }]);
			api.get.mockResolvedValue({ ...build("queued"), id: "new" });
			api.job.mockResolvedValue({ id: "job", targetingBuildStatus: "building" });
		};
		if (stage === "preflight") newer();
		else
			api.update.mockImplementationOnce(async () => {
				newer();
				throw { code: "CONFLICT" };
			});
		fireEvent.click(again);
		await screen.findByText("Queued");
		expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ type: "error", description: CHANGED }));
		expect(api.toast).toHaveBeenCalledTimes(1);
		expect(api.update).toHaveBeenCalledTimes(stage === "preflight" ? 0 : 1);
	},
);

/** The section as the application page shows it: the job's build status comes from the job. */
function JobSection() {
	const { data } = useQuery(applicationDetailQueryOptions("job"));
	return data ? <ApplicationBuild application={data} /> : null;
}

it.each([0, 10, 40, 80, 200])(
	"says the build changed when the job's status moves on with it (list %i ms after the job)",
	async (delay) => {
		await failedBox(<JobSection />);
		const again = await button("Start over");
		api.update.mockImplementationOnce(async () => {
			api.job.mockResolvedValue({ id: "job", targetingBuildStatus: "building" });
			api.get.mockResolvedValue({ ...build("queued"), id: "new" });
			api.list.mockImplementation(async () => {
				await new Promise((done) => setTimeout(done, delay));
				return [{ id: "new", procedure: "resume-package" }];
			});
			throw { code: "CONFLICT" };
		});
		fireEvent.click(again);
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ type: "error", description: CHANGED }));
		await screen.findByText("Queued");
		expect(api.toast).toHaveBeenCalledTimes(1);
	},
);

it("says the build changed when the job was cleared in another window", async () => {
	await failedBox(<JobSection />);
	const again = await button("Start over");
	api.job.mockResolvedValue({ id: "job", targetingBuildStatus: null });
	fireEvent.click(again);
	await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ type: "error", description: CHANGED }));
	expect(api.update).not.toHaveBeenCalled();
});

it.each([
	["application", <JobSection key="job" />],
	["conversation", card],
] as const)("says the build changed when another window pressed Retry (%s)", async (_name, child) => {
	await failedBox(child);
	const again = await button("Start over");
	api.get.mockResolvedValue(build("queued"));
	api.job.mockResolvedValue({ id: "job", targetingBuildStatus: "building" });
	fireEvent.click(again);
	await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ type: "error", description: CHANGED }));
	await screen.findByText("Queued");
	expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
	expect(api.toast).toHaveBeenCalledTimes(1);
	expect(api.update).not.toHaveBeenCalled();
});

it("keeps the message under the box in the conversation, where the failed run's card stays", async () => {
	const { box } = await failedBox(card);
	const again = await button("Start over");
	api.update.mockImplementationOnce(async () => {
		api.list.mockResolvedValue([{ id: "new", procedure: "resume-package" }]);
		api.job.mockResolvedValue({ id: "job", targetingBuildStatus: "building" });
		throw { code: "CONFLICT" };
	});
	fireEvent.click(again);
	expect(await screen.findByRole("alert")).toHaveTextContent(CHANGED);
	expect(within(box as HTMLElement).queryAllByRole("button")).toEqual([]);
	expect(api.toast).not.toHaveBeenCalled();
});

it.each(["profile", "providers"] as const)("starts nothing when the fresh %s no longer allows it", async (gone) => {
	await failedBox(section);
	const again = await button("Start over");
	if (gone === "profile") api.profile.mockResolvedValue({ builtInBuilds: false });
	else api.providers.mockResolvedValue([]);
	fireEvent.click(again);
	expect(await screen.findByRole("alert")).toHaveTextContent(CHANGED);
	expect(api.update).not.toHaveBeenCalled();
});

/** The account's connections as Settings lists them; `off` and `untested` can't be used. */
const connections = [
	{ id: "work", label: "Work", model: "writer-1", enabled: true, testStatus: "success" },
	{ id: "home", label: "Home", model: "vendor/Writer-2", enabled: true, testStatus: "success" },
	{ id: "spare", label: "Spare", model: "reviewer-3", enabled: true, testStatus: "success" },
	{ id: "off", label: "Off", model: "off", enabled: false, testStatus: "success" },
	{ id: "untested", label: "Untested", model: "untested", enabled: true, testStatus: "untested" },
];
const [work, home] = connections.map(({ id, label, model }) => ({ id, label, model })) as [
	{ id: string; label: string; model: string },
	{ id: string; label: string; model: string },
];
type Switch = NonNullable<Build["display"]["switch"]>;
const writerSwitch: Switch = { role: "writer", current: work };
const reviewerSwitch = (letters = ["C"], usedModels = ["writer-2"]): Switch => ({
	role: "reviewer",
	letters: letters.map((letter) => ({ letter, current: work })),
	usedModels,
});
/** A build that failed, or waits for a limit, where `at` can take another model. */
function switchable(status: "failed" | "paused", at: Build["display"]["switch"]) {
	const run = build(status);
	run.attempts = 3;
	if (status === "paused") run.display.pause = { kind: "provider-limit", provider: "Work", until: run.createdAt };
	run.display.switch = at;
	return run;
}
/** Mounts the run on a surface with its Switch model button ready. */
async function mountSwitch(run: Build, child = section) {
	api.providers.mockResolvedValue(connections);
	mount(run, child);
	if (child === card) fireEvent.click(await button("Steps"));
	const trigger = await button("Switch model");
	await waitFor(() => expect(trigger).toBeEnabled());
	return trigger;
}
const rows = () => screen.getAllByRole("menuitem").map((row) => row.textContent);

describe("Switch model", () => {
	it.each(surfaces)(
		"sits after Retry on a failed writer step and lists the other usable models (%s)",
		async (_n, child) => {
			const trigger = await mountSwitch(switchable("failed", writerSwitch), child);
			const box = trigger.closest<HTMLElement>(".bg-danger-soft");
			expect(
				within(box as HTMLElement)
					.getAllByRole("button")
					.map((each) => each.textContent),
			).toEqual(["Retry", "Switch model", "Start over"]);
			fireEvent.click(trigger);
			const menu = await screen.findByRole("menu");
			// Settings' order, without the one in use, the one that is off and the one never tested.
			expect(rows()).toEqual(["Homevendor/Writer-2", "Sparereviewer-3"]);
			expect(menu).toHaveTextContent("For this run only.");
			expect(menu).not.toHaveTextContent("Reviewer");
			expect(menu).not.toHaveTextContent("Not independent");
		},
	);

	it.each(surfaces)("retries a failed run with the model chosen, once (%s)", async (_n, child) => {
		const trigger = await mountSwitch(switchable("failed", writerSwitch), child);
		const sent = deferred<void>();
		api.retry.mockReturnValueOnce(sent.promise);
		fireEvent.click(trigger);
		fireEvent.click(await screen.findByRole("menuitem", { name: /Home/ }));
		await waitFor(() => expect(api.retry).toHaveBeenCalledTimes(1));
		expect(api.retry).toHaveBeenCalledWith(
			{ id: "run", model: { role: "writer", connectionId: "home", attempts: 3 } },
			{ context: { accountId: "alice" } },
		);
		// Everything the run offers waits for the answer.
		for (const name of ["Retry", "Switch model", "Start over"]) expect(await button(name)).toBeDisabled();
		sent.resolve();
		await waitFor(() => expect(trigger).toBeEnabled());
		expect(api.retry).toHaveBeenCalledTimes(1);
		expect(api.resume).not.toHaveBeenCalled();
	});

	it("sits after Resume now at one reviewer's limit, names the reviewer, and resumes with the model", async () => {
		const trigger = await mountSwitch(switchable("paused", reviewerSwitch()));
		const box = trigger.closest<HTMLElement>(".bg-warn-soft");
		expect(
			within(box as HTMLElement)
				.getAllByRole("button")
				.map((each) => each.textContent),
		).toEqual(["Resume now", "Switch model", "Cancel this run"]);
		expect(box).toHaveTextContent("when the limit resets. To go on sooner, give reviewer C another model.");
		fireEvent.click(trigger);
		expect(await screen.findByRole("group", { name: "Reviewer C" })).toBeVisible();
		// The vendor prefix and the letter case don't hide that Home runs a writer's model.
		expect(rows()).toEqual(["Homevendor/Writer-2· Not independent", "Sparereviewer-3"]);
		fireEvent.click(screen.getByRole("menuitem", { name: /Home/ }));
		await waitFor(() =>
			expect(api.resume).toHaveBeenCalledWith(
				{ id: "run", model: { role: "reviewer", letter: "C", connectionId: "home", attempts: 3 } },
				{ context: { accountId: "alice" } },
			),
		);
		expect(api.retry).not.toHaveBeenCalled();
	});

	it("gives each of several waiting reviewers its own list, and marks a model another of them uses", async () => {
		const at: Switch = {
			role: "reviewer",
			letters: [
				{ letter: "B", current: work },
				{ letter: "C", current: home },
			],
			usedModels: ["another"],
		};
		const trigger = await mountSwitch(switchable("paused", at));
		expect(document.body).toHaveTextContent("To go on sooner, switch the model.");
		fireEvent.click(trigger);
		const list = async (letter: string) =>
			within(await screen.findByRole("group", { name: `Reviewer ${letter}` }))
				.getAllByRole("menuitem")
				.map((row) => row.textContent);
		expect(await list("B")).toEqual(["Homevendor/Writer-2· Not independent", "Sparereviewer-3"]);
		expect(await list("C")).toEqual(["Workwriter-1· Not independent", "Sparereviewer-3"]);
	});

	it("says to switch the model at a writer's limit", async () => {
		await mountSwitch(switchable("paused", writerSwitch));
		expect(document.body).toHaveTextContent("To go on sooner, switch the model.");
	});

	it.each([
		["nothing can be switched", null, connections, "job"],
		[
			"no other connection can be used",
			writerSwitch,
			connections.filter(({ id }) => id !== "home" && id !== "spare"),
			"job",
		],
		["the build isn't the newest, which hides Retry too", writerSwitch, connections, "newer"],
	] as const)("isn't there when %s", async (_name, at, providers, latest) => {
		api.providers.mockResolvedValue(providers);
		if (latest === "newer") api.list.mockResolvedValue([{ id: "newer", procedure: "resume-package" }]);
		mount(switchable("failed", at), card);
		fireEvent.click(await button("Steps"));
		await waitFor(() => expect(api.providers).toHaveBeenCalled());
		if (latest !== "newer") await button("Retry");
		await waitFor(() => expect(screen.queryByRole("button", { name: "Switch model" })).toBeNull());
		expect(screen.queryAllByRole("button", { name: "Retry" })).toHaveLength(latest === "newer" ? 0 : 1);
		expect(document.body).not.toHaveTextContent("To go on sooner");
	});

	it("is disabled while the connections load, and offers another read when they can't", async () => {
		const reading = deferred<never>();
		api.providers.mockReturnValueOnce(reading.promise.then(() => Promise.reject(new Error("offline"))));
		mount(switchable("failed", writerSwitch));
		const trigger = await button("Switch model");
		expect(trigger).toBeDisabled();
		expect(await button("Retry")).toBeEnabled();
		api.providers.mockRejectedValue(new Error("offline"));
		reading.resolve(undefined as never);
		await waitFor(() => expect(trigger).toBeEnabled(), { timeout: 10_000 });
		fireEvent.click(trigger);
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your connections.");
		api.providers.mockResolvedValue(connections);
		fireEvent.click(screen.getByRole("menuitem", { name: "Try again" }));
		await screen.findByRole("menuitem", { name: /Home/ });
		expect(api.retry).not.toHaveBeenCalled();
	}, 15_000);

	it.each([
		[
			"run-changed",
			"CONFLICT",
			"The build or posting changed. Check the application and use the saved posting if it is current.",
		],
		[
			"role-unavailable",
			"BAD_REQUEST",
			"The build or posting changed. Check the application and use the saved posting if it is current.",
		],
		["connection-unavailable", "BAD_REQUEST", "That connection is no longer available. Choose another model."],
	])("says why a switch was refused (%s) and reads what changed again", async (reason, code, message) => {
		const trigger = await mountSwitch(switchable("failed", writerSwitch));
		api.retry.mockRejectedValueOnce({ code, message: "private-error", data: { reason } });
		const [runReads, connectionReads] = [api.get.mock.calls.length, api.providers.mock.calls.length];
		fireEvent.click(trigger);
		fireEvent.click(await screen.findByRole("menuitem", { name: /Home/ }));
		expect(await screen.findByText(message)).toHaveAttribute("role", "alert");
		expect(document.body).not.toHaveTextContent("private-error");
		// Once before the request, as for Retry, and once after its refusal.
		await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThanOrEqual(runReads + 2));
		if (reason === "connection-unavailable")
			await waitFor(() => expect(api.providers.mock.calls.length).toBeGreaterThan(connectionReads));
		else expect(api.providers).toHaveBeenCalledTimes(connectionReads);
		await waitFor(() => expect(trigger).toBeEnabled());
	});

	it.each([
		["failed", card],
		["paused", section],
	] as const)("says so and sends nothing when another window moved the %s run on", async (status, child) => {
		const trigger = await mountSwitch(switchable(status, writerSwitch), child);
		fireEvent.click(trigger);
		api.get.mockResolvedValue(build("queued"));
		fireEvent.click(await screen.findByRole("menuitem", { name: /Home/ }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Switch model" })).toBeNull());
		// The box went with the run's old state, so the message is a toast.
		await waitFor(() =>
			expect(api.toast).toHaveBeenCalledWith({
				type: "error",
				description: "The build or posting changed. Check the application and use the saved posting if it is current.",
			}),
		);
		expect(api.toast).toHaveBeenCalledTimes(1);
		expect(api.retry).not.toHaveBeenCalled();
		expect(api.resume).not.toHaveBeenCalled();
	});
});

describe("with German active", () => {
	/** A run as the server sends it, with a summary on each finished step, and every English sentence in it. */
	function sent(status: Build["status"], procedure: "resume-package" | "role-search", failedAt = 4) {
		const run = build(status);
		const names = Object.entries(STEP_LABELS[procedure] ?? {});
		const did: Record<string, RunSummary> = {
			setup: procedure === "role-search" ? { code: "targets", roles: 2 } : { code: "posting-saved" },
			draft: { code: "draft", classification: "stretch" },
			fit_draft: { code: "pages", pages: 3, target: 2 },
			mechanical_draft: { code: "terms", matched: 7, total: 9 },
			editor: { code: "edited", changed: true },
			review_1: { code: "reviewers", answered: 1, total: 3 },
			finish: { code: "note-prepared" },
			find: { code: "titles", titles: 3, over: 1, dropped: 2, companies: 1, web: null },
			shortlist: { code: "shortlist", picked: 5, now: 2, waiting: 3, missed: 1 },
			read: { code: "opened", open: 1, closed: 1, unchecked: 1, notOne: 1, known: 1 },
			terms: { code: "terms-read", read: 1, kept: 1, failed: 1, left: 1 },
			score: { code: "scored", scored: 1, leftOut: 1, failed: 1, left: 1 },
		};
		const stoppedAt = status === "paused" ? 0 : status === "failed" ? failedAt : null;
		const done = status === "completed" ? names.length : (stoppedAt ?? 0);
		const base = run.steps[0];
		if (!base) throw new Error("No step");
		run.procedure = procedure;
		run.steps = names.map(([key, label], position) => {
			const summaryCode = (position < done && did[key]) || null;
			return {
				...base,
				key,
				position,
				status: position < done ? "done" : status === "failed" && position === stoppedAt ? "failed" : "pending",
				display: {
					label,
					summaryCode,
					summary: summaryCode && summaryText(summaryCode),
					model: null,
					durationMs: 3000,
					members:
						key !== "review_1" || position >= done
							? []
							: (["shared-model", "no-review", "provider-limit"] as const).map((noteCode, index) => ({
									letter: "ABC"[index] ?? "",
									model: "qwen",
									score: index ? null : 88,
									verdict: index ? null : "yes",
									note: NOTES[noteCode],
									noteCode,
									status: (["ran", "failed", "limited"] as const)[index] ?? "ran",
								})),
				},
			};
		});
		const why =
			status === "failed"
				? failure(procedure === "role-search" ? "The AI search couldn't finish. Try again." : "Status 503")
				: null;
		Object.assign(run.display, {
			stoppedAt,
			kept: run.steps.slice(0, done).map((step) => step.position),
			failure: why?.text ?? null,
			failureCode: why?.code ?? null,
			failureValues: why?.values ?? null,
			pause:
				status === "paused"
					? {
							kind: "needs-input",
							posting: true,
							explanation: "Paste the posting text or a public HTTPS link that opens without signing in.",
						}
					: null,
		} satisfies Partial<Build["display"]>);
		if (procedure === "role-search")
			Object.assign(run, { applicationId: null, display: { ...run.display, subject: null } });
		const { pause } = run.display;
		const english = [
			...run.steps.flatMap(({ display }) => [
				display.label,
				display.summary,
				...display.members.map((member) => member.note),
			]),
			// "Status 503." is the same in German.
			why?.code === "status" ? null : why?.text,
			pause?.kind === "needs-input" ? pause.explanation : null,
		].filter((text) => text != null);
		return { run, english };
	}
	/** The page's text with its labels for screen readers and titles, without the class names. */
	const everything = () => document.body.innerHTML.replaceAll(/ class="[^"]*"/g, "");

	beforeEach(async () => i18n.loadAndActivate(await getLocaleMessages("de-DE")));

	it.each([
		["paused", "Fügen Sie den Text der Stellenanzeige ein"],
		["failed", "„Lektorat“ fehlgeschlagen"],
		["completed", "Prüfrunde 1"],
	] as const)("shows a %s build without a sentence of the server's", async (status, expected) => {
		const { run, english } = sent(status, "resume-package");
		mount(run);
		expect(await screen.findByText(expected, { exact: false })).toBeVisible();
		for (const toggle of screen.queryAllByRole("button", { expanded: false })) fireEvent.click(toggle);
		if (status === "completed") expect(document.body).toHaveTextContent("Nutzt dasselbe Modell wie ein anderer");
		for (const text of english) expect(everything()).not.toContain(text);
	});
	it("names the only step kept and the only one not started", async () => {
		const { run } = sent("failed", "resume-package", 1);
		mount(run);
		expect(await screen.findByText("Behalten: Stellenanzeige speichern.", { exact: false })).toBeVisible();
		cleanup();
		mount(sent("failed", "resume-package", run.steps.length - 2).run);
		expect(await screen.findByText("Nicht begonnen: Abschluss")).toBeVisible();
	});
	it.each([
		["paused", "resume-package", "Stellenanzeige speichern"],
		["failed", "resume-package", "Lektorat"],
		["completed", "resume-package", "88 %"],
		["failed", "role-search", "Konditionen lesen"],
		["completed", "role-search", "KI-Suche"],
	] as const)("shows the card of a %s %s run without one, open or closed", async (status, procedure, expected) => {
		const { run, english } = sent(status, procedure);
		mount(run, card);
		const steps = await button("Schritte");
		expect(document.body).toHaveTextContent(expected.replace(/\s/g, " "));
		for (const text of english) expect(everything()).not.toContain(text);
		fireEvent.click(steps);
		for (const toggle of screen.queryAllByRole("button", { expanded: false })) fireEvent.click(toggle);
		expect(screen.getAllByRole("listitem").length).toBeGreaterThan(1);
		for (const text of english) expect(everything()).not.toContain(text);
	});
});
