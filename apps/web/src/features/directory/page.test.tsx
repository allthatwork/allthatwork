// @vitest-environment happy-dom
import type { RouterOutput } from "@/libs/orpc/client";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { ConfirmDialogProvider } from "@/hooks/use-confirm";

type Company = RouterOutput["directory"]["companies"][number];
type Contact = RouterOutput["directory"]["contacts"][number];
type Search = { tab?: "companies" | "contacts"; company?: string; contact?: string };

// An in-memory history: pushes, replaces and Back, each entry with its own key, as the router keeps them.
const nav = vi.hoisted(() => {
	type Entry = { search: Record<string, string | undefined>; key: string };
	const state = {
		entries: [] as Entry[],
		index: 0,
		serial: 0,
		listeners: new Set<() => void>(),
		// The router's onBeforeNavigate: called before the address changes.
		before: new Set<() => void>(),
		// What the page does as the router moves, before the old page unmounts (a phone's page goes back to its top).
		moved: () => {},
		// The router's onRendered: after a new address renders it puts the page at its top unless told not to.
		rendered: new Set<() => void>(),
		reset: () => {},
		// A model of the router's scroll restoration, on when a test turns it on: each entry keeps the panes' scroll, keyed
		// by data-scroll-restoration-id or else by the pane's place in the page; a new entry takes the last one's values
		// for panes still on the page; after rendering, a link (unless told not to reset) or Back and Forward apply them.
		modelScroll: false,
		scrolls: new Map<string, Record<string, number>>(),
	};
	const panes = () => [...document.querySelectorAll<HTMLElement>("[data-design=split] > section")];
	const selectorOf = (pane: HTMLElement, index: number) =>
		pane.getAttribute("data-scroll-restoration-id") ?? `split > section:nth-child(${index + 1})`;
	const find = (selector: string) => panes().find((pane, index) => selectorOf(pane, index) === selector);
	const snapshot = () => {
		const key = state.entries[state.index]?.key;
		if (!state.modelScroll || !key) return;
		const kept = state.scrolls.get(key) ?? {};
		panes().forEach((pane, index) => {
			kept[selectorOf(pane, index)] = pane.scrollTop;
		});
		state.scrolls.set(key, kept);
	};
	const restoreScroll = (from: string | undefined, to: string, apply: boolean) => {
		if (!state.modelScroll) return;
		const kept = state.scrolls.get(to) ?? {};
		const before = from ? state.scrolls.get(from) : undefined;
		if (before && from !== to)
			for (const [selector, top] of Object.entries(before)) if (find(selector)) kept[selector] ??= top;
		state.scrolls.set(to, kept);
		if (!apply) return;
		for (const [selector, top] of Object.entries(kept)) {
			const pane = find(selector);
			if (pane) pane.scrollTop = top;
		}
	};
	const afterRender = (resetWindow: boolean, from?: string, applyPanes = resetWindow) =>
		queueMicrotask(() => {
			restoreScroll(from, state.entries[state.index]?.key ?? "", applyPanes);
			if (resetWindow) state.reset();
			for (const listener of state.rendered) listener();
		});
	const beforeNavigate = () => {
		for (const listener of state.before) listener();
		snapshot();
		state.moved();
	};
	const notify = () => {
		for (const listener of state.listeners) listener();
	};
	const clean = (search: Record<string, string | undefined>) =>
		Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined));
	return {
		state,
		reset(search: Record<string, string | undefined>) {
			state.entries = [{ search: clean(search), key: `k${++state.serial}` }];
			state.index = 0;
			notify();
		},
		go(search: Record<string, string | undefined>, replace = false, resetScroll = true) {
			// Like the router, a link to the address already shown adds no entry.
			const next = clean(search);
			const current = state.entries[state.index];
			if (!replace && current && JSON.stringify(current.search) === JSON.stringify(next)) return Promise.resolve();
			beforeNavigate();
			const from = current?.key;
			const entry = { search: next, key: `k${++state.serial}` };
			if (replace) state.entries[state.index] = entry;
			else {
				state.entries = [...state.entries.slice(0, state.index + 1), entry];
				state.index += 1;
			}
			notify();
			afterRender(resetScroll, from);
			return Promise.resolve();
		},
		back() {
			beforeNavigate();
			const from = state.entries[state.index]?.key;
			if (state.index > 0) state.index -= 1;
			notify();
			afterRender(false, from, true);
		},
		forward() {
			beforeNavigate();
			const from = state.entries[state.index]?.key;
			if (state.index < state.entries.length - 1) state.index += 1;
			notify();
			afterRender(false, from, true);
		},
		current: () => state.entries[state.index] as Entry,
		subscribe(listener: () => void) {
			state.listeners.add(listener);
			return () => state.listeners.delete(listener);
		},
	};
});

const api = vi.hoisted(() => ({
	companies: [] as unknown[],
	contacts: [] as unknown[],
	companyDetail: new Map<string, unknown>(),
	detailCalls: new Map<string, number>(),
	contactDetail: new Map<string, unknown>(),
	deleteCompany: vi.fn(),
	deleteContact: vi.fn(),
	deleteAll: vi.fn(),
	createCompany: vi.fn(),
	createContact: vi.fn(),
	watch: vi.fn(),
	timeZone: "UTC",
	width: 1200,
	phone: false,
}));

vi.mock("@tanstack/react-router", () => {
	type LinkProps = {
		search?: Record<string, string | undefined>;
		params?: unknown;
		to?: string;
		resetScroll?: boolean;
		onClick?: (event: { preventDefault: () => void }) => void;
		children?: ReactNode;
	} & Record<string, unknown>;
	// One location object per entry, as the router keeps them: a snapshot must not change between reads.
	const locations = new WeakMap<object, { search: Record<string, string>; state: { __TSR_key: string } }>();
	const location = () => {
		const entry = nav.current();
		const known = locations.get(entry);
		if (known) return known;
		const made = { search: entry.search as Record<string, string>, state: { __TSR_key: entry.key } };
		locations.set(entry, made);
		return made;
	};
	return {
		Link: ({ search, params: _params, to, resetScroll, onClick, children, ...props }: LinkProps) => (
			<a
				{...props}
				href={`${to ?? ""}?${new URLSearchParams(search as Record<string, string>).toString()}`}
				onClick={(event) => {
					onClick?.(event);
					event.preventDefault();
					if (to === "/dashboard/directory" && search) void nav.go(search, false, resetScroll !== false);
				}}
			>
				{children}
			</a>
		),
		useNavigate:
			() => (options: { search: Record<string, string | undefined>; replace?: boolean; resetScroll?: boolean }) =>
				nav.go(options.search, options.replace, options.resetScroll !== false),
		useRouter: () => ({
			history: { back: nav.back },
			subscribe: (event: string, listener: () => void) => {
				const listeners =
					event === "onBeforeNavigate" ? nav.state.before : event === "onRendered" ? nav.state.rendered : null;
				if (!listeners) return () => undefined;
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			get state() {
				return { location: location() };
			},
		}),
		useRouterState: ({ select }: { select: (state: { location: ReturnType<typeof location> }) => unknown }) =>
			select({ location: useSyncExternalStore(nav.subscribe, location) }),
		useRouteContext: () => ({ session: { user: { timezone: api.timeZone } } }),
	};
});
const account = vi.hoisted(() => ({ id: "account-1" as string | null }));
vi.mock("@/libs/auth/account-scope", () => ({ getAccountId: () => account.id }));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({
	useBreakpoint: () => (api.phone ? "mobile" : "desktop"),
}));
// The job board section and the recommendations have their own tests; here, stand-ins with a field to type into.
vi.mock("./boards", () => ({
	CompanyBoards: () => (
		<section aria-label="Open roles">
			<input aria-label="The company's careers link" />
		</section>
	),
	WatchSuggestions: () => <section aria-label="Recommended companies to watch" />,
}));
vi.mock("@/libs/orpc/client", () => {
	const options = (key: string, load: (input: { id?: string }) => unknown) => ({
		queryOptions: ({ input }: { input: { id?: string } }) => ({
			queryKey: ["directory", key, input],
			queryFn: async () => load(input),
		}),
		queryKey: ({ input }: { input: unknown }) => ["directory", key, input],
		key: () => ["directory", key],
	});
	const detail = async (map: Map<string, unknown>, id: string | undefined) => {
		if (id) api.detailCalls.set(id, (api.detailCalls.get(id) ?? 0) + 1);
		const value = id ? map.get(id) : undefined;
		if (!value) {
			const { ORPCError } = await import("@orpc/client");
			throw new ORPCError("NOT_FOUND", { message: "Company not found." });
		}
		return value;
	};
	return {
		orpc: {
			directory: {
				key: () => ["directory"],
				companies: options("companies", () => api.companies),
				contacts: options("contacts", () => api.contacts),
				company: options("company", ({ id }) => detail(api.companyDetail, id)),
				contact: options("contact", ({ id }) => detail(api.contactDetail, id)),
			},
			applications: { key: () => ["applications"] },
		},
		client: {
			directory: {
				deleteCompany: api.deleteCompany,
				deleteContact: api.deleteContact,
				deleteAllContacts: api.deleteAll,
				createCompany: api.createCompany,
				createContact: api.createContact,
			},
			boards: { watch: api.watch, unwatch: vi.fn() },
		},
	};
});

const { DirectoryPage } = await import("./page");

const company = (id: string, name: string, more: Partial<Company> = {}): Company =>
	({
		id,
		name,
		normalizedKey: name.toLowerCase(),
		website: null,
		careersUrl: null,
		notes: "",
		sources: [],
		createdAt: new Date("2026-11-01"),
		updatedAt: new Date("2026-11-01"),
		contactCount: 0,
		applicationCount: 0,
		jobs: { watching: [], found: null },
		...more,
	}) as Company;
const person = (id: string, firstName: string, lastName: string, more: Partial<Contact> = {}): Contact =>
	({
		id,
		name: `${firstName} ${lastName}`,
		firstName,
		lastName,
		companyId: null,
		position: "",
		profileLinks: [],
		emails: [],
		phones: [],
		tags: [],
		notes: "",
		relationship: "",
		connectedOn: null,
		lastContactedAt: null,
		lookingForWork: false,
		sources: [],
		lastImportedAt: null,
		...more,
	}) as Contact;

const ARCWELL = company("arcwell", "Arcwell", { contactCount: 1, applicationCount: 1 });
const BLOOM = company("bloom", "Bloom", {
	contactCount: 1,
	jobs: {
		watching: [],
		found: {
			ats: "greenhouse",
			region: "us",
			slug: "bloom",
			url: "https://job-boards.greenhouse.io/bloom",
			jobCount: 12,
		},
	},
} as Partial<Company>);
const NORTHSTAR = company("northstar", "Northstar", { contactCount: 2 });
const ORBIT = company("orbit", "Orbit");
const MAYA = person("maya", "Maya", "Chen", { companyId: "northstar", position: "Recruiter" });
const ZOE = person("zoe", "Zoe", "Ford", { companyId: "northstar", position: "Engineering Manager" });
const LEO = person("leo", "Leo", "Park", { companyId: "arcwell", position: "Staff Engineer" });

function companyDetail(row: Company, contacts: Contact[]) {
	return { company: row, contacts, applications: [] };
}
function contactDetail(row: Contact) {
	const employer = [ARCWELL, BLOOM, NORTHSTAR, ORBIT].find((item) => item.id === row.companyId);
	return {
		contact: row,
		company: employer ? { id: employer.id, name: employer.name } : null,
		employment: [],
		notes: [],
		applications: [],
		interviews: [],
	};
}

function seed() {
	api.companies = [NORTHSTAR, ORBIT, ARCWELL, BLOOM];
	api.contacts = [ZOE, MAYA, LEO];
	api.companyDetail = new Map([
		["arcwell", companyDetail(ARCWELL, [LEO])],
		["bloom", companyDetail(BLOOM, [])],
		["northstar", companyDetail(NORTHSTAR, [MAYA, ZOE])],
		["orbit", companyDetail(ORBIT, [])],
	]);
	api.contactDetail = new Map([MAYA, ZOE, LEO].map((row) => [row.id, contactDetail(row)]));
}

function Harness() {
	const entry = useSyncExternalStore(nav.subscribe, nav.current);
	// Another page of the app, as the router would show it instead of the Directory.
	if (entry.search.elsewhere) return <p>Applications</p>;
	return <DirectoryPage accountId="account-1" {...(entry.search as Search)} />;
}

let queries: QueryClient;
/** Opens the page at `search`, or at a kept history entry (a reload keeps the entry, its key included). */
function mount(search: Search = {}, entry?: ReturnType<typeof nav.current>) {
	if (entry) {
		nav.state.entries = [entry];
		nav.state.index = 0;
	} else nav.reset(search);
	queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	i18n.loadAndActivate({ locale: "en", messages: {} });
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={queries}>
				<ConfirmDialogProvider>
					<Harness />
				</ConfirmDialogProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
}

const at = () => nav.current().search;
const listPane = (name = "Companies") =>
	document.querySelector<HTMLElement>(`[data-design=split] > section[aria-label="${name}"]`) as HTMLElement;
const detailPane = () => document.querySelectorAll<HTMLElement>("[data-design=split] > section")[1] as HTMLElement;
const row = (name: string) => within(listPane(listName())).getByRole("link", { name: new RegExp(`^${name}`) });
const listName = () => (at().tab === "contacts" ? "Contacts" : "Companies");
const shownHeading = async (name: string) =>
	await waitFor(() => {
		const heading = within(detailPane()).getByRole("heading", { level: 2, name });
		expect(heading.closest("[hidden]")).toBeNull();
		return heading;
	});
const visibleHeadings = () =>
	within(detailPane())
		.queryAllByRole("heading", { level: 2 })
		.filter((heading) => heading.hasAttribute("data-detail-heading") && !heading.closest("[hidden]"))
		.map((heading) => heading.textContent);

beforeEach(() => {
	seed();
	api.timeZone = "UTC";
	api.width = 1200;
	api.phone = false;
	api.deleteCompany.mockReset().mockResolvedValue(undefined);
	api.deleteContact.mockReset().mockResolvedValue(undefined);
	api.deleteAll.mockReset().mockResolvedValue(undefined);
	api.watch.mockReset().mockResolvedValue(undefined);
	account.id = "account-1";
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split" ? api.width : 0;
	});
});
// Some tests watch scrollIntoView; each starts from the environment's own.
const originalIntoView = HTMLElement.prototype.scrollIntoView;
afterEach(() => {
	HTMLElement.prototype.scrollIntoView = originalIntoView;
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	sessionStorage.clear();
	localStorage.clear();
});

describe("application dates in Directory", () => {
	const at = new Date("2026-12-20T12:00:00Z");
	const application = { id: "job", role: "Architect", status: "applied", company: "Northstar", at };
	const timeline = () => [...detailPane().querySelectorAll("time")].map((time) => time.closest("li")?.textContent);

	it("orders company applications by the date shown, even if the older one was edited last", async () => {
		api.timeZone = "Pacific/Auckland";
		api.companyDetail.set("northstar", {
			...companyDetail(NORTHSTAR, []),
			applications: [
				application,
				{ ...application, id: "other", role: "Analyst", at: new Date("2026-12-20T11:30:00Z") },
			],
		});
		mount({ tab: "companies", company: "northstar" });
		await shownHeading("Northstar");
		const roles = within(detailPane()).getAllByRole("link", { name: /Architect|Analyst/ });
		expect(roles.map((link) => link.textContent)).toEqual([
			expect.stringContaining("Analyst"),
			expect.stringContaining("Architect"),
		]);
	});

	it("puts a 00:30 Auckland note on Dec 21 ahead of a whole-day Dec 20 application", async () => {
		api.timeZone = "Pacific/Auckland";
		api.contactDetail.set(MAYA.id, {
			...contactDetail(MAYA),
			applications: [application],
			notes: [{ id: "note", at: new Date("2026-12-20T11:30:00Z"), text: "Called back" }],
			interviews: [{ ...application, role: "Engineer", entryId: "round" }],
		});
		mount({ tab: "contacts", contact: MAYA.id });
		await shownHeading("Maya Chen");
		expect(timeline()).toEqual([
			expect.stringMatching(/Dec 21, 2026.*1:00.*Engineer/),
			expect.stringMatching(/Dec 21, 2026.*12:30.*Called back/),
			expect.stringMatching(/Dec 20, 2026.*Architect/),
		]);
	});

	it("orders Pacific times within a day, breaks ties by ID and puts untimed rows last that day", async () => {
		api.timeZone = "America/Los_Angeles";
		api.contactDetail.set(MAYA.id, {
			...contactDetail(MAYA),
			applications: [
				application,
				{ ...application, id: "other", role: "Analyst", at: new Date("2026-12-21T07:30:00Z") },
			],
			notes: [
				{ id: "b", at, text: "Second" },
				{ id: "a", at, text: "First" },
				{ id: "earlier", at: new Date("2026-12-20T07:59:00Z"), text: "Yesterday" },
			],
			interviews: [{ ...application, role: "Engineer", entryId: "round", at: new Date("2026-12-20T08:30:00Z") }],
		});
		mount({ tab: "contacts", contact: MAYA.id });
		await shownHeading("Maya Chen");
		expect(timeline()).toEqual([
			expect.stringMatching(/Dec 20, 2026.*11:30.*Analyst/),
			expect.stringMatching(/Dec 20, 2026.*4:00.*First/),
			expect.stringMatching(/Dec 20, 2026.*4:00.*Second/),
			expect.stringMatching(/Dec 20, 2026.*12:30.*Engineer/),
			expect.stringMatching(/Dec 20, 2026.*Architect/),
			expect.stringMatching(/Dec 19, 2026.*Yesterday/),
		]);
	});

	it("keeps a picked day in company details but reads a real move in the account zone", async () => {
		api.timeZone = "Pacific/Auckland";
		api.companyDetail.set("northstar", {
			...companyDetail(NORTHSTAR, []),
			applications: [
				application,
				{ ...application, id: "other", role: "Analyst", at: new Date("2026-12-20T12:01:00Z") },
			],
		});
		mount({ tab: "companies", company: "northstar" });
		await shownHeading("Northstar");
		expect(within(detailPane()).getByRole("link", { name: /Architect/ }).textContent).toContain("Dec 20");
		expect(within(detailPane()).getByRole("link", { name: /Analyst/ }).textContent).toContain("Dec 21");
	});

	it("keeps the application day on the contact timeline while notes and interviews keep their local time", async () => {
		api.timeZone = "Pacific/Auckland";
		api.contactDetail.set(MAYA.id, {
			...contactDetail(MAYA),
			applications: [application],
			notes: [{ id: "note", at, text: "Called back" }],
			interviews: [{ ...application, role: "Engineer", entryId: "round" }],
		});
		mount({ tab: "contacts", contact: MAYA.id });
		await shownHeading("Maya Chen");
		const stamp = (text: string) =>
			within(detailPane()).getByText(text).closest("li")?.querySelector("time")?.textContent;
		expect(stamp("Architect")).toBe("Dec 20, 2026");
		expect(stamp("Called back")).toMatch(/Dec 21, 2026.*1:00/);
		expect(stamp("Engineer")).toMatch(/Dec 21, 2026.*1:00/);
	});
});

describe("both panes", () => {
	it("selects the first company on a cold visit and updates the details for each company chosen, with search, letters, Jobs and Watch still in use", async () => {
		mount();
		await shownHeading("Arcwell");
		expect(at()).toEqual({ tab: "companies", company: "arcwell" });
		// The first row was selected for the reader: the entry was replaced, not added.
		expect(nav.state.entries).toHaveLength(1);
		expect(row("Arcwell").getAttribute("aria-current")).toBe("true");

		fireEvent.click(row("Bloom"));
		await shownHeading("Bloom");
		expect(row("Bloom").getAttribute("aria-current")).toBe("true");
		expect(row("Arcwell").getAttribute("aria-current")).toBeNull();
		fireEvent.click(row("Northstar"));
		await shownHeading("Northstar");
		expect(visibleHeadings()).toEqual(["Northstar"]);
		expect(nav.state.entries.map((entry) => entry.search.company)).toEqual(["arcwell", "bloom", "northstar"]);

		// The list beside the details: letter groups, the jump rail, Jobs and Watch.
		const list = within(listPane());
		expect(list.getByRole("heading", { name: /^B/ })).toBeTruthy();
		expect(list.getByRole("navigation", { name: "Jump to a letter" })).toBeTruthy();
		expect(list.getByRole("link", { name: "Jobs ↗" }).getAttribute("href")).toBe(
			"https://job-boards.greenhouse.io/bloom",
		);
		fireEvent.click(list.getByRole("checkbox", { name: "Watch Bloom" }));
		await waitFor(() => expect(api.watch).toHaveBeenCalledWith(expect.objectContaining({ companyId: "bloom" })));
		// Watch doesn't open the company: Northstar stays.
		expect(at().company).toBe("northstar");
		expect(visibleHeadings()).toEqual(["Northstar"]);

		fireEvent.change(list.getByRole("searchbox", { name: "Search companies" }), { target: { value: "or" } });
		expect(list.queryByRole("link", { name: /^Bloom/ })).toBeNull();
		expect(list.getByRole("link", { name: /^Orbit/ })).toBeTruthy();
		expect(visibleHeadings()).toEqual(["Northstar"]);
	});

	it("moves to the first remaining company when the search hides the selected one, and clears the details when nothing matches", async () => {
		mount({ tab: "companies", company: "bloom" });
		await shownHeading("Bloom");
		const search = within(listPane()).getByRole("searchbox", { name: "Search companies" });
		fireEvent.change(search, { target: { value: "r" } });
		// Arcwell, Northstar, Orbit remain, A to Z.
		await shownHeading("Arcwell");
		expect(at().company).toBe("arcwell");
		expect(visibleHeadings()).toEqual(["Arcwell"]);

		fireEvent.change(search, { target: { value: "zzz" } });
		await waitFor(() => expect(at().company).toBeUndefined());
		expect(visibleHeadings()).toEqual([]);
		expect(within(detailPane()).getByText("Select a company")).toBeTruthy();
		expect(
			within(listPane()).getByText("No companies found. Add a company or track an application to get started."),
		).toBeTruthy();
		expect(screen.getByRole("region", { name: "Select a company" })).toBe(detailPane());

		// Clearing the search comes back to the company shown last.
		fireEvent.change(search, { target: { value: "" } });
		await shownHeading("Arcwell");
	});

	it("deletes to the next company, then the previous one, never leaving the deleted details behind", async () => {
		mount({ tab: "companies", company: "bloom" });
		await shownHeading("Bloom");
		const remove = async (id: string) => {
			api.companies = (api.companies as Company[]).filter((item) => item.id !== id);
			fireEvent.click(within(detailPane()).getByRole("button", { name: "Delete company" }));
			const dialog = await screen.findByRole("alertdialog");
			await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Delete company" })));
		};
		await remove("bloom");
		expect(api.deleteCompany).toHaveBeenCalledWith({ id: "bloom" });
		await shownHeading("Northstar");
		expect(visibleHeadings()).toEqual(["Northstar"]);
		expect(at().company).toBe("northstar");

		fireEvent.click(row("Orbit"));
		await shownHeading("Orbit");
		await remove("orbit");
		// Orbit was last: the one before it.
		await shownHeading("Northstar");
		expect(visibleHeadings()).toEqual(["Northstar"]);
		await waitFor(() => expect(within(listPane()).queryByRole("link", { name: /^Orbit/ })).toBeNull());
	});

	it("clears the details when the only company a search shows is deleted, even before the list refreshes", async () => {
		mount({ tab: "companies", company: "bloom" });
		await shownHeading("Bloom");
		fireEvent.change(within(listPane()).getByRole("searchbox", { name: "Search companies" }), {
			target: { value: "bloom" },
		});
		// The list's refresh still has Bloom: the deleted record must not come back meanwhile.
		fireEvent.click(within(detailPane()).getByRole("button", { name: "Delete company" }));
		const dialog = await screen.findByRole("alertdialog");
		await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Delete company" })));
		await waitFor(() => expect(within(detailPane()).getByText("Select a company")).toBeTruthy());
		expect(at()).toEqual({ tab: "companies" });
		expect(visibleHeadings()).toEqual([]);
		expect(within(listPane()).queryByRole("link", { name: /^Bloom/ })).toBeTruthy();
		await act(() => queries.invalidateQueries({ queryKey: ["directory"] }));
		expect(at()).toEqual({ tab: "companies" });
		expect(visibleHeadings()).toEqual([]);
	});

	it("moves on when the selected company goes in a refresh, and keeps the selection through a rename that re-sorts it", async () => {
		mount({ tab: "companies", company: "bloom" });
		await shownHeading("Bloom");
		await waitFor(() => expect(row("Bloom")).toBeTruthy());
		api.companies = [NORTHSTAR, ORBIT, ARCWELL, { ...BLOOM, name: "Zephyr Bloom" }];
		api.companyDetail.set("bloom", companyDetail({ ...BLOOM, name: "Zephyr Bloom" }, []));
		await act(() => queries.invalidateQueries({ queryKey: ["directory"] }));
		await shownHeading("Zephyr Bloom");
		expect(row("Zephyr Bloom").getAttribute("aria-current")).toBe("true");
		const names = within(listPane())
			.getAllByRole("link")
			.map((link) => link.textContent)
			.filter((text) => text && !text.includes("Jobs"));
		expect(names).toEqual(["Arcwell", "Northstar", "Orbit", "Zephyr Bloom"]);

		// Deleted elsewhere: the next row, else the previous one (Orbit, before the last row).
		api.companies = [NORTHSTAR, ORBIT, ARCWELL];
		await act(() => queries.invalidateQueries({ queryKey: ["directory"] }));
		await shownHeading("Orbit");
		expect(at().company).toBe("orbit");
	});

	it("uses the existing dialogs to add and edit", async () => {
		mount({ tab: "companies", company: "northstar" });
		await shownHeading("Northstar");
		fireEvent.click(screen.getByRole("button", { name: "Add company" }));
		expect(await screen.findByRole("dialog", { name: "Add company" })).toBeTruthy();
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

		fireEvent.click(within(detailPane()).getByRole("button", { name: "Edit company" }));
		const dialog = await screen.findByRole("dialog", { name: "Edit company" });
		expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Northstar");
	});

	it("opens a contact just added, though the search would hide them", async () => {
		const nora = person("nora", "Nora", "Quist");
		api.createContact.mockImplementation(async () => {
			api.contacts = [...api.contacts, nora];
			api.contactDetail.set("nora", contactDetail(nora));
			return nora;
		});
		mount({ tab: "contacts", contact: "maya" });
		await shownHeading("Maya Chen");
		fireEvent.change(screen.getByRole("searchbox", { name: "Search contacts" }), { target: { value: "maya" } });
		await waitFor(() => expect(within(listPane("Contacts")).queryByRole("link", { name: /^Leo/ })).toBeNull());

		fireEvent.click(screen.getByRole("button", { name: "Add contact" }));
		const dialog = await screen.findByRole("dialog", { name: "Add contact" });
		fireEvent.change(within(dialog).getByRole("textbox", { name: "First name" }), { target: { value: "Nora" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

		await shownHeading("Nora Quist");
		expect(at().contact).toBe("nora");
		expect(row("Nora")).toBeTruthy();
		expect(row("Leo")).toBeTruthy();
	});

	it("opens a company just added", async () => {
		const verdant = company("verdant", "Verdant");
		api.createCompany.mockImplementation(async () => {
			api.companies = [...api.companies, verdant];
			api.companyDetail.set("verdant", companyDetail(verdant, []));
			return verdant;
		});
		mount({ tab: "companies", company: "northstar" });
		await shownHeading("Northstar");
		fireEvent.click(screen.getByRole("button", { name: "Add company" }));
		const dialog = await screen.findByRole("dialog", { name: "Add company" });
		fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Verdant" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		await shownHeading("Verdant");
		expect(at().company).toBe("verdant");
	});

	it("puts search and the account in its own header, so a phone's title sits where the other pages have it", async () => {
		api.phone = true;
		mount({ tab: "companies" });
		const header = (await screen.findByRole("heading", { level: 1, name: "Directory" })).closest("header");
		const actions = header?.querySelector<HTMLElement>("[data-phone-header-actions=page]");
		expect(actions).toBeTruthy();
		expect(within(actions as HTMLElement).getByRole("button", { name: "Add company" })).toBeTruthy();
	});

	it("keeps an invalid direct link's missing-record handling, with Try again and the list beside it", async () => {
		mount({ tab: "contacts", contact: "nobody" });
		expect(await within(detailPane()).findByText("Could not load the directory.")).toBeTruthy();
		expect(within(detailPane()).getByRole("button", { name: "Try again" })).toBeTruthy();
		await waitFor(() => expect(row("Maya")).toBeTruthy());
		expect(at().contact).toBe("nobody");
		expect(listPane("Contacts").querySelector("[aria-current]")).toBeNull();
		fireEvent.click(row("Leo"));
		await shownHeading("Leo Park");
	});
});

describe("links between records", () => {
	it("opens a linked contact at their position, clears a contacts search that hides them, and Back restores the company and its list", async () => {
		// Each tab keeps its own search for this browser tab.
		sessionStorage.setItem(
			"directory-split:account-1:contacts",
			JSON.stringify({ id: "leo", search: "park", listTop: 0, pageTop: 0, auto: [] }),
		);
		mount({ tab: "companies" });
		await shownHeading("Arcwell");
		const search = within(listPane()).getByRole("searchbox", { name: "Search companies" });
		fireEvent.change(search, { target: { value: "o" } });
		fireEvent.click(row("Northstar"));
		await shownHeading("Northstar");
		listPane().scrollTop = 120;
		fireEvent.scroll(listPane());

		fireEvent.click(within(detailPane()).getByRole("link", { name: "Maya Chen" }));
		await shownHeading("Maya Chen");
		expect(at()).toEqual({ tab: "contacts", contact: "maya" });
		expect(screen.getByRole("tab", { name: "Contacts" }).getAttribute("aria-selected")).toBe("true");
		expect(within(detailPane()).getByText("Recruiter")).toBeTruthy();
		// "park" hid Maya: the link wins over the contacts search, and only that one.
		const contacts = within(listPane("Contacts")).getByRole("searchbox", { name: "Search contacts" });
		await waitFor(() => expect((contacts as HTMLInputElement).value).toBe(""));
		expect(row("Maya").getAttribute("aria-current")).toBe("true");

		act(() => nav.back());
		await shownHeading("Northstar");
		expect(at()).toEqual({ tab: "companies", company: "northstar" });
		const back = within(listPane()).getByRole("searchbox", { name: "Search companies" }) as HTMLInputElement;
		expect(back.value).toBe("o");
		expect(listPane().scrollTop).toBe(120);
		expect(row("Northstar").getAttribute("aria-current")).toBe("true");

		// And the contact's company link selects the Companies tab with that company.
		act(() => void nav.go({ tab: "contacts", contact: "leo" }));
		await shownHeading("Leo Park");
		fireEvent.click(within(detailPane()).getByRole("link", { name: "Arcwell" }));
		await shownHeading("Arcwell");
		expect(at()).toEqual({ tab: "companies", company: "arcwell" });
	});
});

describe("compact rows", () => {
	it("keeps the search at the top of the list pane, and gives each contact's employer its own link to the company", async () => {
		mount({ tab: "contacts", contact: "zoe" });
		await shownHeading("Zoe Ford");
		const search = within(listPane("Contacts")).getByRole("searchbox", { name: "Search contacts" });
		// Pinned to the pane's top, above the sticky letters, so it stays in view while the rows scroll.
		const bar = search.closest(".sticky") as HTMLElement;
		expect(bar.className).toContain("top-0");
		expect(listPane("Contacts").querySelector("h3")?.className).toContain("top-14");

		const maya = row("Maya").closest("li") as HTMLElement;
		const employer = within(maya).getByRole("link", { name: "Northstar" });
		expect(employer).not.toBe(row("Maya"));
		expect(employer.hasAttribute("data-directory-row")).toBe(false);
		fireEvent.click(employer);
		await shownHeading("Northstar");
		expect(at()).toEqual({ tab: "companies", company: "northstar" });
		// The arrows step over it: Maya's row link and Zoe's are next to each other.
		act(() => nav.back());
		await shownHeading("Zoe Ford");
		row("Maya").focus();
		fireEvent.keyDown(row("Maya"), { key: "ArrowDown" });
		expect(document.activeElement).toBe(row("Zoe"));
	});
});

describe("keys", () => {
	it("steps with the arrows in the list only, opens with Enter, returns with Esc, and ignores Esc in a field", async () => {
		mount({ tab: "contacts" });
		await shownHeading("Maya Chen");
		row("Maya").focus();
		fireEvent.keyDown(row("Maya"), { key: "ArrowDown" });
		await shownHeading("Zoe Ford");
		expect(document.activeElement).toBe(row("Zoe"));
		// Stepping replaces the entry; it doesn't add one per row.
		expect(nav.state.entries).toHaveLength(1);
		fireEvent.keyDown(row("Zoe"), { key: "ArrowUp" });
		await shownHeading("Maya Chen");

		fireEvent.keyDown(row("Maya"), { key: "Enter" });
		const opened = await shownHeading("Maya Chen");
		expect(document.activeElement).toBe(opened);
		// Arrows in the details don't move the list.
		fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
		expect(at().contact).toBe("maya");

		const note = within(detailPane()).getByRole("textbox", { name: "Add a note" });
		note.focus();
		fireEvent.keyDown(note, { key: "Escape" });
		expect(document.activeElement).toBe(note);
		(await shownHeading("Maya Chen")).focus();
		fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
		expect(document.activeElement).toBe(row("Maya"));
	});

	it("keeps an unsaved note when another contact is chosen", async () => {
		mount({ tab: "contacts", contact: "maya" });
		await shownHeading("Maya Chen");
		const note = within(detailPane()).getByRole("textbox", { name: "Add a note" });
		fireEvent.input(note, { target: { value: "Ask about the platform team" } });
		fireEvent.change(note, { target: { value: "Ask about the platform team" } });
		fireEvent.click(row("Zoe"));
		await shownHeading("Zoe Ford");
		fireEvent.click(row("Maya"));
		await shownHeading("Maya Chen");
		const kept = within(detailPane())
			.getAllByRole("textbox", { name: "Add a note", hidden: true })
			.find((field) => !field.closest("[hidden]")) as HTMLTextAreaElement;
		expect(kept.value).toBe("Ask about the platform team");
	});

	it("lets go of a record's hidden details once nothing typed in them is left", async () => {
		mount({ tab: "contacts", contact: "maya" });
		await shownHeading("Maya Chen");
		const note = within(detailPane()).getByRole("textbox", { name: "Add a note" });
		fireEvent.input(note, { target: { value: "Draft" } });
		fireEvent.change(note, { target: { value: "" } });
		fireEvent.click(row("Zoe"));
		await shownHeading("Zoe Ford");
		expect(
			[...document.querySelectorAll("[data-split-detail]")].map((panel) => panel.getAttribute("data-split-detail")),
		).toEqual(["zoe"]);
	});

	it("remembers the pane width per account in this browser", async () => {
		mount({ tab: "contacts" });
		await shownHeading("Maya Chen");
		const separator = screen.getByRole("separator", { name: "Resize panes" });
		fireEvent.keyDown(separator, { key: "ArrowRight" });
		expect(localStorage.getItem("directory-split-width:account-1")).toBe("39");
	});
});

describe("one pane", () => {
	beforeEach(() => {
		api.width = 400;
		api.phone = true;
	});

	it("opens a direct link's details, with Back to the list", async () => {
		mount({ tab: "contacts", contact: "zoe" });
		await shownHeading("Zoe Ford");
		expect(listPane("Contacts").hidden).toBe(true);
		expect(within(detailPane()).getByText("Engineering Manager")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Back to contacts" }));
		await waitFor(() => expect(listPane("Contacts").hidden).toBe(false));
		expect(at()).toEqual({ tab: "contacts" });
		expect(document.activeElement).toBe(row("Zoe"));
	});

	it("shows the list with no selection, opens a row's details at their heading, and Back returns to the same place in the list with the row focused", async () => {
		const scrollTo = vi.fn();
		vi.stubGlobal("scrollTo", scrollTo);
		mount({ tab: "companies" });
		await waitFor(() => expect(row("Northstar")).toBeTruthy());
		expect(at()).toEqual({ tab: "companies" });
		expect(detailPane().hidden).toBe(true);
		Object.defineProperty(window, "scrollY", { value: 640, configurable: true });

		fireEvent.click(row("Northstar"));
		const opened = await shownHeading("Northstar");
		expect(document.activeElement).toBe(opened);
		expect(listPane().hidden).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Back to companies" }));
		await waitFor(() => expect(listPane().hidden).toBe(false));
		// Back went back in history (no new entry), to the list where it was, with the row focused.
		expect(nav.state.index).toBe(0);
		expect(scrollTo).toHaveBeenLastCalledWith(0, 640);
		expect(document.activeElement).toBe(row("Northstar"));

		// Esc does the same from the details.
		fireEvent.click(row("Orbit"));
		const heading = await shownHeading("Orbit");
		fireEvent.keyDown(heading, { key: "Escape" });
		await waitFor(() => expect(listPane().hidden).toBe(false));
		expect(document.activeElement).toBe(row("Orbit"));
	});

	it("shows the list, not the details, for a company selected beside the list before the window narrowed", async () => {
		api.width = 1200;
		api.phone = false;
		const first = mount({ tab: "companies" });
		await shownHeading("Arcwell");
		const selected = nav.current();
		first.unmount();
		api.width = 400;
		api.phone = true;
		mount({}, selected);
		await waitFor(() => expect(row("Arcwell")).toBeTruthy());
		expect(listPane().hidden).toBe(false);
		expect(detailPane().hidden).toBe(true);
		// Chosen on the phone, the same company opens.
		fireEvent.click(row("Arcwell"));
		await shownHeading("Arcwell");
		expect(listPane().hidden).toBe(true);
		// That tap added no entry, so Back stays in the Directory: the list, with no record named.
		const entries = nav.state.entries.length;
		fireEvent.click(screen.getByRole("button", { name: "Back to companies" }));
		await waitFor(() => expect(listPane().hidden).toBe(false));
		expect(at()).toEqual({ tab: "companies" });
		expect(nav.state.entries.length).toBe(entries + 1);
	});
});

describe("one pane, between tabs", () => {
	// A page laid out like a phone's: each row 60px tall from 200px down the page, scrolled by window.scrollY.
	let scrolled = 0;
	let rowsFrom = 200;
	const scrollTo = vi.fn((_x: number, y: number) => {
		scrolled = y;
	});
	beforeEach(() => {
		api.width = 400;
		api.phone = true;
		scrolled = 0;
		rowsFrom = 200;
		nav.state.moved = () => {
			scrolled = 0;
		};
		nav.state.reset = () => {
			scrolled = 0;
		};
		scrollTo.mockClear();
		vi.stubGlobal("scrollTo", scrollTo);
		Object.defineProperty(window, "scrollY", { get: () => scrolled, configurable: true });
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const rows = [...document.querySelectorAll("li")].filter((li) => li.querySelector("[data-directory-row]"));
			const index = rows.indexOf(this as HTMLLIElement);
			const top = index < 0 ? 0 : rowsFrom + index * 60 - scrolled;
			return {
				top,
				bottom: index < 0 ? 0 : top + 60,
				left: 0,
				right: 400,
				width: 400,
				height: 60,
				x: 0,
				y: top,
			} as DOMRect;
		});
	});
	afterEach(() => {
		nav.state.moved = () => {};
		nav.state.reset = () => {};
	});
	const tab = (name: "Companies" | "Contacts") => fireEvent.click(screen.getByRole("tab", { name }));
	const listShown = async (name: string) => await waitFor(() => expect(row(name)).toBeTruthy());

	it("brings each tab's list back where it was, with its search, when switching tabs both ways", async () => {
		mount({ tab: "companies" });
		await listShown("Arcwell");
		fireEvent.change(within(listPane()).getByRole("searchbox", { name: "Search companies" }), {
			target: { value: "o" },
		});
		scrolled = 85;
		tab("Contacts");
		await listShown("Maya");
		expect(at()).toEqual({ tab: "contacts" });
		// Contacts had no place yet: its list starts at the top, not at the Companies offset.
		expect(scrolled).toBe(0);
		scrolled = 130;
		tab("Companies");
		await listShown("Northstar");
		expect(scrolled).toBe(85);
		expect((within(listPane()).getByRole("searchbox", { name: "Search companies" }) as HTMLInputElement).value).toBe(
			"o",
		);
		tab("Contacts");
		await listShown("Maya");
		expect(scrolled).toBe(130);
	});

	it("brings the list back after a trip to another page, and follows its first row when rows above it went", async () => {
		mount({ tab: "companies" });
		await listShown("Orbit");
		// Arcwell 200, Bloom 260, Northstar 320, Orbit 380: at 270 the first row in view is Bloom, 10px above the top.
		scrolled = 270;
		act(() => void nav.go({ elsewhere: "applications" }));
		expect(screen.getByText("Applications")).toBeTruthy();
		// Away, Arcwell went: Bloom is the first row now, so the list comes back to it, not to the old offset.
		api.companies = (api.companies as Company[]).filter((item) => item.id !== "arcwell");
		await act(() => queries.invalidateQueries({ queryKey: ["directory"] }));
		scrolled = 0;
		act(() => void nav.go({ tab: "companies" }));
		await listShown("Orbit");
		// The cached list shows first; the fresh one drops Arcwell, and the list stays on Bloom.
		await waitFor(() => expect(within(listPane()).queryByRole("link", { name: /^Arcwell/ })).toBeNull());
		expect(scrolled).toBe(210);
		expect(row("Bloom").closest("li")?.getBoundingClientRect().top).toBe(-10);
	});

	it("brings the list back after a trip to another page, after the router puts the page at its top", async () => {
		mount({ tab: "companies" });
		await listShown("Orbit");
		scrolled = 85;
		act(() => void nav.go({ elsewhere: "applications" }));
		expect(scrolled).toBe(0);
		await act(async () => void nav.go({ tab: "companies" }));
		await listShown("Orbit");
		await waitFor(() => expect(scrolled).toBe(85));
	});

	it("starts a tab with no place at the top, and keeps the place from before a detail was opened when the tab is left from it", async () => {
		mount({ tab: "contacts" });
		await listShown("Maya");
		expect(scrolled).toBe(0);
		scrolled = 60;
		fireEvent.click(row("Zoe"));
		await shownHeading("Zoe Ford");
		scrolled = 0;
		// Leaving from Zoe's details: Contacts keeps the list's place from the tap.
		tab("Companies");
		await listShown("Arcwell");
		tab("Contacts");
		await listShown("Zoe");
		expect(scrolled).toBe(60);
	});

	it("comes back to the top of a page left at its top, wherever its first row now sits", async () => {
		mount({ tab: "companies" });
		await listShown("Arcwell");
		tab("Contacts");
		await listShown("Maya");
		// Turned sideways, the header takes more room: the rows start lower.
		rowsFrom = 248;
		tab("Companies");
		await listShown("Arcwell");
		expect(scrolled).toBe(0);
	});

	it("writes nothing back after sign-out, when the page it leaves closes the Directory", async () => {
		mount({ tab: "contacts" });
		await listShown("Maya");
		fireEvent.change(within(listPane("Contacts")).getByRole("searchbox", { name: "Search contacts" }), {
			target: { value: "park" },
		});
		scrolled = 60;
		// Sign-out clears the account and its Directory memory, then leaves the page.
		account.id = null;
		sessionStorage.clear();
		act(() => void nav.go({ elsewhere: "signed-out" }));
		act(() => void window.dispatchEvent(new Event("pagehide")));
		expect(sessionStorage.getItem("directory-split:account-1:contacts")).toBeNull();
	});

	it("lets the list go from its kept place once the search changes", async () => {
		sessionStorage.setItem(
			"directory-split:account-1:companies",
			JSON.stringify({
				id: null,
				search: "",
				listTop: 0,
				pageTop: 380,
				anchor: "orbit",
				anchorTop: 0,
				auto: [],
			}),
		);
		mount({ tab: "companies" });
		await listShown("Orbit");
		// Orbit sits 380px down the page: the list comes back with it at the top.
		expect(scrolled).toBe(380);
		scrolled = 0;
		fireEvent.change(within(listPane()).getByRole("searchbox", { name: "Search companies" }), {
			target: { value: "n" },
		});
		await waitFor(() => expect(within(listPane()).queryByRole("link", { name: /^Bloom/ })).toBeNull());
		expect(scrolled).toBe(0);
	});

	it("keeps a row's place for a record opened from the list, after a link away and Back, and after a reload", async () => {
		mount({ tab: "contacts" });
		await listShown("Zoe");
		scrolled = 60;
		fireEvent.click(row("Zoe"));
		await shownHeading("Zoe Ford");
		// To Zoe's company and back: the Contacts tab mounts again on her details.
		fireEvent.click(within(detailPane()).getByRole("link", { name: "Northstar" }));
		await shownHeading("Northstar");
		act(() => nav.back());
		await shownHeading("Zoe Ford");
		fireEvent.click(screen.getByRole("button", { name: "Back to contacts" }));
		await waitFor(() => expect(listPane("Contacts").hidden).toBe(false));
		await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
		expect(scrolled).toBe(60);
		expect(document.activeElement).toBe(row("Zoe"));
		// Again from a reload on her details.
		scrolled = 60;
		fireEvent.click(row("Zoe"));
		await shownHeading("Zoe Ford");
		const entry = nav.current();
		cleanup();
		scrolled = 0;
		mount({}, entry);
		await shownHeading("Zoe Ford");
		fireEvent.click(screen.getByRole("button", { name: "Back to contacts" }));
		await waitFor(() => expect(listPane("Contacts").hidden).toBe(false));
		await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
		expect(scrolled).toBe(60);
	});

	it("brings a linked record's row into view on Back to the list, not an older place of the list", async () => {
		const intoView = vi.fn();
		HTMLElement.prototype.scrollIntoView = intoView;
		sessionStorage.setItem(
			"directory-split:account-1:contacts",
			// Zoe was the record shown last, but not opened from the list now: the link opens her.
			JSON.stringify({
				id: "zoe",
				search: "",
				listTop: 0,
				pageTop: 400,
				anchor: "leo",
				anchorTop: 0,
				opened: null,
				auto: [],
			}),
		);
		// A contact link pasted into the tab: its details open first.
		mount({ tab: "contacts", contact: "zoe" });
		await shownHeading("Zoe Ford");
		fireEvent.click(screen.getByRole("button", { name: "Back to contacts" }));
		await waitFor(() => expect(listPane("Contacts").hidden).toBe(false));
		await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
		expect(document.activeElement).toBe(row("Zoe"));
		expect(intoView).toHaveBeenLastCalledWith({ block: "center" });
		expect(intoView.mock.contexts.at(-1)).toBe(row("Zoe").closest("li"));
		// Not Leo's old place: the list stays where Zoe's row is.
		expect(scrolled).toBe(0);
	});

	it("keeps the place through a reload", async () => {
		mount({ tab: "contacts" });
		await listShown("Maya");
		scrolled = 60;
		act(() => void window.dispatchEvent(new Event("pagehide")));
		expect(JSON.parse(sessionStorage.getItem("directory-split:account-1:contacts") ?? "{}")).toMatchObject({
			pageTop: 60,
			anchor: "maya",
			anchorTop: 140,
		});
	});
});

describe("both panes, between tabs", () => {
	it("brings the list pane back to where it was scrolled when switching tabs", async () => {
		mount({ tab: "companies", company: "orbit" });
		await shownHeading("Orbit");
		listPane().scrollTop = 140;
		fireEvent.scroll(listPane());
		fireEvent.click(screen.getByRole("tab", { name: "Contacts" }));
		await shownHeading("Maya Chen");
		fireEvent.click(screen.getByRole("tab", { name: "Companies" }));
		await shownHeading("Orbit");
		expect(listPane().scrollTop).toBe(140);
	});
});

describe("deleted records and history", () => {
	const deleteShown = async (what: "company" | "contact") => {
		fireEvent.click(within(detailPane()).getByRole("button", { name: `Delete ${what}` }));
		const dialog = await screen.findByRole("alertdialog");
		await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: `Delete ${what}` })));
	};
	const missing = async () =>
		await waitFor(() => expect(within(detailPane()).getByText("Could not load the directory.")).toBeTruthy());

	it("never brings a deleted company's details back with Back, though they were cached", async () => {
		mount({ tab: "companies", company: "arcwell" });
		await shownHeading("Arcwell");
		fireEvent.click(row("Bloom"));
		await shownHeading("Bloom");
		fireEvent.click(row("Arcwell"));
		await shownHeading("Arcwell");
		api.companies = (api.companies as Company[]).filter((item) => item.id !== "arcwell");
		api.companyDetail.delete("arcwell");
		await deleteShown("company");
		await waitFor(() => expect(at().company).not.toBe("arcwell"));
		api.detailCalls.clear();
		// The app's queries retry three times; a record that isn't there is asked for once.
		queries.setDefaultOptions({ queries: { retry: 3, retryDelay: 0 } });
		act(() => nav.back());
		act(() => nav.back());
		expect(at()).toEqual({ tab: "companies", company: "arcwell" });
		await missing();
		expect(api.detailCalls.get("arcwell")).toBe(1);
		expect(visibleHeadings()).toEqual([]);
		expect(within(detailPane()).queryByRole("button", { name: "Edit company" })).toBeNull();
		expect(within(detailPane()).getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("never brings a deleted contact's details back with Back, though they were cached", async () => {
		mount({ tab: "contacts", contact: "leo" });
		await shownHeading("Leo Park");
		fireEvent.click(row("Maya"));
		await shownHeading("Maya Chen");
		fireEvent.click(row("Leo"));
		await shownHeading("Leo Park");
		api.contacts = (api.contacts as Contact[]).filter((item) => item.id !== "leo");
		api.contactDetail.delete("leo");
		await deleteShown("contact");
		await waitFor(() => expect(at().contact).not.toBe("leo"));
		act(() => nav.back());
		act(() => nav.back());
		expect(at()).toEqual({ tab: "contacts", contact: "leo" });
		await missing();
		expect(visibleHeadings()).toEqual([]);
		expect(within(detailPane()).queryByRole("button", { name: "Edit contact" })).toBeNull();
	});

	it("drops cached details once a fetch says the record is gone", async () => {
		mount({ tab: "companies", company: "bloom" });
		await shownHeading("Bloom");
		fireEvent.click(row("Orbit"));
		await shownHeading("Orbit");
		// Bloom goes (say, in another tab) while this tab still has its details cached and its row in the list; the
		// details are fetched again on the way back (here at once; in the app once they're a minute old or refreshed).
		api.companyDetail.delete("bloom");
		act(() => nav.back());
		expect(at().company).toBe("bloom");
		await missing();
		expect(visibleHeadings()).toEqual([]);
	});
});

describe("Delete all contacts and history", () => {
	it("never brings a contact's details back with Back after Delete all contacts", async () => {
		mount({ tab: "contacts", contact: "leo" });
		await shownHeading("Leo Park");
		fireEvent.click(row("Maya"));
		await shownHeading("Maya Chen");
		api.contacts = [];
		api.contactDetail.clear();
		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Delete all contacts" }));
		const dialog = await screen.findByRole("alertdialog");
		await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Delete all contacts" })));
		await waitFor(() => expect(api.deleteAll).toHaveBeenCalled());
		act(() => nav.back());
		expect(at()).toEqual({ tab: "contacts", contact: "leo" });
		expect(visibleHeadings()).toEqual([]);
		await waitFor(() => expect(within(detailPane()).getByText("Could not load the directory.")).toBeTruthy());
		expect(within(detailPane()).queryByRole("button", { name: "Edit contact" })).toBeNull();
	});
});

describe("router scroll restoration", () => {
	beforeEach(() => {
		nav.state.modelScroll = true;
		nav.state.scrolls.clear();
	});
	afterEach(() => {
		nav.state.modelScroll = false;
	});
	const settle = async () => await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

	it("keeps each tab's list pane its own across links between records, Back and Forward, with the selected row in view", async () => {
		const intoView = vi.fn();
		HTMLElement.prototype.scrollIntoView = intoView;
		mount({ tab: "companies", company: "northstar" });
		await shownHeading("Northstar");
		listPane().scrollTop = 300;
		fireEvent.scroll(listPane());
		const link = () => within(detailPane()).getByRole("link", { name: "Maya Chen" });
		fireEvent.click(link());
		await shownHeading("Maya Chen");
		await settle();
		// The Companies pane's 300px is the Companies pane's: the Contacts pane opens at its own place.
		expect(listPane("Contacts").scrollTop).toBe(0);
		expect(intoView.mock.contexts.at(-1)).toBe(row("Maya").closest("li"));
		fireEvent.click(within(detailPane()).getByRole("link", { name: "Northstar" }));
		await shownHeading("Northstar");
		await settle();
		expect(listPane().scrollTop).toBe(300);
		fireEvent.click(link());
		await shownHeading("Maya Chen");
		await settle();
		expect(listPane("Contacts").scrollTop).toBe(0);
		act(() => nav.back());
		await shownHeading("Northstar");
		await settle();
		expect(listPane().scrollTop).toBe(300);
		expect(intoView.mock.contexts.at(-1)).toBe(row("Northstar").closest("li"));
		act(() => nav.forward());
		await shownHeading("Maya Chen");
		await settle();
		expect(listPane("Contacts").scrollTop).toBe(0);
		// Each pane and each record's details carry their own name for the router.
		expect(listPane("Contacts").getAttribute("data-scroll-restoration-id")).toBe("directory-contacts-list");
		expect(detailPane().getAttribute("data-scroll-restoration-id")).toBe("directory-contacts-detail-maya");
	});
});
