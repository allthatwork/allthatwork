// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
	path: "/dashboard",
	breakpoint: "desktop" as "mobile" | "tablet" | "desktop" | "wide",
	showShortcuts: vi.fn(),
	waiting: 0,
}));

vi.mock("@tanstack/react-router", () => ({
	Link: ({
		children,
		to,
		viewTransition: _viewTransition,
		...props
	}: { children?: ReactNode; to: string; viewTransition?: boolean } & Record<string, unknown>) => (
		<a href={to} {...props}>
			{children}
		</a>
	),
	useMatchRoute: () => (options: { to: string; fuzzy?: boolean }) =>
		options.fuzzy ? api.path.startsWith(options.to) : api.path === options.to,
	useNavigate: () => vi.fn(),
	useRouteContext: () => ({ session: { user: { id: "u", name: "Sam Rivera", image: null, isAnonymous: false } } }),
	useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
		select({ location: { pathname: api.path, searchStr: "" } }),
}));
vi.mock("@tanstack/react-hotkeys", () => ({ useHotkey: () => {} }));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, value: unknown) => ({
		queryOptions: () => ({ queryKey: [name], queryFn: async () => value, staleTime: Infinity }),
	});
	return {
		orpc: {
			agent: {
				threads: {
					attention: {
						queryOptions: () => ({
							queryKey: ["attention"],
							queryFn: async () => ({ unread: 3, total: api.waiting, runs: [] }),
						}),
					},
				},
			},
			documents: { counts: endpoint("counts", { resume: 3, letter: 2, trash: 1, archive: 4 }) },
			applications: { stats: endpoint("stats", { byStage: [{ status: "applied", count: 7 }] }) },
		},
	};
});
vi.mock("@/features/trash/queries", () => ({
	trashedApplicationsQueryOptions: () => ({ queryKey: ["trashed"], queryFn: async () => ({ total: 2 }) }),
}));
vi.mock("@/features/career/needs-you", () => ({ useNeedsYouCount: () => 2 }));
vi.mock("@/features/keyboard-shortcuts/store", () => ({ showKeyboardShortcuts: api.showShortcuts }));
vi.mock("@/features/resume/builder/draft", () => ({ isEditableElementFocused: () => false }));
vi.mock("@/dialogs/store", () => ({ useDialogStore: () => vi.fn() }));
vi.mock("@/features/documents/library-session", () => ({
	DocumentLibraryProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/features/auth/components/guest-banner", () => ({ GuestBanner: () => <div data-testid="guest-banner" /> }));

vi.mock("@/features/dorel/panel", () => ({ DorelPanel: () => <section aria-label="Dorel panel" /> }));

const { AppShell, shellNavigation } = await import("./app-shell");
const { useDorelPanel } = await import("@/features/dorel/store");

function show(client = new QueryClient()) {
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<AppShell>
					<h1>Page</h1>
				</AppShell>
			</QueryClientProvider>
		</I18nProvider>,
	);
}

const navigation = () => document.querySelector("nav[aria-label=Main]")?.getAttribute("data-design");

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	api.waiting = 0;
	api.path = "/dashboard";
	api.breakpoint = "desktop";
	api.showShortcuts.mockClear();
});
afterEach(cleanup);

describe("shellNavigation", () => {
	it("draws the top bar on Today at desktop widths only", () => {
		expect(shellNavigation("desktop", true)).toBe("top");
		expect(shellNavigation("wide", true)).toBe("top");
		expect(shellNavigation("desktop", false)).toBe("sidebar");
		expect(shellNavigation("wide", false)).toBe("sidebar");
		expect(shellNavigation("tablet", true)).toBe("rail");
		expect(shellNavigation("mobile", true)).toBe("tabs");
	});

	it("keeps the top bar on Today when navigation is collapsed, and the dark rail everywhere else on desktop", () => {
		expect(shellNavigation("desktop", true, true)).toBe("top");
		expect(shellNavigation("desktop", false, true)).toBe("collapsed");
		expect(shellNavigation("wide", false, true)).toBe("collapsed");
		expect(shellNavigation("tablet", false, true)).toBe("rail");
		expect(shellNavigation("mobile", false, true)).toBe("tabs");
	});
});

describe("the shell on Today", () => {
	it("replaces the sidebar with the top bar on the exact Today route", () => {
		show();
		expect(navigation()).toBe("top");
		api.path = "/dashboard/documents";
		cleanup();
		show();
		expect(navigation()).toBe("side");
	});

	it("keeps the rail on tablets and the tabs on phones: Today, Dorel, Documents, Applications, Career", () => {
		api.breakpoint = "tablet";
		show();
		expect(navigation()).toBe("side");
		expect(screen.getByRole("link", { name: "Today, 2 waiting" })).toBeTruthy();
		cleanup();
		api.breakpoint = "mobile";
		show();
		const tabs = screen.getByRole("navigation", { name: "Main" });
		expect(
			within(tabs)
				.getAllByRole("link")
				.map((link) => link.textContent),
		).toEqual(["Today2", "Dorel", "Documents", "Applications", "Career"]);
	});

	it("reaches every place from the top bar: the six in order, then More with Archive, Trash and Shortcuts", async () => {
		show();
		const nav = screen.getByRole("navigation", { name: "Main" });
		await waitFor(() => expect(within(nav).getByRole("link", { name: /Documents/ }).textContent).toBe("Documents5"));
		const places = within(nav)
			.getAllByRole("link")
			.map((link) => link.getAttribute("href"));
		expect(places).toEqual([
			"/",
			"/dashboard",
			"/dashboard/dorel",
			"/dashboard/documents",
			"/dashboard/applications",
			"/dashboard/career",
			"/dashboard/directory",
			"/dashboard/settings",
		]);
		// Today is the current page, with its waiting count; Applications keeps its count.
		expect(within(nav).getByRole("link", { name: /Today/ }).getAttribute("aria-current")).toBe("page");
		expect(within(nav).getByRole("link", { name: /Applications/ }).textContent).toBe("Applications7");
		expect(
			within(nav).getByRole("button", { name: "Search or jump to…" }).getAttribute("aria-keyshortcuts"),
		).toBeTruthy();
		expect(within(nav).getByRole("link", { name: "Settings" })).toBeTruthy();

		await act(async () => {
			fireEvent.click(within(nav).getByRole("button", { name: "More" }));
		});
		const menu = await screen.findByRole("menu");
		const items = within(menu).getAllByRole("menuitem");
		expect(items.map((item) => item.textContent)).toEqual(["Archive4", "Trash3", "Shortcuts?"]);
		expect(items[1]?.getAttribute("href")).toBe("/dashboard/trash");
		const shortcuts = within(menu).getByRole("menuitem", { name: /Shortcuts/ });
		await act(async () => {
			fireEvent.click(shortcuts);
		});
		expect(api.showShortcuts).toHaveBeenCalled();
	});

	it("keeps the skip link, the guest banner and the main landmark", () => {
		show();
		expect(screen.getByRole("link", { name: "Skip to main content" }).getAttribute("href")).toBe("#main-content");
		expect(document.getElementById("main-content")?.contains(screen.getByTestId("guest-banner"))).toBe(true);
	});
});

describe("Dorel's panel in the shell", () => {
	afterEach(() => useDorelPanel.setState({ open: false }));

	it("docks beside the page from 1280px, and the page narrows to make room", async () => {
		api.path = "/dashboard/documents";
		api.breakpoint = "wide";
		useDorelPanel.setState({ open: true });
		show();
		await screen.findByRole("region", { name: "Dorel panel" });
		expect(document.querySelector("main")?.parentElement).toHaveClass("pe-(--dorel-dock)");
		expect(screen.getByRole("main")).not.toHaveAttribute("inert");
	});

	it("covers the whole page on a phone, which is out of reach until it closes", async () => {
		api.path = "/dashboard/documents";
		api.breakpoint = "mobile";
		useDorelPanel.setState({ open: true });
		show();
		await screen.findByRole("region", { name: "Dorel panel" });
		expect(document.querySelector("main")).toHaveAttribute("inert");
		expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
	});
});

it.each(["mobile", "tablet", "wide"] as const)("counts only waiting runs in %s navigation", async (breakpoint) => {
	api.path = "/dashboard/documents";
	api.breakpoint = breakpoint;
	api.waiting = 2;
	show();
	await waitFor(() => expect(screen.getByRole("link", { name: /Dorel/ }).textContent).toContain("2"));
});

it("lowers the sidebar count after a paused build resumes, even when unread reports remain", async () => {
	const cache = new QueryClient();
	api.path = "/dashboard/documents";
	api.waiting = 2;
	api.breakpoint = "wide";
	show(cache);
	const item = screen.getByRole("link", { name: /Dorel/ });
	await waitFor(() => expect(item.textContent).toContain("2"));
	api.waiting = 1;
	await act(() => cache.invalidateQueries({ queryKey: ["attention"] }));
	await waitFor(() => expect(item.textContent).toContain("1"));
});
