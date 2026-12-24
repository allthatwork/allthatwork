// @vitest-environment happy-dom
import type { Application } from "@/features/applications/types";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setAccountScope } from "@/libs/auth/account-scope";

const api = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useRouteContext: () => ({ session: { user: { timezone: "UTC" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	client: { runs: { forApplication: api.list, get: api.get } },
	orpc: {},
}));
vi.mock("@/features/applications/components/build-status", () => ({ BuildStatusControl: () => null }));
vi.mock("@/features/applications/components/detail/assessments", () => ({ TargetingNoteButton: () => null }));

const { AssessmentContext } = await import("./assessments");

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	setAccountScope("alice");
});
afterEach(cleanup);

const review = { round: 4, reviewer: "A", model: "model", status: "ran", fit: 80, verdict: "yes", reason: null };
const application = {
	id: "application",
	targetingFit: 80,
	targetingReviews: [
		{ ...review, round: 2, fit: 60 },
		{ ...review, round: 3, fit: 70 },
		review,
		{ ...review, reviewer: "B", status: "skipped", fit: null, reason: "At its limit" },
	],
} as unknown as Application;
const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<AssessmentContext application={application} />
			</I18nProvider>
		</QueryClientProvider>,
	);

it("numbers the job's last review round as the build's own steps do", async () => {
	api.list.mockResolvedValue([{ id: "second", procedure: "resume-package", status: "completed" }]);
	const targetingReviews = application.targetingReviews.filter((row) => row.round > 2);
	api.get.mockResolvedValue({ steps: [{ key: "finish", status: "done", output: { targetingReviews } }] });
	show();
	expect(screen.getByText("A 80% · B skipped")).toBeVisible();
	expect(await screen.findByText("Round 2: A 80% · B skipped")).toBeVisible();
});

it("keeps the saved number for reviews no build here saved", async () => {
	api.list.mockResolvedValue([]);
	show();
	expect(await screen.findByText("Round 4: A 80% · B skipped")).toBeVisible();
});
