// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

type Children = { children?: ReactNode };

const api = vi.hoisted(() => ({
	schedules: [] as unknown[],
	save: vi.fn(),
	run: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast, close: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, queryFn: () => unknown = () => [], mutationFn: unknown = vi.fn()) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({ queryKey: [name], queryFn: async () => queryFn(), staleTime: Infinity }),
		mutationOptions: () => ({ mutationFn }),
	});
	return {
		orpc: {
			applications: { key: () => ["applications"], listSummary: endpoint("applications") },
			career: {
				schedules: endpoint("schedules", () => api.schedules),
				saveSchedule: endpoint("saveSchedule", undefined, (input: unknown) => api.save(input)),
				runSchedule: endpoint("runSchedule", undefined, (input: unknown) => api.run(input)),
			},
		},
		client: { career: {} },
		prepareRpc: vi.fn(),
	};
});
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: Children) => <a href="/">{children}</a>,
	useRouteContext: () => ({ session: { user: { id: "made-up-user", timezone: "UTC" } } }),
}));
vi.mock("./career-crumb", () => ({ CareerCrumb: () => null }));
vi.mock("@/components/layout/phone-header-actions", () => ({ PhoneHeaderActions: () => null }));
// The sheet has its own queries; here it only matters which schedule it was given.
vi.mock("./schedule-sheet", async (original) => ({
	...(await original<typeof import("./schedule-sheet")>()),
	ScheduleSheet: ({ schedule }: { schedule: string | undefined }) =>
		schedule ? <div role="dialog">{schedule}</div> : null,
}));

const { SchedulesPage } = await import("./schedules");

const schedule = (kind: string, values: object = {}) => ({
	id: kind,
	kind,
	applicationId: null,
	interviewId: null,
	query: "",
	lead: null,
	enabled: true,
	email: true,
	nextRunAt: new Date("2030-01-02T07:30:00Z"),
	timezone: "UTC",
	intervalDays: 1,
	aiProviderId: null,
	postingsPerRun: null,
	lastQueuedAt: null,
	lastRun: null,
	createdAt: new Date("2029-12-01T00:00:00Z"),
	...values,
});

/** The page with its `?schedule=` as the route keeps it. */
function Schedules({ opened }: { opened?: string | undefined }) {
	const [open, setOpen] = useState(opened);
	return <SchedulesPage schedule={open} onScheduleChange={setOpen} />;
}

const show = (opened?: string) =>
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<Schedules opened={opened} />
			</QueryClientProvider>
		</I18nProvider>,
	);

const rowOf = async (title: string) => {
	const row = (await screen.findByText(title)).closest("button")?.parentElement;
	if (!row) throw new Error(`No row for ${title}`);
	return within(row);
};

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	api.save.mockReset().mockImplementation(async (input: object) => ({ ...schedule("role-search"), ...input }));
	api.run.mockReset().mockResolvedValue(undefined);
	api.toast.mockReset();
	api.schedules = [
		schedule("boards"),
		schedule("discovery", { query: "platform engineer" }),
		schedule("role-search", { intervalDays: 3, aiProviderId: "made-up-ai", postingsPerRun: 35 }),
	];
});
afterEach(cleanup);

describe("the AI search's row", () => {
	it("comes first and reads like the Watched companies row", async () => {
		show();
		const search = await rowOf("AI search");
		expect(screen.getAllByRole("switch").map((item) => item.getAttribute("aria-label"))[0]).toBe("AI search");
		expect(search.getByText("New roles, read and scored")).toBeTruthy();
		expect(search.getByText(/^Every 3 days at 7:30.AM · next /)).toBeTruthy();
		expect(search.getByRole("switch", { name: "AI search" }).getAttribute("aria-checked")).toBe("true");

		const boards = await rowOf("Watched companies");
		expect(boards.getByText(/^Daily at 7:30.AM · next /)).toBeTruthy();
		const controls = (row: typeof boards) =>
			row
				.getAllByRole("button")
				.map((item) => item.textContent)
				.at(-1);
		expect([controls(search), controls(boards)]).toEqual(["Run now", "Run now"]);
	});

	it("keeps the number of postings and the connection when it's paused and resumed", async () => {
		show();
		const toggle = () => rowOf("AI search").then((row) => fireEvent.click(row.getByRole("switch")));
		await toggle();
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ description: "AI search paused" }));
		await toggle();
		await waitFor(() => expect(api.save).toHaveBeenCalledTimes(2));
		const kept = { kind: "role-search", postingsPerRun: 35, intervalDays: 3, aiProviderId: "made-up-ai", email: true };
		expect(api.save.mock.calls.map(([input]) => input)).toEqual([
			expect.objectContaining({ ...kept, enabled: false }),
			expect.objectContaining({ ...kept, enabled: true }),
		]);
	});

	const elsewhere = { description: "Change this schedule through the API or a connected agent for now." };

	it("says where to change it instead of opening the sheet, each time it's chosen", async () => {
		show();
		const choose = async () => fireEvent.click((await screen.findByText("AI search")).closest("button") as HTMLElement);
		await choose();
		await waitFor(() => expect(api.toast.mock.calls).toEqual([[elsewhere]]));
		await choose();
		await waitFor(() => expect(api.toast.mock.calls).toEqual([[elsewhere], [elsewhere]]));
		expect(screen.queryByRole("dialog")).toBeNull();

		fireEvent.click(screen.getByText("Watched companies").closest("button") as HTMLElement);
		expect((await screen.findByRole("dialog")).textContent).toBe("boards");
		expect(api.toast).toHaveBeenCalledTimes(2);
	});

	it("says the same for a notice's link to it", async () => {
		show("role-search");
		await waitFor(() => expect(api.toast.mock.calls).toEqual([[elsewhere]]));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says what Run now does for each kind", async () => {
		show();
		const run = async (title: string) => fireEvent.click((await rowOf(title)).getByRole("button", { name: "Run now" }));
		await run("AI search");
		await waitFor(() =>
			expect(api.toast).toHaveBeenLastCalledWith({
				description: "Starting the AI search within a minute. New roles appear in Today.",
			}),
		);
		expect(api.run).toHaveBeenLastCalledWith({ id: "role-search" });
		await run("Watched companies");
		await waitFor(() =>
			expect(api.toast).toHaveBeenLastCalledWith({
				description: "Checking watched companies within a minute. New roles appear in Today.",
			}),
		);
	});
});
