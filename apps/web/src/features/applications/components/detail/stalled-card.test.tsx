// @vitest-environment happy-dom

import type { ApplicationSummary } from "../../types";
import type { ApplicationLane } from "@reactive-resume/schema/applications/lanes";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";

type Toast = { description: string; actionProps?: { children: string; onClick: () => void }; onClose?: () => void };
const mocks = vi.hoisted(() => ({
	user: { timezone: "UTC", noReplyDays: 10, stalledDays: 21 },
	toast: vi.fn<(toast: Toast) => string>(),
	bulkUpdate: vi.fn(),
	send: vi.fn(),
	cancel: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: mocks.user } }),
	useRouter: () => ({ navigate: vi.fn() }),
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: mocks.toast, close: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => {
	const mutation = { mutationOptions: () => ({ mutationFn: vi.fn() }) };
	const area = (name: string) => ({ key: () => [name] });
	return {
		client: { applications: { bulkUpdate: mocks.bulkUpdate } },
		prepareRpc: async (_procedure: unknown, input: unknown) => ({
			send: () => mocks.send(input),
			cancel: mocks.cancel,
		}),
		orpc: {
			applications: {
				...area("applications-area"),
				update: mutation,
				trash: mutation,
				logFollowUp: mutation,
				getById: { queryKey: () => ["detail-area"] },
				lanes: { get: { queryOptions: () => ({ queryKey: ["lanes"] }), queryKey: () => ["lanes"] } },
			},
			career: {
				...area("career"),
				workspace: { queryKey: () => ["workspace"] },
				savedItems: { queryOptions: () => ({ queryKey: ["offers"], queryFn: async () => [] }) },
			},
			documents: area("documents"),
			agent: area("agent"),
		},
	};
});
vi.mock("../../queries", () => ({
	applicationsListQueryKey: () => ["applications"],
	applicationDetailQueryKey: (id: string) => ["application", id],
	useOfferHints: () => undefined,
	offerHintFor: () => null,
}));

import { ApplicationCard } from "../application-card";
import { NextStepCard } from "./next-step-card";

vi.mock("../application-actions-menu", () => ({ ApplicationActionsMenu: () => null }));
vi.mock("../build-status", () => ({ BuildStatusControl: () => null }));

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
const applied = (days: number) =>
	({
		id: "application-1",
		role: "Engineer",
		company: "Harbor Labs",
		status: "applied",
		laneId: "applied",
		closedReason: null,
		followUpAt: null,
		followUpNote: null,
		tags: [],
		searchFit: null,
		resumeId: null,
		appliedAt: daysAgo(days),
		createdAt: daysAgo(days),
		updatedAt: daysAgo(days),
		activity: [{ id: "s1", type: "stage", stage: "applied", laneId: "applied", at: daysAgo(days) }],
	}) as unknown as ApplicationSummary;

/** The sheet's card and the board's, both reading the row from the list as the page does. */
function Screen() {
	const { data } = useQuery<ApplicationSummary[]>({ queryKey: ["applications"], enabled: false });
	const row = data?.[0];
	if (!row) return null;
	return (
		<>
			<section aria-label="Board">
				<ApplicationCard application={row} />
			</section>
			<section aria-label="Details">
				<NextStepCard application={row as never} onScheduleInterview={vi.fn()} />
			</section>
		</>
	);
}

function show(row: ApplicationSummary, lanes: ApplicationLane[] = createDefaultApplicationLanes()) {
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	client.setQueryData(["applications"], [row]);
	client.setQueryData(["lanes"], { lanes, revision: 1 });
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<Screen />
			</QueryClientProvider>
		</I18nProvider>,
	);
	return () => client.getQueryData<ApplicationSummary[]>(["applications"])?.[0];
}

const closeButton = () => screen.queryByRole("button", { name: "Close as No response" });
const lastToast = () => mocks.toast.mock.lastCall?.[0];

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	vi.clearAllMocks();
	mocks.user = { timezone: "UTC", noReplyDays: 10, stalledDays: 21 };
	mocks.send.mockResolvedValue({ updated: 1, stages: [] });
});
afterEach(cleanup);

it("closes a stalled application as No response in one click, and Undo puts it back unchanged without a write", async () => {
	const row = applied(30);
	const stored = show(row);
	fireEvent.click(closeButton() as HTMLElement);
	expect(stored()).toMatchObject({ status: "closed", closedReason: "no-response", laneId: "closed" });
	await waitFor(() => expect(closeButton()).toBeNull());

	await waitFor(() => expect(lastToast()?.actionProps?.children).toBe("Undo"));
	expect(lastToast()?.description).toBe("Application closed");
	act(() => lastToast()?.actionProps?.onClick());
	expect(stored()).toEqual(row);
	await waitFor(() => expect(closeButton()).toBeTruthy());
	expect(mocks.send).not.toHaveBeenCalled();
});

it("saves the close with its reason once the toast goes", async () => {
	show(applied(30));
	fireEvent.click(closeButton() as HTMLElement);
	await waitFor(() => expect(mocks.toast).toHaveBeenCalled());
	await act(async () => lastToast()?.onClose?.());
	expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ ids: ["application-1"], laneId: "closed", closedReason: "no-response" }),
	);
});

it("uses the owner's own no-response stage, but not a retired one", async () => {
	const ghosted = (id: string, retiredAt: string | null) =>
		({
			id,
			label: "Ghosted",
			category: "closed",
			color: "#8D8C80",
			position: 9,
			systemKey: null,
			closedReason: "no-response",
			retiredAt,
		}) as unknown as ApplicationLane;
	const stored = show(applied(30), [
		...createDefaultApplicationLanes(),
		ghosted("old", "2026-01-01"),
		ghosted("own", null),
	]);
	fireEvent.click(closeButton() as HTMLElement);
	expect(stored()).toMatchObject({ status: "closed", closedReason: "no-response", laneId: "own" });
	await waitFor(() => expect(lastToast()?.description).toBe("Closed as Ghosted"));
});

it.each([
	["stalled", 30, 10, 21, true],
	["15 days quiet", 15, 10, 21, false],
	["40 days until stalled", 30, 10, 40, false],
	["the mark turned off", 30, 10, 0, false],
	["nudges turned off", 30, 0, 21, true],
	["stalled before the nudge", 6, 10, 5, true],
])("the board and the details agree: %s", (_name, quiet, noReplyDays, stalledDays, stalled) => {
	mocks.user = { timezone: "UTC", noReplyDays, stalledDays };
	show(applied(quiet));
	for (const name of ["Board", "Details"]) {
		const text = screen.getByRole("region", { name }).textContent ?? "";
		expect(text.includes("Stalled")).toBe(stalled);
		if (stalled) expect(text).toContain(`No reply in ${quiet} days`);
		if (stalled) expect(text).not.toMatch(/follow-up/i);
	}
	expect(Boolean(closeButton())).toBe(stalled);
	if (!stalled) expect(screen.getByRole("region", { name: "Details" }).textContent).toContain("short follow-up");
});
