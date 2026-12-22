// @vitest-environment happy-dom
import type { ApplicationSummary } from "@/features/applications/types";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import type { ComponentType, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";
import {
	DEFAULT_APPLICATION_VIEW_FILTERS,
	DEFAULT_APPLICATION_VIEW_LAYOUT,
} from "@reactive-resume/schema/applications/views";
import { Route } from "./index";
import { summary } from "@/features/applications/components/split-test-setup";
import { useDorelPanel } from "@/features/dorel/store";

const state = vi.hoisted(() => ({
	search: {} as Record<string, unknown>,
	width: "mobile" as "mobile" | "tablet" | "desktop",
	data: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: object) => ({
		options,
		fullPath: "/dashboard/applications/",
		useSearch: () => state.search,
		useRouteContext: () => ({ session: { user: { id: "account-1", timezone: "UTC" } } }),
	}),
	stripSearchParams: () => undefined,
	useNavigate: () => () => Promise.resolve(),
	useRouter: () => ({ state: { location: { state: {} }, resolvedLocation: undefined } }),
	useRouteContext: () => ({ session: { user: { id: "account-1", timezone: "UTC" } } }),
	Link: ({ children }: { children?: ReactNode }) => <a href="#link">{children}</a>,
}));
// Every server read answers from `state.data` by its path; writes do nothing.
vi.mock("@/libs/orpc/client", () => {
	const node = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get: (_, key: string) => {
				if (key === "queryOptions")
					return (options?: { input?: unknown }) => ({
						queryKey: [...path, options?.input ?? null],
						queryFn: async () => state.data[path.join(".")] ?? null,
					});
				if (key === "queryKey") return (options?: { input?: unknown }) => [...path, options?.input ?? null];
				if (key === "key") return () => path;
				if (key === "mutationOptions") return (options?: object) => ({ ...options, mutationFn: async () => null });
				return node([...path, key]);
			},
		});
	return { orpc: node([]) };
});
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => state.width }));
vi.mock("@reactive-resume/ui/components/kbd", async (original) => ({
	...(await original<typeof import("@reactive-resume/ui/components/kbd")>()),
	isApple: () => true,
}));
// The view in use comes from the tab's memory: here, "Applied".
vi.mock("@/features/applications/use-remembered-filters", () => ({
	useRememberedFilters: () => ({ viewId: "view-applied", viewColumns: null, setTabView: () => undefined }),
}));
// The page around the controls, not under test: the details, sheets and the other tabs.
vi.mock("@/features/applications/components/application-detail-sheet", () => ({
	DETAIL_SECTIONS: ["activity", "documents", "notes"],
	ApplicationDetailPanel: ({ application }: { application: ApplicationSummary }) => (
		<h2 tabIndex={-1} data-detail-heading>
			{application.company}
		</h2>
	),
	ApplicationDetailSheet: ({ application }: { application: ApplicationSummary | null }) =>
		application ? <div role="dialog" aria-label={application.company} /> : null,
}));
vi.mock("@/features/applications/components/add-application-dialog", () => ({ AddApplicationDialog: () => null }));
vi.mock("@/features/applications/components/application-form-sheet", () => ({ ApplicationFormSheet: () => null }));
vi.mock("@/features/applications/components/calendar-view", () => ({ ApplicationCalendar: () => null }));
vi.mock("@/features/applications/components/export-applications-sheet", () => ({
	ExportApplicationsSheet: () => null,
}));
vi.mock("@/features/applications/components/import-applications-sheet", () => ({
	ImportApplicationsSheet: () => null,
}));
vi.mock("@/features/applications/components/insights-view", () => ({
	ApplicationInsights: () => null,
	InsightsSkeleton: () => null,
}));
vi.mock("@/features/applications/components/views/manage-views-sheet", () => ({ ManageViewsSheet: () => null }));
vi.mock("@/features/applications/components/views/save-view-dialog", () => ({ SaveViewDialog: () => null }));
vi.mock("@/components/layout/phone-header-actions", () => ({
	PhoneHeaderActions: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

const APPLIED: ApplicationView = {
	id: "view-applied",
	name: "Applied",
	filters: { ...DEFAULT_APPLICATION_VIEW_FILTERS, stage: ["applied"] },
	layout: DEFAULT_APPLICATION_VIEW_LAYOUT,
	isDefault: false,
	position: 0,
	createdAt: new Date("2026-12-01T00:00:00.000Z"),
	updatedAt: new Date("2026-12-01T00:00:00.000Z"),
};
const role = (over: Partial<ApplicationSummary>) =>
	summary({ targetingReviews: [], targetingQuestions: [], contacts: [], ...over });
const ROLES = [
	// A follow-up already due, so the reminder shows above the list.
	role({
		id: "a",
		company: "Litware",
		role: "Head of platform",
		targetingPrimaryLane: "Platform",
		followUpAt: new Date("2026-12-02T00:00:00.000Z"),
	}),
	role({ id: "b", company: "Proseware", role: "SRE manager", targetingPrimaryLane: "Platform" }),
	role({ id: "c", company: "Adatum", role: "Director of AI", status: "saved", targetingPrimaryLane: "Leadership" }),
];

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	state.search = address({ view: "list", stage: ["applied"] });
	state.width = "desktop";
	state.data = {
		"applications.listSummary": ROLES,
		"applications.lanes.get": { lanes: createDefaultApplicationLanes(), revision: 1 },
		"applications.views.list": [APPLIED],
		"career.profile": { lanes: ["Platform", "Leadership"] },
	};
	localStorage.setItem("applications-pinned-views:account-1", JSON.stringify(["view-applied"]));
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	// The split frame's width: one pane below 880px.
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split" ? (state.width === "desktop" ? 1200 : 390) : 0;
	});
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
	HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	sessionStorage.clear();
	localStorage.clear();
});

function mountPage() {
	const Page = Route.options.component as ComponentType;
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<Page />
			</I18nProvider>
		</QueryClientProvider>,
	);
}

/** The address as the route reads it, after its own validation. */
const address = (raw: Record<string, unknown>) =>
	(Route.options.validateSearch as unknown as { parse: (value: unknown) => Record<string, unknown> }).parse(raw);
// ⌘J as this test browser reports it (not a Mac to the shortcut library, so Mod is Control).
const commandJ = () => fireEvent.keyDown(document.body, { key: "j", code: "KeyJ", ctrlKey: true });

it("opens Dorel on the application whose details are open with ⌘J, and the details make way", async () => {
	useDorelPanel.setState({ open: false, selected: null });
	mountPage();
	fireEvent.click(await screen.findByRole("radio", { name: "Table" }));
	fireEvent.click(await screen.findByRole("button", { name: /Proseware/ }));
	expect(await screen.findByRole("dialog", { name: "Proseware" })).toBeTruthy();
	expect(useDorelPanel.getState().selected).toBe("b");

	commandJ();
	await waitFor(() => expect(useDorelPanel.getState().open).toBe(true));
	expect(screen.queryByRole("dialog", { name: "Proseware" })).toBeNull();
	// This application stays on it, though its details closed.
	expect(useDorelPanel.getState().selected).toBe("b");

	// Closing the panel (the shell's own ⌘J now the details are gone) lets the handed-off application go.
	act(() => useDorelPanel.setState({ open: false }));
	await waitFor(() => expect(useDorelPanel.getState().selected).toBeNull());
});

it("lets an application opened while the panel is open take over This application", async () => {
	useDorelPanel.setState({ open: false, selected: null });
	mountPage();
	fireEvent.click(await screen.findByRole("radio", { name: "Table" }));
	fireEvent.click(await screen.findByRole("button", { name: /Proseware/ }));
	await screen.findByRole("dialog", { name: "Proseware" });
	commandJ();
	await waitFor(() => expect(useDorelPanel.getState().selected).toBe("b"));
	fireEvent.click(await screen.findByRole("button", { name: /Litware/ }));
	expect(await screen.findByRole("dialog", { name: "Litware" })).toBeTruthy();
	expect(useDorelPanel.getState().selected).toBe("a");
});

/** The applications marked on the board or in the table. */
const marked = () =>
	[...document.querySelectorAll<HTMLElement>("[data-application-id]")]
		.filter((element) => element.classList.contains("bg-accent-soft/50"))
		.map((element) => element.dataset.applicationId);

it.each(["Board", "Table"])("marks the application Dorel's panel is about on the %s", async (view) => {
	state.search = address({ view: view === "Board" ? "board" : "list", stage: ["applied"] });
	useDorelPanel.setState({ open: false, selected: null });
	mountPage();
	if (view === "Table") fireEvent.click(await screen.findByRole("radio", { name: "Table" }));
	// A board card's button is its company, a table row's its role and company.
	const open = (company: string) =>
		screen.findByRole("button", { name: new RegExp(`^(?!Options|Build|Select).*${company}`) });
	fireEvent.click(await open("Proseware"));
	await screen.findByRole("dialog", { name: "Proseware" });
	commandJ();
	await waitFor(() => expect(screen.queryByRole("dialog", { name: "Proseware" })).toBeNull());
	expect(marked()).toEqual(["b"]);
	if (view === "Board") expect(await open("Proseware")).toHaveAttribute("aria-current", "true");

	// Conversations isn't about it; back on This application it is again.
	act(() => useDorelPanel.setState({ tab: "conversations" }));
	expect(marked()).toEqual([]);
	act(() => useDorelPanel.setState({ tab: "application" }));
	expect(marked()).toEqual(["b"]);

	fireEvent.click(await open("Litware"));
	await screen.findByRole("dialog", { name: "Litware" });
	expect(marked()).toEqual(["a"]);
});

it.each(["board", "list"])("lets the mark go when the panel closes (%s)", async (view) => {
	state.search = address({ view, stage: ["applied"] });
	useDorelPanel.setState({ open: false, selected: null });
	mountPage();
	if (view === "list") fireEvent.click(await screen.findByRole("radio", { name: "Table" }));
	fireEvent.click(await screen.findByRole("button", { name: /^(?!Options|Build|Select).*Proseware/ }));
	await screen.findByRole("dialog", { name: "Proseware" });
	commandJ();
	await waitFor(() => expect(marked()).toEqual(["b"]));
	act(() => useDorelPanel.setState({ open: false }));
	expect(marked()).toEqual([]);
	expect(document.querySelector("[aria-current=true]")).toBeNull();
});
