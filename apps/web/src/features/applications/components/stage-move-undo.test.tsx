// @vitest-environment happy-dom
import type { ApplicationSummary } from "../types";
import type { DragEndEvent } from "@dnd-kit/core";
import type { ComponentProps, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
	update: vi.fn(),
	bulkUpdate: vi.fn(),
	toast: vi.fn(),
	onDragEnd: undefined as ((event: DragEndEvent) => void) | undefined,
	failPrepare: false,
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, mutation = vi.fn()) => ({
		key: () => [name],
		queryKey: (options?: unknown) => [name, options],
		queryOptions: (options?: unknown) => ({ queryKey: [name, options], queryFn: async () => null }),
		mutationOptions: () => ({ mutationFn: mutation }),
	});
	return {
		client: { applications: { bulkUpdate: api.bulkUpdate, update: api.update } },
		prepareRpc: async (procedure: (input: unknown) => Promise<unknown>, input: unknown) => {
			if (api.failPrepare) throw new Error("offline");
			return { send: () => procedure(input), cancel: () => {} };
		},
		orpc: {
			applications: {
				key: () => ["applications"],
				getById: endpoint("getById"),
				listSummary: endpoint("listSummary"),
				lanes: { get: endpoint("lanes") },
				update: endpoint("update", api.update),
				trash: endpoint("trash"),
				logFollowUp: endpoint("logFollowUp"),
			},
			career: { key: () => ["career"], workspace: endpoint("workspace"), savedItems: endpoint("savedItems") },
			documents: { key: () => ["documents"] },
			agent: { key: () => ["agent"] },
		},
	};
});
// The board's drop handler, called as a finished drag calls it.
vi.mock("@dnd-kit/core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@dnd-kit/core")>();
	return {
		...actual,
		DndContext: (props: ComponentProps<typeof actual.DndContext>) => {
			api.onDragEnd = props.onDragEnd;
			return <actual.DndContext {...props} />;
		},
	};
});
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast, close: vi.fn() } }));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => "desktop" }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	Link: ({ children }: { children: ReactNode }) => <a href="#workspace">{children}</a>,
	useRouter: () => ({ navigate: vi.fn() }),
	useRouteContext: () => ({ session: { user: { timezone: "UTC" } } }),
}));

import { APPLICATION_STATUSES } from "@reactive-resume/schema/applications/data";
import { DEFAULT_APPLICATION_SORT, OPEN_STAGES } from "@reactive-resume/schema/applications/filters";
import { applicationDetailQueryKey, applicationsListQueryKey } from "../queries";
import { ApplicationActionsMenu } from "./application-actions-menu";
import { ApplicationBoard } from "./board";

const savedAt = new Date("2026-12-01T12:00:00Z");
const job = {
	id: "job",
	company: "Harbor",
	role: "Engineer",
	status: "saved",
	laneId: null,
	closedReason: null,
	tags: [],
	contacts: [],
	appliedAt: savedAt,
	createdAt: savedAt,
	updatedAt: savedAt,
	followUpAt: null,
	followUpNote: null,
	closesAt: null,
	activity: [{ id: "saved-entry", type: "stage", stage: "saved", at: savedAt }],
} as unknown as ApplicationSummary;

let client: QueryClient;
const mount = (children: ReactNode) =>
	render(children, {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<I18nProvider i18n={i18n}>{children}</I18nProvider>
			</QueryClientProvider>
		),
	});
type Toast = { description: string; actionProps?: { children: string; onClick: () => void }; onClose?: () => void };
const undoToast = async (description: string) => {
	const find = () =>
		api.toast.mock.calls
			.map(([call]) => call as Toast)
			.findLast((call) => call.description === description && call.actionProps?.children === "Undo");
	await waitFor(() => expect(find()).toBeDefined());
	return find() as Toast;
};
const cached = () => ({
	listed: client.getQueryData<ApplicationSummary[]>(applicationsListQueryKey())?.[0],
	detail: client.getQueryData<ApplicationSummary>(applicationDetailQueryKey(job.id)),
});

/** Undo leaves the job as it was, in the list and its details, and nothing was sent. */
async function expectTakenBack(toast: Toast) {
	expect(cached().listed?.status).toBe("applied");
	expect(cached().listed?.activity[0]).toMatchObject({ type: "stage", stage: "applied" });
	toast.actionProps?.onClick();
	toast.onClose?.();
	expect(cached()).toEqual({ listed: job, detail: job });
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(api.bulkUpdate).not.toHaveBeenCalled();
	expect(api.update).not.toHaveBeenCalled();
}

beforeEach(() => {
	vi.clearAllMocks();
	api.failPrepare = false;
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	api.bulkUpdate.mockResolvedValue({ updated: 1, stages: [] });
	client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	client.setQueryData(applicationsListQueryKey(), [job]);
	client.setQueryData(applicationDetailQueryKey(job.id), job as never);
});
afterEach(() => {
	cleanup();
	client.clear();
});

it("fades the Board's edge only while its columns don't fit, as their width changes", () => {
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
	let content = 1000;
	vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => content);
	const board = (columnWidth: number | undefined) => (
		<ApplicationBoard
			applications={[job]}
			stages={OPEN_STAGES}
			sort={DEFAULT_APPLICATION_SORT}
			columnWidth={columnWidth}
			onColumnWidthChange={vi.fn()}
			onOpen={vi.fn()}
		/>
	);
	const { container, rerender } = mount(board(undefined));
	const faded = () => container.querySelector<HTMLElement>(".overflow-x-auto")?.style.maskImage !== "";
	expect(faded()).toBe(false);
	content = 1600;
	rerender(board(400));
	expect(faded()).toBe(true);
	content = 1000;
	rerender(board(undefined));
	expect(faded()).toBe(false);
	vi.restoreAllMocks();
});

it("takes a Board drag to Applied back on Undo without sending anything", async () => {
	mount(
		<ApplicationBoard
			applications={[job]}
			stages={OPEN_STAGES}
			sort={DEFAULT_APPLICATION_SORT}
			onColumnWidthChange={vi.fn()}
			onOpen={vi.fn()}
		/>,
	);
	act(() => api.onDragEnd?.({ active: { id: job.id }, over: { id: "applied" } } as unknown as DragEndEvent));

	await expectTakenBack(await undoToast("Moved to Applied"));
});

it("saves a Board drag when its toast closes", async () => {
	mount(
		<ApplicationBoard
			applications={[job]}
			stages={OPEN_STAGES}
			sort={DEFAULT_APPLICATION_SORT}
			onColumnWidthChange={vi.fn()}
			onOpen={vi.fn()}
		/>,
	);
	act(() => api.onDragEnd?.({ active: { id: job.id }, over: { id: "applied" } } as unknown as DragEndEvent));
	(await undoToast("Moved to Applied")).onClose?.();

	await waitFor(() => expect(api.bulkUpdate).toHaveBeenCalledTimes(1));
	expect(api.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: [job.id], status: "applied" });
});

it("takes a card menu's Move to Applied back on Undo without sending anything", async () => {
	mount(<ApplicationActionsMenu application={job} />);
	fireEvent.click(screen.getByRole("button", { name: "Options for Engineer at Harbor" }));
	fireEvent.click(await screen.findByRole("menuitem", { name: "Move to" }));
	fireEvent.click(await screen.findByRole("menuitem", { name: "Applied" }));

	await expectTakenBack(await undoToast("Moved to Applied"));
});

it.each([
	["dragged to Applied", "applied", "Applied", undefined],
	["closed from the drop's dialog", "closed", "Closed", "I withdrew"],
	["dragged to Offer", "offer", "Offer", undefined],
	["closed as Accepted", "closed", "Closed", "Accepted offer"],
])("puts a Board card %s back in its column when its move fails", async (_how, target, label, reason) => {
	const immediate = target === "offer" || reason === "Accepted offer";
	api.failPrepare = !immediate;
	if (immediate) api.update.mockRejectedValueOnce(new Error("offline"));
	mount(
		<ApplicationBoard
			applications={[job]}
			stages={APPLICATION_STATUSES}
			sort={DEFAULT_APPLICATION_SORT}
			onColumnWidthChange={vi.fn()}
			onOpen={vi.fn()}
		/>,
	);
	act(() => api.onDragEnd?.({ active: { id: job.id }, over: { id: target } } as unknown as DragEndEvent));
	if (reason) {
		const dialog = await screen.findByRole("dialog", { name: "Mark as closed" });
		fireEvent.click(within(dialog).getByRole("button", { name: reason }));
	}

	await waitFor(() => expect(screen.getByRole("region", { name: "Saved" }).textContent).toContain("Harbor"));
	expect(screen.getByRole("region", { name: label }).textContent).not.toContain("Harbor");
	expect(api.update).toHaveBeenCalledTimes(immediate ? 1 : 0);
	expect(cached()).toEqual({ listed: job, detail: job });
	expect(api.bulkUpdate).not.toHaveBeenCalled();
});
