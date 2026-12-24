// @vitest-environment happy-dom
import type { Application } from "../../types";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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

it("shows when a reviewer's provider limit ends on the account's clock, never the saved value", () => {
	const reviewer = (letter: string, reason: string | null) => ({
		...review,
		reviewer: letter,
		status: "skipped",
		fit: null,
		verdict: "",
		reason,
	});
	const application = {
		id: "application",
		targetingReviews: [
			// 23:10 on 6 December in Kiritimati (UTC+14).
			reviewer("A", "At its provider limit until 2026-12-06T09:10:47.603Z."),
			reviewer("B", "The provider refused the key."),
			reviewer("C", "Until 2026-99-99T09:10:47Z."),
			reviewer("D", null),
		],
	} as unknown as Application;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<TargetingSection application={application} targetingNotes={null} lanes={[]} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	const texts = screen.getAllByRole("listitem").map((row) => row.lastElementChild);
	const [limited, ...others] = texts.map((text) => text?.textContent);
	expect(limited).toMatch(/^model · At its provider limit until Sun,? (?:6 Dec|Dec 6), 11:10\sPM(?: GMT\+14)?\.$/);
	// The whole reason wraps: a phone has no tooltip to read a cut one in.
	expect(texts[0]?.className).not.toContain("truncate");
	expect(others).toEqual(["model · The provider refused the key.", "model · Until 2026-99-99T09:10:47Z.", "model"]);
});

it("lists each reviewer the same way, with no label on one saved as not independent", () => {
	const application = {
		id: "application",
		targetingReviews: [
			{ ...review, reviewer: "A", independent: false },
			{ ...review, reviewer: "B", independent: true },
			{ ...review, reviewer: "C", independent: false, status: "skipped", fit: null, reason: "At its limit" },
		],
	} as unknown as Application;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<TargetingSection application={application} targetingNotes={null} lanes={[]} />
			</I18nProvider>
		</QueryClientProvider>,
	);
	const rows = screen.getAllByRole("listitem").map((row) => [...row.children].map((cell) => cell.textContent));
	expect(rows).toEqual([
		["A", "80%", "model · yes"],
		["B", "80%", "model · yes"],
		["C", "skipped", "model · At its limit"],
	]);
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
