// @vitest-environment happy-dom
import type { Application } from "../../types";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useRouteContext: () => ({ session: { user: { timezone: "Pacific/Kiritimati" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: { applications: { update: { mutationOptions: () => ({ mutationFn: vi.fn() }) } } },
}));
vi.mock("../../use-application-actions", () => ({ useInvalidateApplications: () => vi.fn() }));
vi.mock("../application-notes", () => ({ ApplicationNotes: () => null }));
vi.mock("../build-status", () => ({ BuildStatusControl: () => null }));

const { SearchSection, TargetingSection } = await import("./assessments");

afterEach(cleanup);

it("dates the search and targeting assessments on the account's day, not the device's", () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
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
