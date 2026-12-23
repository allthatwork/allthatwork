// @vitest-environment happy-dom
import type { Application } from "../../types";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({ update: vi.fn(), confirm: vi.fn(), builtIn: true as boolean | undefined }));
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useRouteContext: () => ({ session: { user: { timezone: "Pacific/Kiritimati" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: { applications: { update: { mutationOptions: () => ({ mutationFn: api.update }) } } },
}));
vi.mock("../../use-application-actions", () => ({ useInvalidateApplications: () => vi.fn() }));
vi.mock("../application-notes", () => ({ ApplicationNotes: () => null }));
vi.mock("@/features/runs/rebuild", () => ({
	useCanBuild: () => api.builtIn,
	useConfirmRebuild: () => api.confirm,
}));
vi.mock("../build-status", () => ({ BuildStatusControl: () => null }));

const { SearchSection, TargetingSection } = await import("./assessments");

i18n.loadAndActivate({ locale: "en", messages: {} });

beforeEach(() => {
	vi.clearAllMocks();
	api.builtIn = true;
});
afterEach(cleanup);

const review = { round: 1, reviewer: "A", model: "model", status: "ran", fit: 80, verdict: "yes", reason: null };

it("dates the search and targeting assessments on the account's day, not the device's", () => {
	// 01:00 on 7 December in Kiritimati (UTC+14): still the 6th in UTC and on a Pacific device.
	const evening = new Date("2026-12-06T11:00:00Z");
	const application = {
		id: "application",
		searchAt: evening,
		searchFit: 80,
		searchNotes: null,
		targetingAt: evening,
		targetingFit: 70,
		targetingReviews: [],
		targetingQuestions: [],
	} as unknown as Application;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<SearchSection application={application} />
				<TargetingSection application={application} targetingNotes={null} lanes={[]} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	expect(screen.getAllByText("Dec 7, 2026")).toHaveLength(2);
	expect(screen.queryByText("Dec 6, 2026")).toBeNull();
});

it("labels only a review that ran and says it isn't independent", () => {
	const application = {
		id: "application",
		targetingReviews: [
			{ ...review, reviewer: "A", independent: false },
			{ ...review, reviewer: "B", independent: true },
			{ ...review, reviewer: "C" },
			{ ...review, reviewer: "D", independent: false, status: "skipped", fit: null, reason: "At its limit" },
		],
	} as unknown as Application;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<TargetingSection application={application} targetingNotes={null} lanes={[]} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	const rows = screen.getAllByRole("listitem");
	expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual(["A", "B", "C", "D"]);
	expect(rows.map((row) => within(row).queryByText("Not independent") !== null)).toEqual([true, false, false, false]);
	const badge = within(rows[0] as HTMLElement).getByText("Not independent");
	expect(rows[0]?.lastElementChild).toBe(badge);
	expect(badge.querySelector("[data-slot=icon]")).not.toBeNull();
	// The text gives way, never the badge.
	expect(badge.classList.contains("shrink-0")).toBe(true);
	expect(badge.previousElementSibling?.classList.contains("truncate")).toBe(true);
	expect(badge.previousElementSibling?.textContent).toBe("model · yes");
});

it.each<[string, boolean | undefined]>([
	["a built-in build", true],
	["a build while the account's settings load", undefined],
])("asks before Rebuild queues %s", async (_name, builtIn) => {
	api.builtIn = builtIn;
	const application = {
		id: "application",
		targetingBuildStatus: "built",
		targetingReviews: [],
	} as unknown as Application;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<TargetingSection application={application} targetingNotes={null} lanes={[]} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	const rebuild = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Rebuild" })));
	api.confirm.mockResolvedValue(false);
	await rebuild();
	expect(api.confirm).toHaveBeenCalledTimes(1);
	expect(api.update).not.toHaveBeenCalled();
	api.confirm.mockResolvedValue(true);
	await rebuild();
	expect(api.update.mock.calls.map(([input]) => input)).toEqual([{ id: "application", targetingBuildStatus: "build" }]);
});

it("queues an outside agent's rebuild without the built-in build's question", async () => {
	api.builtIn = false;
	const application = {
		id: "application",
		targetingBuildStatus: "built",
		targetingReviews: [],
	} as unknown as Application;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<TargetingSection application={application} targetingNotes={null} lanes={[]} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Rebuild" })));
	expect(api.confirm).not.toHaveBeenCalled();
	expect(api.update).toHaveBeenCalledTimes(1);
});
