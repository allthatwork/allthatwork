// @vitest-environment happy-dom
import type { ApplicationSummary } from "@/features/applications/types";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import type { ComponentType, ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

const state = vi.hoisted(() => ({
	navigate: vi.fn<({ search }: { search: (prev: Record<string, unknown>) => Record<string, unknown> }) => void>(),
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
	useNavigate: () => state.navigate,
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
// The page around the controls, not under test: the details, sheets and the other tabs.
vi.mock("@/features/applications/components/application-detail-sheet", () => ({
	DETAIL_SECTIONS: ["activity", "documents", "notes"],
	ApplicationDetailPanel: ({ application }: { application: ApplicationSummary }) => (
		<h2 tabIndex={-1} data-detail-heading>
			{application.company}
		</h2>
	),
	ApplicationDetailSheet: ({ application }: { application: ApplicationSummary | null }) =>
		application && <div role="dialog" aria-label={application.company} />,
}));
vi.mock("@/features/applications/components/add-application-dialog", () => ({ AddApplicationDialog: () => null }));
vi.mock("@/features/applications/components/application-form-sheet", () => ({ ApplicationFormSheet: () => null }));
vi.mock("@/features/applications/components/board", () => ({ ApplicationBoard: () => null }));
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
	state.navigate.mockClear();
	state.search = address({ view: "list", stage: ["applied"] });
	sessionStorage.setItem(
		"applications-filters",
		JSON.stringify({ v: 2, search: { stage: "applied" }, viewId: APPLIED.id }),
	);
	state.width = "mobile";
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
	const page = () => (
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<Page />
			</I18nProvider>
		</QueryClientProvider>
	);
	const { rerender } = render(page());
	return () => {
		const next = state.navigate.mock.calls.at(-1)?.[0];
		if (!next) throw new Error("Expected a search change");
		state.search = address(next.search(state.search));
		rerender(page());
	};
}

/** The address as the route reads it, after its own validation. */
const address = (raw: Record<string, unknown>) =>
	(Route.options.validateSearch as unknown as { parse: (value: unknown) => Record<string, unknown> }).parse(raw);
const row = (company: string) => screen.getByRole("button", { name: new RegExp(`^${company}`) });
const search = () => screen.queryByRole("searchbox", { name: "Filter applications" }) as HTMLInputElement | null;
/** The controls the card hides while a phone shows one role, by what a user finds on screen. */
const hiddenControls = () => ({
	reminder: screen.queryByRole("button", { name: "Dismiss" }),
	layout: screen.queryByRole("radiogroup", { name: "Layout" }),
	views: screen.queryByRole("button", { name: /^View: Applied/ }),
	pins: screen.queryByRole("group", { name: "Pinned views" }),
	search: search(),
	// Filters on a phone; the filter buttons' More filters from 640px.
	filters: screen.queryByRole("button", { name: /^(Filters|More filters)/ }),
	sort: screen.queryByRole("button", { name: /^Sort/ }),
	lanes: screen.queryByRole("group", { name: "Filter by primary lane" }),
});
const expectHidden = (hidden: boolean) => {
	for (const [name, control] of Object.entries(hiddenControls())) {
		// Hidden ones are left out of the accessibility tree; shown ones are there.
		expect([name, control === null]).toEqual([name, hidden]);
	}
};
const expectKept = () => {
	expect(screen.getByRole("heading", { level: 1, name: "Applications" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Save a job" })).toBeTruthy();
	expect(screen.getByRole("radiogroup", { name: "View" })).toBeTruthy();
};

it("on a phone, a role's details keep only the title row and the tabs above them; Back shows the rest as it was", async () => {
	mountPage();
	await waitFor(() => expect(row("Proseware")).toBeTruthy());
	expectHidden(false);
	fireEvent.change(search() as HTMLInputElement, { target: { value: "ware" } });

	fireEvent.click(row("Proseware"));
	expect(screen.getByRole("heading", { level: 2, name: "Proseware" })).toBeTruthy();
	expectKept();
	expectHidden(true);

	fireEvent.click(screen.getByRole("button", { name: "Back to applications" }));
	expectKept();
	expectHidden(false);
	expect(search()?.value).toBe("ware");
	expect(screen.getByRole("button", { name: /^Applied/ }).getAttribute("aria-pressed")).toBe("true");
	// The view's stage filter, as its chip.
	expect(screen.getByRole("button", { name: "Clear Stage" })).toBeTruthy();
	expect(document.activeElement).toBe(row("Proseware"));
});

it("on a phone, a link to one role opens on the reduced page", async () => {
	state.search = address({ view: "list", stage: ["applied"], applicationId: "a" });
	mountPage();
	await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Litware" })).toBeTruthy());
	expectKept();
	expectHidden(true);
});

it("on a phone, coming back to a role left open (its workspace, an editor, a reload) opens on the reduced page", async () => {
	sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: true, top: 0 }));
	mountPage();
	await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Proseware" })).toBeTruthy());
	expectKept();
	expectHidden(true);
});

it.each([
	["a role left open", {}],
	["a link to one role", { applicationId: "a" }],
])("on a phone, arriving on %s keeps the controls hidden while the list loads", (_, more) => {
	state.search = address({ view: "list", stage: ["applied"], ...more });
	if (!("applicationId" in more))
		sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: true, top: 0 }));
	state.data["applications.listSummary"] = new Promise(() => undefined);
	mountPage();
	expectKept();
	expect(search()).toBeNull();
	expect(screen.queryByRole("radiogroup", { name: "Layout" })).toBeNull();
});

it("on a phone, the list loading for a plain visit shows every control", () => {
	state.data["applications.listSummary"] = new Promise(() => undefined);
	mountPage();
	expect(search()).toBeTruthy();
	expect(screen.queryByRole("radiogroup", { name: "Layout" })).toBeTruthy();
});

it.each(["tablet", "desktop"] as const)("on a %s, a role's details keep every control", async (width) => {
	state.width = width;
	mountPage();
	await waitFor(() => expect(row("Proseware")).toBeTruthy());
	fireEvent.click(row("Proseware"));
	expect(screen.getByRole("heading", { level: 2, name: "Proseware" })).toBeTruthy();
	expectHidden(false);
});

it("on a phone, Calendar keeps its search and filters even with a role left open in Split", async () => {
	state.search = address({ view: "calendar", stage: ["applied"] });
	sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: true, top: 0 }));
	mountPage();
	await waitFor(() => expect(search()).toBeTruthy());
	expect(screen.getByRole("button", { name: /^Filters/ })).toBeTruthy();
	// The Calendar is in date order: Sort belongs to the Board and the List.
	expect(screen.queryByRole("button", { name: /^Sort/ })).toBeNull();
	expect(screen.queryByRole("heading", { level: 2, name: "Proseware" })).toBeNull();
});

it("on a phone, the list keeps every control, and so does Table", async () => {
	mountPage();
	await waitFor(() => expect(row("Proseware")).toBeTruthy());
	expectHidden(false);
	expect(screen.getByRole("button", { name: /^Sort/ })).toBeTruthy();
	fireEvent.click(screen.getByRole("radio", { name: "Table" }));
	await waitFor(() => expect(screen.getByRole("radio", { name: "Table" }).getAttribute("aria-checked")).toBe("true"));
	expectHidden(false);
});

it.each(["mobile", "desktop"] as const)(
	"on %s a direct link waits for the default view and its address before opening an excluded role",
	async (width) => {
		state.width = width;
		sessionStorage.clear();
		state.search = address({ applicationId: "c" });
		let loadViews!: (views: ApplicationView[]) => void;
		state.data["applications.views.list"] = new Promise<ApplicationView[]>((resolve) => {
			loadViews = resolve;
		});
		const commitNavigation = mountPage();
		await waitFor(() => expect(row("Proseware")).toBeTruthy());
		expect(state.navigate).not.toHaveBeenCalled();
		loadViews([{ ...APPLIED, isDefault: true }]);
		await waitFor(() => expect(state.navigate).toHaveBeenCalledTimes(1));
		commitNavigation();
		expect(state.search).toMatchObject({ applicationId: "c", stage: "applied" });
		expect(await screen.findByRole("dialog", { name: "Adatum" })).toBeTruthy();
		commitNavigation();
		expect(state.search.applicationId).toBeUndefined();
		expect(state.search.stage).toBe("applied");
	},
);

it.each([{ q: null }, { v: 2, search: { q: null } }, { v: 2, search: {} }])(
	"opens a linked role when the remembered filters normalize to empty (%j)",
	async (stored) => {
		sessionStorage.setItem("applications-filters", JSON.stringify(stored));
		state.search = address({ applicationId: "c" });
		const commitNavigation = mountPage();
		commitNavigation();
		expect(await screen.findByRole("heading", { level: 2, name: "Adatum" })).toBeTruthy();
		commitNavigation();
		expect(state.search.applicationId).toBeUndefined();
		expect(state.search.q).toBeUndefined();
	},
);

it("on a phone a remembered query excludes the linked role even when the list loads before navigation commits", async () => {
	sessionStorage.setItem("applications-filters", JSON.stringify({ q: "ware" }));
	state.search = address({ view: "list", applicationId: "c" });
	const commitNavigation = mountPage();
	await waitFor(() => expect(row("Proseware")).toBeTruthy());
	expect(state.navigate).toHaveBeenCalledTimes(1);
	commitNavigation();
	expect(await screen.findByRole("dialog", { name: "Adatum" })).toBeTruthy();
	commitNavigation();
	expect(state.search).toMatchObject({ view: "list", q: "ware" });
	expect(state.search.applicationId).toBeUndefined();
});

it("uses an explicit stage instead of waiting for saved views or applying the remembered stage", async () => {
	state.search = address({ view: "list", stage: "saved", applicationId: "c" });
	state.data["applications.views.list"] = new Promise(() => undefined);
	const commitNavigation = mountPage();
	expect(await screen.findByRole("heading", { level: 2, name: "Adatum" })).toBeTruthy();
	commitNavigation();
	expect(state.search).toMatchObject({ view: "list", stage: "saved" });
	expect(state.search.applicationId).toBeUndefined();
	expectHidden(true);
});

it("opens the linked role without a default if the saved views request fails", async () => {
	sessionStorage.clear();
	state.search = address({ applicationId: "c" });
	let fail!: (error: Error) => void;
	state.data["applications.views.list"] = new Promise((_, reject) => {
		fail = reject;
	});
	const commitNavigation = mountPage();
	await waitFor(() => expect(row("Proseware")).toBeTruthy());
	fail(new Error("offline"));
	expect(await screen.findByRole("heading", { level: 2, name: "Adatum" })).toBeTruthy();
	commitNavigation();
	expect(state.search.applicationId).toBeUndefined();
});
