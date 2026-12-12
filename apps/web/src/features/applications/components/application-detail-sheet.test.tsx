// @vitest-environment happy-dom
import type { Application } from "../types";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({ update: vi.fn(), current: null as unknown }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, mutation = vi.fn()) => ({
		key: () => [name],
		queryKey: (options?: unknown) => [name, options],
		queryOptions: (options?: unknown) => ({
			queryKey: [name, options],
			queryFn: async () => (name === "getById" ? api.current : name === "list" || name === "listSummary" ? [] : null),
		}),
		mutationOptions: () => ({ mutationFn: mutation }),
	});
	return {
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
				logFollowUp: endpoint("logFollowUp"),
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
vi.mock("./detail/activity", () => ({ Activity: () => null }));
vi.mock("./detail/assessments", () => ({ SearchSection: () => null, TargetingSection: () => null }));
vi.mock("./detail/next-step-card", () => ({ NextStepCard: () => null }));
vi.mock("./detail/sent-documents", () => ({ SentDocuments: () => null }));
vi.mock("./detail/contacts", () => ({ Contacts: () => null }));
vi.mock("./application-notes", () => ({ ApplicationNotes: () => null }));
vi.mock("./interview-dialog", () => ({ InterviewDialog: () => null }));
vi.mock("./posting-dialog", () => ({ ViewPostingButton: () => null }));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => "desktop" }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children: ReactNode }) => <a href="#test-link">{children}</a>,
	useNavigate: () => vi.fn(),
	useRouter: () => ({ navigate: vi.fn() }),
	useRouteContext: () => ({}),
}));

import { ApplicationDetailSheet } from "./application-detail-sheet";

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
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	api.update.mockResolvedValue(undefined);
});
afterEach(() => {
	cleanup();
	clients.splice(0).forEach((client) => client.clear());
});

it("marks a Saved job applied in one click, without a dialog", async () => {
	mount(saved);
	fireEvent.click(await screen.findByRole("button", { name: "Mark as applied" }));
	await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
	expect(api.update.mock.calls[0]?.[0]).toEqual({ id: saved.id, status: "applied" });
	expect(screen.queryByRole("dialog", { name: "Mark as applied" })).toBeNull();
	await waitFor(() => expect(vi.mocked(clients[0]?.invalidateQueries)).toHaveBeenCalledWith({ queryKey: ["career"] }));
	expect(screen.queryByText("Confirm applied")).toBeNull();
});

it("moves a Saved job to Applied from the stage stepper, without a dialog", async () => {
	mount(saved);
	const stages = await screen.findByRole("list", { name: "Stage history" });
	fireEvent.click(stages.querySelectorAll("button")[1] as HTMLButtonElement);
	await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
	expect(api.update.mock.calls[0]?.[0]).toEqual({ id: saved.id, status: "applied" });
	expect(screen.queryByText("Confirm applied")).toBeNull();
});

it("moves later stages the same way", async () => {
	mount({ ...saved, status: "applied" });
	fireEvent.click(await screen.findByRole("button", { name: /Move to/ }));
	await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
	expect(api.update.mock.calls[0]?.[0]).toEqual({ id: saved.id, status: "screening" });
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
