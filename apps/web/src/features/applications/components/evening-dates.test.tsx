// @vitest-environment happy-dom
import type { Application } from "../types";
import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";

const account = vi.hoisted(() => ({ timeZone: "America/Los_Angeles" }));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { timezone: account.timeZone } } }),
}));
vi.mock("../use-application-actions", () => ({
	useInvalidateApplications: () => vi.fn(),
	useApplicationActions: () => ({ setBuildStatus: vi.fn() }),
}));
vi.mock("../use-application-lanes", () => ({
	useApplicationLanes: () => ({ lanes: createDefaultApplicationLanes() }),
}));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		applications: Object.fromEntries(
			["addNote", "updateTimelineEntry", "deleteTimelineEntry"].map((name) => [
				name,
				{ mutationOptions: () => ({ mutationFn: vi.fn() }) },
			]),
		),
		career: { savedItems: { queryOptions: () => ({ queryKey: ["offers"], queryFn: async () => [] }) } },
	},
}));

import { ApplicationCard } from "./application-card";
import { Activity } from "./detail/activity";

// Saturday 5 December 2026, 23:30 in Los Angeles: already Sunday 6 December in UTC.
const EVENING = new Date("2026-12-06T07:30:00Z");

function savedInTheEvening(): Application {
	return {
		id: "application",
		company: "Harbor Labs",
		role: "Platform engineer",
		location: null,
		status: "saved",
		laneId: null,
		closedReason: null,
		tags: [],
		searchFit: null,
		targetingBuildStatus: null,
		followUpAt: null,
		followUpNote: null,
		resumeId: null,
		coverLetterId: null,
		resumeFileUrl: null,
		coverLetterUrl: null,
		appliedAt: EVENING,
		createdAt: EVENING,
		updatedAt: EVENING,
		activity: [
			{ id: "saved", type: "stage", stage: "saved", at: EVENING },
			{ id: "note", type: "note", text: "Read the posting", at: new Date("2026-12-06T07:40:00Z") },
		],
	} as unknown as Application;
}

function show(children: ReactNode) {
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
		</I18nProvider>,
	);
}

beforeEach(() => {
	i18n.load("en-GB", {});
	i18n.activate("en-GB");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-06T07:45:00Z"));
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	account.timeZone = "America/Los_Angeles";
});

it.each([false, true])(
	"shows an event at 23:30 Pacific on the same local date on the board and in the timeline (date column: %s)",
	(dateColumnWhenLogging) => {
		const application = savedInTheEvening();
		const { container } = show(
			<>
				<ApplicationCard application={application} />
				<Activity application={application} onOpenInterview={vi.fn()} dateColumnWhenLogging={dateColumnWhenLogging} />
			</>,
		);
		const card = container.querySelector<HTMLElement>("[data-application-id]");
		if (!card) throw new Error("Missing the board card");
		expect(within(card).getByText("Saved 5 Dec")).toBeVisible();
		const timeline = within(screen.getByRole("list"));
		if (dateColumnWhenLogging) expect(timeline.getAllByLabelText("Sat 5 Dec")).toHaveLength(2);
		else expect(timeline.getAllByText("Sat 5 Dec", { exact: true })).toHaveLength(2);
		expect(container.textContent).not.toContain("6 Dec");
	},
);

it("keeps a day picked by hand on that day, stored at noon UTC, in the Pacific too", () => {
	const application = {
		...savedInTheEvening(),
		activity: [{ id: "saved", type: "stage", stage: "saved", at: new Date("2026-12-05T12:00:00Z") }],
	} as Application;
	show(<Activity application={application} onOpenInterview={vi.fn()} />);
	expect(screen.getByText("Sat 5 Dec", { exact: true })).toBeVisible();
});

it("shows a day picked by hand on that day on the board and in the timeline, east of the date line too", () => {
	// Applied and closed on 6 December, picked by hand and stored at noon UTC: 02:00 on 7 December in Kiritimati.
	account.timeZone = "Pacific/Kiritimati";
	const day = new Date("2026-12-06T12:00:00Z");
	const application = {
		...savedInTheEvening(),
		status: "closed",
		appliedAt: day,
		activity: [
			{ id: "applied", type: "stage", stage: "applied", at: day },
			{ id: "closed", type: "stage", stage: "closed", at: day },
		],
	} as Application;
	const { container } = show(
		<>
			<ApplicationCard application={application} />
			<Activity application={application} onOpenInterview={vi.fn()} />
		</>,
	);
	const card = container.querySelector<HTMLElement>("[data-application-id]");
	if (!card) throw new Error("Missing the board card");
	expect(within(card).getByText("Applied 6 Dec · closed 6 Dec")).toBeVisible();
	expect(within(screen.getByRole("list")).getAllByText("Sun 6 Dec", { exact: true })).toHaveLength(2);
	expect(container.textContent).not.toContain("7 Dec");
});
