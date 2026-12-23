// @vitest-environment happy-dom
import type { Application } from "../types";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
	update: vi.fn(),
	bulkUpdate: vi.fn(),
	logFollowUp: vi.fn(),
	toast: vi.fn(),
	navigate: vi.fn(),
	current: null as unknown,
	byId: {} as Record<string, unknown>,
	timeZone: "UTC",
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, mutation = vi.fn()) => ({
		key: () => [name],
		queryKey: (options?: unknown) => [name, options],
		queryOptions: (options?: unknown) => ({
			queryKey: [name, options],
			queryFn: async () =>
				name === "getById"
					? (api.byId[(options as { input: { id: string } }).input.id] ?? api.current)
					: name === "list" || name === "listSummary"
						? []
						: null,
		}),
		mutationOptions: () => ({ mutationFn: mutation }),
	});
	return {
		client: { applications: { bulkUpdate: api.bulkUpdate } },
		// Sends at once when the toast lets it go, as the transport does.
		prepareRpc: async (procedure: (input: unknown) => Promise<unknown>, input: unknown) => ({
			send: () => procedure(input),
			cancel: () => {},
		}),
		orpc: {
			applications: {
				key: () => ["applications"],
				getById: endpoint("getById"),
				list: endpoint("list"),
				listSummary: endpoint("listSummary"),
				lanes: { get: endpoint("lanes") },
				stats: endpoint("stats"),
				tags: endpoint("tags"),
				update: endpoint("update", api.update),
				delete: endpoint("delete"),
				trash: endpoint("trash"),
				logFollowUp: endpoint("logFollowUp", api.logFollowUp),
			},
			career: {
				key: () => ["career"],
				profile: endpoint("profile"),
				savedItems: endpoint("savedItems"),
				workspace: endpoint("workspace"),
			},
			documents: { key: () => ["documents"], list: endpoint("documents") },
			agent: { key: () => ["agent"] },
		},
	};
});
vi.mock("./detail/activity", () => ({
	Activity: ({
		application,
		logActions,
		renderHeader,
	}: {
		application: Application;
		logActions?: ReactNode;
		renderHeader?: (log: object) => ReactNode;
	}) => (
		<div>
			{logActions}
			{renderHeader?.({ open: false, toggle: () => undefined })}
			Timeline of {application.company}
		</div>
	),
}));
vi.mock("./detail/assessments", () => ({ SearchSection: () => null, TargetingSection: () => null }));
vi.mock("./detail/next-step-card", () => ({ NextStepCard: () => null }));
vi.mock("./detail/sent-documents", () => ({
	SentDocuments: ({ application }: { application: Application }) => <p>Sent to {application.company}</p>,
}));
vi.mock("./detail/contacts", () => ({ Contacts: () => null }));
vi.mock("./application-notes", () => ({
	ApplicationNotes: ({ application }: { application: Application }) => <p>Notes on {application.id}</p>,
}));
vi.mock("./interview-dialog", () => ({ InterviewDialog: () => null }));
vi.mock("./posting-dialog", () => ({ ViewPostingButton: () => null }));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => "desktop" }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast, close: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		children,
		params,
		search,
	}: {
		to: string;
		children: ReactNode;
		params?: { tab?: string };
		search?: { round?: string; tab?: string; company?: string };
	}) =>
		to === "/dashboard/directory" ? (
			<a href={`${to}?${new URLSearchParams(search)}`}>{children}</a>
		) : (
			<a href={`#${params?.tab ?? "test-link"}${search?.round ? `?round=${search.round}` : ""}`}>{children}</a>
		),
	useNavigate: () => api.navigate,
	useRouter: () => ({ navigate: vi.fn() }),
	useRouteContext: () => ({ session: { user: { timezone: api.timeZone } } }),
}));

import { ApplicationDetailPanel, ApplicationDetailSheet } from "./application-detail-sheet";

const saved: Application = {
	id: "saved-application",
	company: "Harbor",
	companyId: null,
	role: "Engineer",
	status: "saved",
	closedReason: null,
	coverLetterId: null,
	sentResumeVersionId: null,
	sentCoverLetterVersionId: null,
	sentCheckScore: null,
	requirements: [],
	location: null,
	salary: null,
	source: null,
	sourceUrl: null,
	notes: null,
	tags: [],
	contacts: [],
	activity: [],
	appliedAt: new Date("2026-10-08T12:00:00Z"),
	createdAt: new Date("2026-10-08T12:00:00Z"),
	updatedAt: new Date("2026-10-08T12:00:00Z"),
	resumeId: "resume-1",
	jobDescription: null,
	postingSource: null,
	closesAt: null,
	postingCheckedAt: null,
	postingClosedAt: null,
	postingFileUrl: null,
	postingFileName: null,
	matchScore: null,
	aiMetadata: null,
	resumeFileUrl: "https://files.example/resume.pdf",
	resumeFileName: "resume.pdf",
	coverLetterUrl: null,
	coverLetterName: null,
	followUpAt: null,
	followUpNote: null,
	foundBy: null,
	searchFit: null,
	searchNotes: null,
	searchAt: null,
	targetingBuildStatus: null,
	targetingNotes: null,
	targetingFit: null,
	targetingReviews: [],
	targetingPrimaryLane: null,
	targetingSecondaryLane: null,
	targetingAt: null,
	targetingQuestions: [],
};

const clients: QueryClient[] = [];
const mount = (application: Application) => {
	api.current = application;
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	clients.push(client);
	vi.spyOn(client, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>{children}</I18nProvider>
		</QueryClientProvider>
	);
	return render(
		<ApplicationDetailSheet
			application={application}
			returnFocus={() => null}
			onOpenChange={vi.fn()}
			onEditDetails={vi.fn()}
		/>,
		{
			wrapper,
		},
	);
};
beforeEach(() => {
	vi.clearAllMocks();
	api.byId = {};
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	api.update.mockResolvedValue(undefined);
	api.bulkUpdate.mockResolvedValue({ updated: 1, stages: [] });
	api.timeZone = "UTC";
});

type Toast = { description: string; actionProps?: { children: string; onClick: () => void }; onClose?: () => void };
/** The toast a move shows, once it's ready. */
const moveToast = async (description: string) => {
	const find = () =>
		api.toast.mock.calls.map(([call]) => call as Toast).findLast((call) => call.description === description);
	await waitFor(() => expect(find()).toBeDefined());
	return find() as Toast;
};
const today = () => new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
afterEach(() => {
	vi.useRealTimers();
	cleanup();
	clients.splice(0).forEach((client) => client.clear());
});

it("links the company to Directory and opens the job workspace separately", async () => {
	mount({ ...saved, companyId: "company-1" });
	const company = await screen.findByRole("link", { name: "Harbor" });
	const url = new URL(company.getAttribute("href") ?? "", "https://example.test");
	expect(url.pathname).toBe("/dashboard/directory");
	expect(Object.fromEntries(url.searchParams)).toEqual({ tab: "companies", company: "company-1" });
	fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
	expect(api.navigate).toHaveBeenCalledWith({
		to: "/dashboard/applications/$applicationId/{-$tab}",
		params: { applicationId: saved.id },
	});
});

it("offers Followed up on a saved job only while its follow-up is due", async () => {
	const day = 86_400_000;
	for (const [followUpAt, shown] of [
		[new Date(Date.now() - day), true],
		[new Date(Date.now() + 5 * day), false],
		[null, false],
	] as const) {
		const { unmount } = mount({ ...saved, followUpAt });
		await screen.findByRole("button", { name: "Mark as applied" });
		expect(screen.queryAllByRole("button", { name: "Followed up" })).toHaveLength(shown ? 1 : 0);
		unmount();
	}
});

it("logs one follow-up for a double click on Followed up", async () => {
	api.logFollowUp.mockResolvedValue({ ...saved, status: "applied" });
	mount({ ...saved, status: "applied" });
	const button = await screen.findByRole("button", { name: "Followed up" });
	fireEvent.click(button, { detail: 1 });
	await waitFor(() => expect(api.logFollowUp).toHaveBeenCalledTimes(1));
	await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
	fireEvent.click(button, { detail: 2 });
	// The keyboard's click has no count, and still works.
	fireEvent.click(button, { detail: 0 });
	await waitFor(() => expect(api.logFollowUp).toHaveBeenCalledTimes(2));
});

it.each([
	["America/Halifax", "Nov 29"],
	["UTC", "Nov 30"],
])("dates one-click Mark as applied in %s while Undo is available", async (timeZone, date) => {
	api.timeZone = timeZone;
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-11-30T01:30:00Z"));
	mount(saved);
	fireEvent.click(await screen.findByRole("button", { name: "Mark as applied" }));
	const toast = await moveToast("Moved to Applied");
	const stages = await screen.findByRole("list", { name: "Stage history" });
	await waitFor(() => expect(stages.textContent).toContain(`since ${date}`));
	toast.actionProps?.onClick();
	toast.onClose?.();
	await screen.findByRole("button", { name: "Mark as applied" });
	expect(api.bulkUpdate).not.toHaveBeenCalled();
});

it("marks a Saved job applied in one click, without a dialog, and saves it when the toast closes", async () => {
	mount(saved);
	fireEvent.click(await screen.findByRole("button", { name: "Mark as applied" }));
	const toast = await moveToast("Moved to Applied");
	expect(toast.actionProps?.children).toBe("Undo");
	expect(screen.queryByRole("dialog", { name: "Mark as applied" })).toBeNull();
	// While it waits, the stage bar dates Applied today.
	const stages = await screen.findByRole("list", { name: "Stage history" });
	await waitFor(() => expect(stages.textContent).toContain(`since ${today()}`));
	expect(api.bulkUpdate).not.toHaveBeenCalled();

	toast.onClose?.();
	await waitFor(() => expect(api.bulkUpdate).toHaveBeenCalledTimes(1));
	expect(api.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: [saved.id], status: "applied" });
	expect(api.update).not.toHaveBeenCalled();
	await waitFor(() => expect(vi.mocked(clients[0]?.invalidateQueries)).toHaveBeenCalledWith({ queryKey: ["career"] }));
	expect(screen.queryByText("Confirm applied")).toBeNull();
});

it("takes Mark as applied back on Undo: Saved, no stage change, no date under Applied, nothing sent", async () => {
	mount(saved);
	fireEvent.click(await screen.findByRole("button", { name: "Mark as applied" }));
	const toast = await moveToast("Moved to Applied");
	const stages = await screen.findByRole("list", { name: "Stage history" });
	await waitFor(() => expect(stages.textContent).toContain(today()));

	toast.actionProps?.onClick();
	toast.onClose?.();
	await screen.findByRole("button", { name: "Mark as applied" });
	expect(screen.getByRole("list", { name: "Stage history" }).textContent).not.toContain(today());
	const cached = clients[0]?.getQueryData<Application>(["getById", { input: { id: saved.id } }]);
	expect(cached?.status).toBe("saved");
	expect(cached?.activity).toEqual([]);
	expect(cached?.appliedAt).toEqual(saved.appliedAt);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(api.bulkUpdate).not.toHaveBeenCalled();
	expect(api.update).not.toHaveBeenCalled();
});

it("moves a Saved job to Applied from the stage stepper, without a dialog", async () => {
	mount(saved);
	const stages = await screen.findByRole("list", { name: "Stage history" });
	fireEvent.click(stages.querySelectorAll("button")[1] as HTMLButtonElement);
	(await moveToast("Moved to Applied")).onClose?.();
	await waitFor(() => expect(api.bulkUpdate).toHaveBeenCalledTimes(1));
	expect(api.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: [saved.id], status: "applied" });
	expect(screen.queryByText("Confirm applied")).toBeNull();
});

it("moves later stages the same way", async () => {
	mount({ ...saved, status: "applied" });
	fireEvent.click(await screen.findByRole("button", { name: /Move to/ }));
	(await moveToast("Moved to Screening")).onClose?.();
	await waitFor(() => expect(api.bulkUpdate).toHaveBeenCalledTimes(1));
	expect(api.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: [saved.id], status: "screening" });
});

it("still offers to schedule after a move to Interview, and choosing it saves the move first", async () => {
	mount({ ...saved, status: "screening" });
	fireEvent.click(await screen.findByRole("button", { name: /Move to Interview/ }));
	const toast = await moveToast("Moved to Interview.");
	expect(toast.actionProps?.children).toBe("Schedule it");
	expect(api.bulkUpdate).not.toHaveBeenCalled();

	toast.actionProps?.onClick();
	expect(api.bulkUpdate).toHaveBeenCalledTimes(1);
	expect(api.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: [saved.id], status: "interview" });
});

it("shows the posting's deadline under About the job, Closed once it has passed, and no row without one", async () => {
	const closesRow = () => screen.queryByText("Closes", { selector: "dt" })?.nextElementSibling?.textContent;
	const view = mount({ ...saved, closesAt: new Date("2099-03-05T23:59:59Z") });
	await screen.findByText("About the job");
	expect(closesRow()).toBe("Mar 5, 2099");
	view.unmount();
	const past = mount({ ...saved, closesAt: new Date("2020-01-15T23:59:59Z") });
	await screen.findByText("About the job");
	expect(closesRow()).toBe("Closed Jan 15, 2020");
	past.unmount();
	mount(saved);
	await screen.findByText("About the job");
	expect(closesRow()).toBeUndefined();
});

it("heads the details with the primary lane's mark and names a different secondary lane under Also in", async () => {
	const headMark = () => document.querySelector("header [data-lane-mark]");
	const view = mount({
		...saved,
		targetingPrimaryLane: "AI agents",
		targetingSecondaryLane: "Solutions architecture",
	});
	await screen.findByText("Also in");
	expect(headMark()?.getAttribute("data-lane-mark")).toBe("nodes purple");
	expect(headMark()?.getAttribute("aria-label")).toBe("AI agents");
	expect(headMark()?.className).toContain("size-11");
	expect(document.querySelector("header")?.textContent).toContain("Also in Solutions architecture");
	view.unmount();

	// The same mark after a stage change.
	const moved = mount({ ...saved, status: "interview", targetingPrimaryLane: "AI agents" });
	await screen.findAllByText("AI agents");
	expect(headMark()?.getAttribute("data-lane-mark")).toBe("nodes purple");
	expect(screen.queryByText("Also in")).toBeNull();
	moved.unmount();

	// A secondary lane alone leaves the neutral tag and No lane.
	mount({ ...saved, targetingSecondaryLane: "AI agents" });
	await screen.findByText("Also in");
	expect(headMark()?.getAttribute("data-lane-mark")).toBe("none");
	expect(headMark()?.getAttribute("aria-label")).toBe("No lane");
	expect(document.querySelector("header")?.textContent).toContain("No laneAlso in AI agents");
});

it("wraps a long role and company beside the lane mark instead of cutting them", async () => {
	mount({
		...saved,
		role: "Distributed infrastructure reliability engineering lead",
		targetingPrimaryLane: "Platform + reliability",
	});
	// The loading header has no mark and keeps one line; the loaded one wraps.
	await waitFor(() => expect(document.querySelector("header [data-lane-mark]")).toBeTruthy());
	const header = document.querySelector("header:has([data-lane-mark])");
	const title = header?.querySelector("[data-slot=sheet-title]");
	expect(title?.textContent).toBe("Distributed infrastructure reliability engineering lead");
	expect(title?.className).not.toContain("truncate");
	expect(title?.className).toContain("[overflow-wrap:anywhere]");
	expect(header?.querySelector("[data-slot=sheet-description]")?.className).not.toContain("truncate");
});

describe("the Split pane", () => {
	const shownTab = () =>
		screen
			.getAllByRole("tabpanel", { hidden: true })
			.filter((panel) => !panel.hidden)
			.map((panel) => panel.textContent)
			.join();
	const mountPanel = (application: Application, props: Partial<Parameters<typeof ApplicationDetailPanel>[0]> = {}) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		clients.push(client);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<I18nProvider i18n={i18n}>{children}</I18nProvider>
			</QueryClientProvider>
		);
		return render(<ApplicationDetailPanel application={application} onEditDetails={vi.fn()} {...props} />, {
			wrapper,
		});
	};
	const harbor = { ...saved, status: "applied" as const };
	const lumen: Application = { ...saved, id: "lumen-application", company: "Lumen", role: "Staff Engineer" };

	it("shows the details without a sheet, with Activity, Documents and Notes as tabs and Activity first", async () => {
		api.current = harbor;
		mountPanel(harbor);
		await screen.findByRole("tab", { name: "Activity" });
		expect(screen.getByRole("heading", { level: 2, name: "Harbor" })).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
		expect(screen.getByText("Engineer")).toBeTruthy();
		expect(screen.getByRole("button", { name: /Move to/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Application options" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Open workspace" })).toBeTruthy();
		const tabs = screen.getAllByRole("tab").map((tab) => [tab.textContent, tab.getAttribute("aria-selected")]);
		expect(tabs).toEqual([
			["Activity", "true"],
			["Documents", "false"],
			["Notes", "false"],
		]);
		expect(shownTab()).toContain("Timeline of Harbor");
		expect(screen.getByRole("button", { name: "Log an update" })).toBeTruthy();
		fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
		await waitFor(() => expect(shownTab()).toBe("Sent to Harbor"));
		fireEvent.click(screen.getByRole("tab", { name: "Notes" }));
		await waitFor(() => expect(shownTab()).toBe("Notes on saved-application"));
		// The rest stays below the tabs.
		expect(screen.getByText("About the job")).toBeTruthy();
	});

	it("follows the selected id, starting again at Activity, and never shows the last role's details while loading", async () => {
		api.byId = { [harbor.id]: harbor, [lumen.id]: lumen };
		const view = mountPanel(harbor);
		await screen.findByRole("tab", { name: "Notes" });
		fireEvent.click(screen.getByRole("tab", { name: "Notes" }));
		view.rerender(<ApplicationDetailPanel application={lumen} onEditDetails={vi.fn()} />);
		expect(screen.queryByText(/Harbor/)).toBeNull();
		expect(screen.getByRole("heading", { level: 2, name: "Lumen" })).toBeTruthy();
		expect((await screen.findByRole("tab", { name: "Activity" })).getAttribute("aria-selected")).toBe("true");
		expect(shownTab()).toContain("Timeline of Lumen");
	});

	it("opens on Activity again when a pane kept for its drafts comes back, keeping the drafts mounted", async () => {
		api.current = harbor;
		const view = mountPanel(harbor);
		fireEvent.click(await screen.findByRole("tab", { name: "Notes" }));
		await waitFor(() => expect(shownTab()).toBe("Notes on saved-application"));
		view.rerender(<ApplicationDetailPanel application={harbor} onEditDetails={vi.fn()} shown={false} />);
		view.rerender(<ApplicationDetailPanel application={harbor} onEditDetails={vi.fn()} shown />);
		expect(screen.getByRole("tab", { name: "Activity" }).getAttribute("aria-selected")).toBe("true");
		await waitFor(() => expect(shownTab()).toContain("Timeline of Harbor"));
		expect(screen.getByText("Notes on saved-application", { selector: "p" })).toBeTruthy();
	});

	it("opens the section the page keeps, and tells it when another is chosen", async () => {
		api.current = harbor;
		const onSectionChange = vi.fn();
		const view = mountPanel(harbor, { section: "notes", onSectionChange });
		expect((await screen.findByRole("tab", { name: "Notes" })).getAttribute("aria-selected")).toBe("true");
		fireEvent.click(screen.getByRole("tab", { name: "Documents" }));
		expect(onSectionChange).toHaveBeenCalledWith("documents");
		view.rerender(
			<ApplicationDetailPanel
				application={harbor}
				onEditDetails={vi.fn()}
				section="documents"
				onSectionChange={onSectionChange}
			/>,
		);
		expect(screen.getByRole("tab", { name: "Documents" }).getAttribute("aria-selected")).toBe("true");
	});

	it("leads an interview to the same preparation page Today does", async () => {
		const at = new Date(Date.now() + 86_400_000);
		const interviewing: Application = {
			...harbor,
			status: "interview",
			activity: [
				{
					id: "round-1",
					type: "interview",
					at,
					kind: "technical",
					durationMinutes: 45,
					location: "",
					notes: "",
					participants: [],
					audience: "other",
					timezone: "UTC",
				},
			],
		};
		api.current = interviewing;
		mountPanel(interviewing);
		const prepare = await screen.findByRole("link", { name: "Prepare" });
		expect(prepare.getAttribute("href")).toBe("#prepare?round=round-1");
		expect(screen.getByRole("button", { name: "Edit interview" })).toBeTruthy();
	});
});

it("shows a day picked by hand on that day in the stage history, east of the date line too", async () => {
	// Applied on 6 December, picked by hand and stored at noon UTC: already 02:00 on 7 December in Kiritimati (UTC+14).
	api.timeZone = "Pacific/Kiritimati";
	const at = new Date("2026-12-06T12:00:00Z");
	mount({
		...saved,
		status: "applied",
		appliedAt: at,
		activity: [{ id: "applied", type: "stage", stage: "applied", at }],
	});
	const stages = await screen.findByRole("list", { name: "Stage history" });
	expect(stages.textContent).toContain("since Dec 6");
	expect(stages.textContent).not.toContain("Dec 7");
});

it("dates a pending return to Saved from the move waiting on Undo", async () => {
	const yesterday = new Date();
	yesterday.setUTCDate(yesterday.getUTCDate() - 1);
	const first = new Date(yesterday);
	first.setUTCDate(first.getUTCDate() - 1);
	mount({
		...saved,
		status: "applied",
		activity: [
			{ id: "moved", type: "stage", stage: "applied", at: yesterday },
			{ id: "first", type: "stage", stage: "saved", at: first },
		],
	});
	fireEvent.click(await screen.findByRole("button", { name: /^Saved done/ }));
	const toast = await moveToast("Moved to Saved");
	await waitFor(() => expect(screen.getByRole("button", { name: /^Saved since/ }).textContent).toContain(today()));
	expect(api.bulkUpdate).not.toHaveBeenCalled();
	toast.actionProps?.onClick();
});

it("uses the newest known lane date before falling back to the newest category date", async () => {
	mount({
		...saved,
		laneId: "saved",
		activity: [
			{
				id: "unknown",
				type: "stage",
				stage: "saved",
				laneId: "saved",
				dateUnknown: true,
				at: new Date("2026-12-23T12:00:00Z"),
			},
			{ id: "other", type: "stage", stage: "saved", laneId: "other", at: new Date("2026-12-22T12:00:00Z") },
			{ id: "return", type: "stage", stage: "saved", laneId: "saved", at: new Date("2026-12-20T12:00:00Z") },
			{ id: "applied", type: "stage", stage: "applied", at: new Date("2026-12-19T12:00:00Z") },
			{ id: "old", type: "stage", stage: "applied", at: new Date("2026-12-18T12:00:00Z") },
			{ id: "first", type: "stage", stage: "saved", laneId: "saved", at: new Date("2026-12-16T12:00:00Z") },
		],
	});
	expect(await screen.findByRole("button", { name: "Saved since Dec 20" })).toBeDefined();
	expect(screen.getByRole("button", { name: "Applied Dec 19" })).toBeDefined();
});

it("keeps the latest saved visit when a previous visit has a later display date", async () => {
	mount({
		...saved,
		status: "interview",
		activity: [
			{ id: "interview", type: "stage", stage: "interview", writeSequence: 4, at: new Date("2026-12-20T03:00:00Z") },
			{ id: "first", type: "stage", stage: "applied", writeSequence: 1, at: new Date("2026-12-18T12:00:00Z") },
			{ id: "return", type: "stage", stage: "applied", writeSequence: 3, at: new Date("2026-12-17T12:00:00Z") },
		],
	});
	expect((await screen.findByRole("button", { name: /Applied done/ })).textContent).toContain("Dec 17");
});
