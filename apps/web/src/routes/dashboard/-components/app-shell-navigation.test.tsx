// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppShell } from "./app-shell";
import { useSplitScreen } from "@/components/layout/navigation";

const mocks = vi.hoisted(() => ({
	breakpoint: "wide",
	user: { id: "user-1", name: "Sam Rivera", isAnonymous: false },
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => mocks.breakpoint }));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to, ...props }: { children?: ReactNode; to: string }) => (
		<a href={to} {...props}>
			{children}
		</a>
	),
	useMatchRoute: () => (options: { to: string }) => options.to === "/dashboard/applications",
	useNavigate: () => vi.fn(),
	useRouteContext: () => ({ session: { user: mocks.user } }),
	useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
		select({ location: { pathname: "/dashboard/applications", searchStr: "" } }),
}));
const pending = (name: string) => ({ queryKey: [name], queryFn: () => new Promise(() => {}) });
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		agent: { threads: { attention: { queryOptions: () => pending("attention") } } },
		documents: { counts: { queryOptions: () => pending("counts") } },
		applications: { stats: { queryOptions: () => pending("stats") } },
	},
}));
vi.mock("@/features/trash/queries", () => ({ trashedApplicationsQueryOptions: () => pending("trash") }));
vi.mock("@/features/career/needs-you", () => ({ useNeedsYouCount: () => 0 }));
vi.mock("@/features/auth/components/guest-banner", () => ({ GuestBanner: () => null }));
vi.mock("@/features/documents/library-session", () => ({
	DocumentLibraryProvider: ({ children }: { children: ReactNode }) => children,
}));

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	mocks.breakpoint = "wide";
	mocks.user = { id: "user-1", name: "Sam Rivera", isAnonymous: false };
	useSplitScreen.setState({ active: false });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	localStorage.clear();
});

const mount = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<I18nProvider i18n={i18n}>
				<AppShell>
					<p>Page</p>
				</AppShell>
			</I18nProvider>
		</QueryClientProvider>,
	);
const nav = () => screen.getByRole("navigation", { name: "Main" });

it("collapses the desktop sidebar to the rail and back, moving focus to the button that undoes it", () => {
	mount();
	expect(nav().textContent).toContain("Applications");
	fireEvent.click(screen.getByRole("button", { name: "Collapse navigation" }));
	const expand = screen.getByRole("button", { name: "Expand navigation" });
	expect(document.activeElement).toBe(expand);
	expect(localStorage.getItem("navigation:user-1")).toBe("collapsed");
	// The rail keeps every place, search, trash, shortcuts and settings, named for assistive tech.
	for (const name of ["Today", "Documents", "Applications", "Career", "Directory", "Trash", "Settings"])
		expect(screen.getByRole("link", { name })).toBeTruthy();
	expect(screen.getByRole("link", { name: "Applications" }).getAttribute("aria-current")).toBe("page");
	expect(screen.getByRole("button", { name: "Search or jump to…" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Shortcuts" })).toBeTruthy();
	expect(nav().className).toContain("bg-rail");
	fireEvent.click(expand);
	expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse navigation" }));
	expect(localStorage.getItem("navigation:user-1")).toBe("expanded");
});

it("starts as the rail on a Split screen and as the sidebar elsewhere, until the account chooses", () => {
	mount();
	expect(screen.getByRole("button", { name: "Collapse navigation" })).toBeTruthy();
	act(() => useSplitScreen.setState({ active: true }));
	expect(screen.getByRole("button", { name: "Expand navigation" })).toBeTruthy();
	act(() => useSplitScreen.setState({ active: false }));
	expect(screen.getByRole("button", { name: "Collapse navigation" })).toBeTruthy();

	// Expanding on a Split screen holds on every screen.
	act(() => useSplitScreen.setState({ active: true }));
	fireEvent.click(screen.getByRole("button", { name: "Expand navigation" }));
	act(() => useSplitScreen.setState({ active: false }));
	act(() => useSplitScreen.setState({ active: true }));
	expect(screen.getByRole("button", { name: "Collapse navigation" })).toBeTruthy();

	// Another account on this device has its own choice.
	cleanup();
	mocks.user = { id: "user-2", name: "Ada Kim", isAnonymous: false };
	mount();
	expect(screen.getByRole("button", { name: "Expand navigation" })).toBeTruthy();
});

it("keeps tablets on the rail and phones on the tab bar, with no collapse control", () => {
	mocks.breakpoint = "tablet";
	const view = mount();
	expect(screen.getByRole("link", { name: "Applications" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: /navigation/ })).toBeNull();
	view.unmount();
	mocks.breakpoint = "mobile";
	mount();
	expect(screen.queryByRole("button", { name: /navigation/ })).toBeNull();
	expect(screen.getByRole("link", { name: /Applications/ })).toBeTruthy();
});

it("still collapses for the session when the browser refuses storage", () => {
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new DOMException("blocked", "SecurityError");
	});
	mocks.user = { id: "user-blocked", name: "Sam Rivera", isAnonymous: false };
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Collapse navigation" }));
	expect(screen.getByRole("button", { name: "Expand navigation" })).toBeTruthy();
});

it("shows a guest the rail's account mark without a name", () => {
	mocks.user = { id: "guest-1", name: "", isAnonymous: true };
	useSplitScreen.setState({ active: true });
	mount();
	expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Expand navigation" })).toBeTruthy();
});
