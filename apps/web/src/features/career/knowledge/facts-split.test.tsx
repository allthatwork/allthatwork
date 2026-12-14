// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
	data: {} as Record<string, unknown>,
	updateFact: vi.fn(),
	correctFact: vi.fn(),
	clientUpdateFact: vi.fn(),
	flash: vi.fn(),
	undo: [] as { commit?: () => unknown; hide?: () => void }[],
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({
			queryKey: [name],
			queryFn: async () => api.data[name] ?? [],
			retry: false,
		}),
		mutationOptions: () => ({
			mutationFn: (input: unknown) =>
				name === "correctFact" ? api.correctFact(input) : name === "updateFact" ? api.updateFact(input) : undefined,
		}),
	});
	return {
		orpc: {
			documents: { list: endpoint("documents") },
			career: Object.fromEntries(
				[
					"facts",
					"forgottenFacts",
					"stories",
					"profile",
					"updateProfile",
					"saveFact",
					"updateFact",
					"factGroups",
					"correctFact",
				].map((name) => [name, endpoint(name)]),
			),
		},
		client: { career: { updateFact: api.clientUpdateFact, forgetFact: vi.fn() } },
		prepareRpc: vi.fn(),
	};
});
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { id: "facts-test-user" } } }),
	createLink: (component: unknown) => component,
	useRouter: () => ({ state: { location: { pathname: "/test" } } }),
	Link: ({ children }: { children: ReactNode }) => <a href="#test-link">{children}</a>,
}));
vi.mock("../shared", () => ({
	useCareerTime: () => ({
		locale: "en-US",
		timeZone: "UTC",
		// The stored date itself, so the tests can tell which date a line shows.
		date: (value: Date | string) => new Date(value).toISOString().slice(0, 10),
		when: (value: Date | string) => new Date(value).toISOString().slice(0, 10),
	}),
	flash: api.flash,
	withUndo: (options: { commit: () => unknown }) => api.undo.push(options),
	withQueryUndo: (options: { hide: () => void }) => {
		options.hide();
		api.undo.push(options);
	},
}));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [], retry: false }),
}));
vi.mock("./resume-facts", () => ({ ResumeFacts: () => null }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));

import { FactsPage } from "./facts";
import { factsTabKey } from "./facts-split";
import { setAccountScope } from "@/libs/auth/account-scope";

let width = 1300;

type FactInput = {
	id: string;
	text: string;
	group?: string | null;
	status?: string;
	category?: string;
	source?: { kind: string; id: string; quote: string };
	revisions?: { text: string; at: string; category?: string }[];
	createdAt?: string;
};
const fact = ({ id, text, group = null, status = "active", category = "experience", ...over }: FactInput) => ({
	id,
	text,
	group,
	status,
	category,
	applicationId: null,
	company: null,
	usedBy: { stories: 0, savedItems: 0 },
	revisions: [],
	source: { kind: "manual", id, quote: text },
	createdAt: "2026-10-01T00:00:00.000Z",
	updatedAt: "2026-10-01T00:00:00.000Z",
	...over,
});

const clients: QueryClient[] = [];
const mount = (highlight?: string) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	clients.push(client);
	return render(
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<FactsPage highlight={highlight} />
			</I18nProvider>
		</QueryClientProvider>,
	);
};

beforeEach(() => {
	vi.clearAllMocks();
	api.undo.length = 0;
	width = 1300;
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	api.data = {
		facts: [],
		stories: [],
		profile: { memoryMode: "ask" },
		forgottenFacts: [],
		documents: [{ id: "resume-1", name: "Platform 2026" }],
	};
	// The server keeps what was saved, so a refetch after the save returns it.
	api.updateFact.mockImplementation(async ({ id, ...values }: { id: string } & Record<string, unknown>) => {
		api.data.facts = (api.data.facts as { id: string }[]).map((row) => (row.id === id ? { ...row, ...values } : row));
	});
	sessionStorage.clear();
	localStorage.clear();
	// The tab's account, as a signed-in session sets it: the place is written for it when the page goes.
	setAccountScope("facts-test-user");
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split" ? width : 0;
	});
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});
afterEach(() => {
	cleanup();
	clients.splice(0).forEach((client) => client.clear());
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const listPane = () => within(screen.getByRole("region", { name: "Facts" }));
const detailPane = () => within(screen.getByRole("region", { name: "Fact details" }));
const row = (text: string | RegExp) => listPane().getByRole("button", { name: text });
const selectedText = () => listPane().getByRole("button", { current: true }).textContent;
const sectionNames = () =>
	listPane()
		.getAllByRole("heading", { level: 3 })
		.map((heading) => heading.textContent);

const longText =
	"Cut peak wait time from two hours to six minutes by moving the release queue onto the new scheduler and paging on saturation.";

describe("desktop", () => {
	it("lists two groups and the ungrouped facts by full path, filters nested groups, and shows a selection's complete text and actual source", async () => {
		api.data.facts = [
			fact({ id: "loose", text: "Mentored three new team leads.", group: null }),
			fact({
				id: "acme",
				text: longText,
				group: "Ridgeway/Platform",
				source: { kind: "resume", id: "resume-1", quote: "Cut peak wait time from two hours to ten minutes." },
				createdAt: "2026-11-18T09:00:00.000Z",
			}),
			fact({ id: "infra", text: "Built a service dashboard for 40 teams.", group: "Ridgeway/Platform/Infra" }),
			fact({ id: "globex", text: "Led eight engineers across two teams.", group: "Globex" }),
		];
		mount();
		await screen.findByRole("button", { name: /Mentored three/ });
		expect(sectionNames()).toEqual(["Globex", "Ridgeway/Platform", "Ridgeway/Platform/Infra", "No group"]);
		// Desktop selects the first listed fact.
		expect(selectedText()).toContain("Led eight engineers");

		fireEvent.change(screen.getByRole("combobox", { name: "Group" }), { target: { value: "group:Ridgeway" } });
		expect(sectionNames()).toEqual(["Ridgeway/Platform", "Ridgeway/Platform/Infra"]);
		expect(listPane().queryByText("Mentored three new team leads.")).toBeNull();
		fireEvent.change(screen.getByRole("combobox", { name: "Group" }), { target: { value: "none" } });
		expect(sectionNames()).toEqual(["No group"]);
		fireEvent.change(screen.getByRole("combobox", { name: "Group" }), { target: { value: "all" } });

		fireEvent.click(row(/Cut peak wait time/));
		const detail = detailPane();
		expect(detail.getByText(longText)).toBeTruthy();
		expect(detail.getByText("From your resume, Platform 2026 · 2026-11-18")).toBeTruthy();
		expect(detail.getByText("“Cut peak wait time from two hours to ten minutes.”")).toBeTruthy();
		expect(detail.getByText("Ridgeway/Platform")).toBeTruthy();
		// Never corrected: no history is made up.
		expect(detail.queryByRole("heading", { name: "Correction history" })).toBeNull();
	});

	it("shows the current wording once, earlier wordings newest first with their stored dates, and the original in the source", async () => {
		api.data.facts = [
			fact({
				id: "fixed",
				text: "Cut peak wait time to six minutes.",
				source: { kind: "manual", id: "fixed", quote: "Cut peak wait time to ten minutes." },
				createdAt: "2026-11-18T09:00:00.000Z",
				revisions: [
					{ text: "Cut peak wait time to ten minutes.", at: "2026-11-25T09:00:00.000Z" },
					{ text: "Cut peak wait time to eight minutes.", at: "2026-12-08T09:00:00.000Z" },
				],
			}),
		];
		mount();
		await screen.findByRole("heading", { name: "Correction history" });
		const detail = detailPane();
		const versions = within(detail.getByRole("list")).getAllByRole("listitem");
		expect(versions.map((item) => item.textContent)).toEqual([
			"Cut peak wait time to six minutes.2026-12-08 · Current",
			"Cut peak wait time to eight minutes.2026-11-25",
		]);
		expect(detail.getAllByText(/Current/)).toHaveLength(1);
		// The original stays in the source, not in the history.
		expect(detail.getByText("“Cut peak wait time to ten minutes.”")).toBeTruthy();
		expect(detail.getByText("Added by you · 2026-11-18")).toBeTruthy();
		expect(listPane().getByText("Experience · Corrected")).toBeTruthy();
	});

	it("keeps the wording a correction replaced and shows the corrected text once", async () => {
		const before = fact({ id: "fix-me", text: "Led six engineers.", createdAt: "2026-11-18T09:00:00.000Z" });
		api.data.facts = [before];
		api.correctFact.mockImplementation(async () => {
			api.data.facts = [
				{
					...before,
					text: "Led eight engineers.",
					revisions: [{ text: "Led six engineers.", at: "2026-12-10T09:00:00.000Z", category: "experience" }],
				},
			];
		});
		mount();
		await screen.findByRole("button", { name: /Led six engineers/ });
		fireEvent.click(detailPane().getByRole("button", { name: "Correct" }));
		const dialog = within(await screen.findByRole("dialog", { name: "Correct this fact" }));
		fireEvent.change(dialog.getByLabelText("Fact"), { target: { value: "Led eight engineers." } });
		fireEvent.click(dialog.getByRole("button", { name: "Save correction" }));
		await screen.findByRole("heading", { name: "Correction history" });
		const detail = detailPane();
		const versions = within(detail.getByRole("list")).getAllByRole("listitem");
		expect(versions.map((item) => item.textContent)).toEqual(["Led eight engineers.2026-12-10 · Current"]);
		expect(detail.getByText("“Led six engineers.”")).toBeTruthy();
		expect(detail.getAllByText("Led eight engineers.")).toHaveLength(2);
	});

	it.each([
		["archives", "Archive"],
		["forgets", "Forget"],
	])("%s the selected fact and moves to the next one, never showing the old text", async (_, action) => {
		api.data.facts = [
			fact({ id: "a", text: "First fact." }),
			fact({ id: "b", text: "Second fact." }),
			fact({ id: "c", text: "Third fact." }),
		];
		mount();
		fireEvent.click(await screen.findByRole("button", { name: /Second fact/ }));
		expect(detailPane().getAllByText("Second fact.").length).toBeGreaterThan(0);
		fireEvent.click(detailPane().getByRole("button", { name: "More" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: action }));
		await waitFor(() => expect(selectedText()).toContain("Third fact."));
		expect(screen.queryAllByText("Second fact.")).toHaveLength(0);
		expect(detailPane().getByText("Third fact.")).toBeTruthy();
	});

	it("moves to the previous fact when the last one goes into a group the filter hides, then to the empty state", async () => {
		api.data.facts = [
			fact({ id: "a", text: "First fact.", group: "Keep" }),
			fact({ id: "b", text: "Second fact.", group: "Keep" }),
			fact({ id: "c", text: "Other fact.", group: "Other" }),
		];
		mount();
		await screen.findByRole("button", { name: /Second fact/ });
		fireEvent.change(screen.getByRole("combobox", { name: "Group" }), { target: { value: "group:Keep" } });
		fireEvent.click(row(/Second fact/));
		fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
		fireEvent.change(detailPane().getByRole("combobox", { name: "Group for this fact" }), {
			target: { value: "Elsewhere" },
		});
		fireEvent.click(detailPane().getByRole("button", { name: "Save group" }));
		await waitFor(() => expect(selectedText()).toContain("First fact."));
		expect(screen.queryAllByText("Second fact.")).toHaveLength(0);
		expect(api.updateFact).toHaveBeenCalledWith(expect.objectContaining({ id: "b", group: "Elsewhere" }));

		fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
		fireEvent.change(detailPane().getByRole("combobox", { name: "Group for this fact" }), {
			target: { value: "Elsewhere" },
		});
		fireEvent.click(detailPane().getByRole("button", { name: "Save group" }));
		await waitFor(() => expect(detailPane().getByText("Select a fact")).toBeTruthy());
		expect(screen.queryAllByText("First fact.")).toHaveLength(0);
		expect(listPane().getByText("No facts match")).toBeTruthy();
	});

	it("keeps archived and forgotten facts out of normal results, even when a link names them", async () => {
		api.data.facts = [
			fact({ id: "live", text: "Live fact." }),
			fact({ id: "old", text: "Archived fact.", status: "archived" }),
			fact({ id: "gone", text: "", status: "forgotten" }),
		];
		mount("old");
		await screen.findByRole("button", { name: /Live fact/ });
		expect(screen.queryByText("Archived fact.")).toBeNull();
		expect(listPane().getAllByRole("button", { name: /fact/i })).toHaveLength(1);
		expect(selectedText()).toContain("Live fact.");
		expect(api.flash).not.toHaveBeenCalled();
	});

	it("keeps a fact switched off for coaching listed as before, unticked, so it can be switched back on", async () => {
		api.data.facts = [fact({ id: "off", text: "Switched off fact.", status: "excluded" })];
		mount();
		await screen.findByRole("button", { name: /Switched off fact/ });
		expect(listPane().getByText("Experience · Added by you · not used in coaching")).toBeTruthy();
		const tick = listPane().getByRole("checkbox", { name: "Use in coaching: Switched off fact." });
		expect(tick.getAttribute("aria-checked")).toBe("false");
		fireEvent.click(tick);
		await waitFor(() => expect(api.updateFact).toHaveBeenCalledWith({ id: "off", status: "active" }));
	});

	it.each([
		["one shared source", [fact({ id: "a", text: "Alpha." })], "Experience · Added by you"],
		[
			"a resume source",
			[
				fact({ id: "a", text: "Alpha.", source: { kind: "resume", id: "resume-1", quote: "Alpha." } }),
				fact({ id: "b", text: "Beta." }),
			],
			"Experience · From your resume",
		],
		[
			"a corrected fact",
			[fact({ id: "a", text: "Alpha.", revisions: [{ text: "Alfa.", at: "2026-12-01T00:00:00.000Z" }] })],
			"Experience · Corrected",
		],
		[
			"a fact for one application",
			[{ ...fact({ id: "a", text: "Alpha." }), applicationId: "job", company: "Cedar" }],
			"Experience · Added by you · Cedar only",
		],
	])("shows each row's source or corrected mark: %s", async (_, facts, line) => {
		api.data.facts = facts;
		mount();
		await screen.findByRole("button", { name: /Alpha/ });
		expect(within(row(/Alpha/)).getByText(line)).toBeTruthy();
	});

	it("shows each archived row's source in the archive", async () => {
		api.data.facts = [fact({ id: "live", text: "Live." }), fact({ id: "old", text: "Old.", status: "archived" })];
		mount();
		await screen.findByRole("button", { name: /Live/ });
		fireEvent.click(screen.getByRole("button", { name: /Archived 1/ }));
		expect(within(row(/Old/)).getByText("Experience · Added by you · archived, never sent")).toBeTruthy();
	});

	it("restores an archived fact from More and leaves the archive", async () => {
		api.data.facts = [
			fact({ id: "live", text: "Live fact." }),
			fact({ id: "old", text: "Old fact.", status: "archived" }),
		];
		mount();
		await screen.findByRole("button", { name: /Live fact/ });
		fireEvent.click(screen.getByRole("button", { name: /Archived 1/ }));
		expect(selectedText()).toContain("Old fact.");
		fireEvent.click(detailPane().getByRole("button", { name: "More" }));
		expect(screen.queryByRole("menuitem", { name: "Archive" })).toBeNull();
		fireEvent.click(await screen.findByRole("menuitem", { name: "Restore" }));
		await waitFor(() => expect(api.updateFact).toHaveBeenCalledWith({ id: "old", status: "active" }));
		await waitFor(() => expect(screen.queryAllByText("Old fact.")).toHaveLength(0));
	});

	it("selects and flashes the fact a highlight link names", async () => {
		api.data.facts = [fact({ id: "a", text: "First fact." }), fact({ id: "b", text: "Linked fact." })];
		// The flash scrolls the row into view: only once both panes show, so it scrolls the list pane, not the page.
		const columns: string[] = [];
		api.flash.mockImplementation(() =>
			columns.push((document.querySelector("[data-design=split]") as HTMLElement).style.gridTemplateColumns),
		);
		mount("b");
		await waitFor(() => expect(selectedText()).toContain("Linked fact."));
		expect(detailPane().getByText("Linked fact.")).toBeTruthy();
		await waitFor(() => expect(api.flash).toHaveBeenCalledWith(listPane().getByText("Linked fact.").closest("li")));
		expect(api.flash).toHaveBeenCalledOnce();
		expect(columns).toEqual(["minmax(0, 37%) 6px minmax(0, 1fr)"]);
	});

	it("keeps the selected row in view when it moves to another group", async () => {
		api.data.facts = [
			fact({ id: "a", text: "Alpha fact.", group: "acme" }),
			fact({ id: "b", text: "Beta fact.", group: "acme" }),
			fact({ id: "c", text: "Zed fact.", group: "zeta" }),
		];
		const scrolled: Element[] = [];
		HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
			scrolled.push(this);
		});
		mount();
		fireEvent.click(await screen.findByRole("button", { name: /Beta fact/ }));
		scrolled.length = 0;
		fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
		fireEvent.change(detailPane().getByRole("combobox", { name: "Group for this fact" }), {
			target: { value: "zeta/platform" },
		});
		fireEvent.click(detailPane().getByRole("button", { name: "Save group" }));
		await waitFor(() => expect(sectionNames()).toEqual(["acme", "zeta", "zeta/platform"]));
		expect(selectedText()).toContain("Beta fact.");
		expect(scrolled).toContain(row(/Beta fact/));
	});

	it("steps with the arrow keys in the list only, opens with Enter and comes back with Escape", async () => {
		api.data.facts = [fact({ id: "a", text: "First fact.", group: "A" }), fact({ id: "b", text: "Second fact." })];
		mount();
		const first = await screen.findByRole("button", { name: /First fact/ });
		first.focus();
		fireEvent.keyDown(first, { key: "ArrowDown" });
		expect(selectedText()).toContain("Second fact.");
		expect(document.activeElement).toBe(row(/Second fact/));
		fireEvent.keyDown(row(/Second fact/), { key: "Enter" });
		expect(document.activeElement).toBe(detailPane().getByRole("heading", { name: "Fact details" }));
		fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
		expect(document.activeElement).toBe(row(/Second fact/));
	});

	it("keeps an unsaved group name when another fact is chosen", async () => {
		api.data.facts = [fact({ id: "a", text: "First fact." }), fact({ id: "b", text: "Second fact." })];
		mount();
		await screen.findByRole("button", { name: /First fact/ });
		fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
		fireEvent.change(detailPane().getByRole("combobox", { name: "Group for this fact" }), {
			target: { value: "Half typed" },
		});
		fireEvent.click(row(/Second fact/));
		expect(detailPane().queryByRole("combobox", { name: "Group for this fact" })).toBeNull();
		fireEvent.click(row(/First fact/));
		expect(detailPane().getByRole("combobox", { name: "Group for this fact" })).toHaveValue("Half typed");
	});

	it("comes back to the same fact on a return in the same tab, and only for the same account", async () => {
		api.data.facts = [fact({ id: "a", text: "First fact." }), fact({ id: "b", text: "Second fact." })];
		const first = mount();
		fireEvent.click(await screen.findByRole("button", { name: /Second fact/ }));
		first.unmount();
		expect(JSON.parse(sessionStorage.getItem(factsTabKey("facts-test-user")) ?? "{}")).toMatchObject({ id: "b" });
		mount();
		await waitFor(() => expect(selectedText()).toContain("Second fact."));
		// An explicit destination wins over the remembered fact.
		cleanup();
		mount("a");
		await waitFor(() => expect(selectedText()).toContain("First fact."));
	});
});

describe("group filter", () => {
	const groupSelect = () => screen.getByRole("combobox", { name: "Group" }) as HTMLSelectElement;
	const shownChoice = () =>
		[...groupSelect().options].find((option) => option.value === groupSelect().value)?.textContent;
	const emptyGroup = () => [
		fact({ id: "keep", text: "Stays elsewhere.", group: "Harbor" }),
		fact({ id: "last", text: "Last in its group.", group: "Harbor/Payments" }),
	];
	const leave = {
		move: async () => {
			fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
			fireEvent.change(detailPane().getByRole("combobox", { name: "Group for this fact" }), {
				target: { value: "Elsewhere" },
			});
			fireEvent.click(detailPane().getByRole("button", { name: "Save group" }));
		},
		archive: async () => {
			fireEvent.click(detailPane().getByRole("button", { name: "More" }));
			fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
		},
		forget: async () => {
			fireEvent.click(detailPane().getByRole("button", { name: "More" }));
			fireEvent.click(await screen.findByRole("menuitem", { name: "Forget" }));
		},
	};

	it.each(["move", "archive", "forget"] as const)(
		"keeps naming the chosen subgroup after its last fact leaves by %s, beside the real empty state",
		async (how) => {
			api.data.facts = emptyGroup();
			mount();
			await screen.findByRole("button", { name: /Last in its group/ });
			fireEvent.change(groupSelect(), { target: { value: "group:Harbor/Payments" } });
			fireEvent.click(row(/Last in its group/));
			await leave[how]();
			await waitFor(() => expect(listPane().getByText("No facts match")).toBeTruthy());
			expect(groupSelect().value).toBe("group:Harbor/Payments");
			expect(shownChoice()).toBe("Harbor/Payments");
			expect(detailPane().getByText("Select a fact")).toBeTruthy();
			fireEvent.click(listPane().getByRole("button", { name: "Show all groups" }));
			expect(shownChoice()).toBe("All groups");
			expect(listPane().getByText("Stays elsewhere.")).toBeTruthy();
		},
	);

	it("keeps the selector when the only group empties", async () => {
		api.data.facts = [
			fact({ id: "solo", text: "Only grouped.", group: "Solo" }),
			fact({ id: "loose", text: "Loose." }),
		];
		mount();
		await screen.findByRole("button", { name: /Only grouped/ });
		fireEvent.change(groupSelect(), { target: { value: "group:Solo" } });
		fireEvent.click(row(/Only grouped/));
		fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
		fireEvent.click(detailPane().getByRole("button", { name: "Remove from group" }));
		await waitFor(() => expect(listPane().getByText("No facts match")).toBeTruthy());
		expect(shownChoice()).toBe("Solo");
	});

	it("keeps No group named when its last fact moves into a group", async () => {
		api.data.facts = [
			fact({ id: "grouped", text: "Grouped.", group: "Harbor" }),
			fact({ id: "loose", text: "Loose." }),
		];
		mount();
		await screen.findByRole("button", { name: /Loose/ });
		fireEvent.change(groupSelect(), { target: { value: "none" } });
		fireEvent.click(row(/Loose/));
		await leave.move();
		await waitFor(() => expect(listPane().getByText("No facts match")).toBeTruthy());
		expect(shownChoice()).toBe("No group");
	});

	it("keeps naming the emptied group at phone width", async () => {
		width = 390;
		api.data.facts = emptyGroup();
		mount();
		await screen.findByRole("button", { name: /Last in its group/ });
		fireEvent.change(groupSelect(), { target: { value: "group:Harbor/Payments" } });
		fireEvent.click(row(/Last in its group/));
		await leave.archive();
		await waitFor(() => expect(listPane().getByText("No facts match")).toBeTruthy());
		expect(shownChoice()).toBe("Harbor/Payments");
	});
});

describe("insets and focus", () => {
	const inset = (element: Element | null) => element?.closest('[data-inset="rows"]')?.className ?? "";
	const ring = ["focus-visible:outline-2", "focus-visible:outline-focus"];

	it.each([1300, 390])(
		"puts the no-match state at the rows' inset, in the facts and in the archive (%ipx)",
		async (at) => {
			width = at;
			api.data.facts = [
				fact({ id: "a", text: "Alpha fact." }),
				fact({ id: "old", text: "Old fact.", status: "archived" }),
			];
			mount();
			await screen.findByRole("button", { name: /Alpha fact/ });
			const rowInset = listPane().getByText("Alpha fact.").closest("div.p-2");
			expect(rowInset).toBeTruthy();
			fireEvent.change(screen.getByLabelText("Filter facts"), { target: { value: "nothing like it" } });
			await waitFor(() => expect(listPane().getByText("No facts match")).toBeTruthy());
			expect(inset(listPane().getByText("No facts match"))).toContain("px-4.5");
			fireEvent.click(screen.getByRole("button", { name: /Archived 1/ }));
			await waitFor(() => expect(listPane().getByText("No archived facts match.")).toBeTruthy());
			expect(inset(listPane().getByText("No archived facts match."))).toContain("px-4.5");
		},
	);

	it("puts the phone's How it's used, and its loading and error states, at the rows' inset", async () => {
		width = 390;
		api.data.facts = [fact({ id: "a", text: "Alpha fact." })];
		let fail = true;
		api.data.profile = undefined;
		const { orpc } = await import("@/libs/orpc/client");
		vi.spyOn(orpc.career.profile, "queryOptions").mockReturnValue({
			queryKey: ["profile"],
			queryFn: async () => {
				if (fail) throw new Error("Offline");
				return { memoryMode: "ask" };
			},
			retry: false,
		} as never);
		mount();
		await screen.findByRole("button", { name: /Alpha fact/ });
		expect(inset(listPane().getByRole("heading", { name: "How it's used" }))).toContain("px-4.5");
		const alert = await listPane().findByRole("alert");
		expect(inset(alert)).toContain("px-4.5");
		fail = false;
		fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(listPane().getByText("Remember facts from my messages")).toBeTruthy());
		expect(inset(listPane().getByText("Remember facts from my messages"))).toContain("px-4.5");
	});

	it("keeps the desktop's empty details and How it's used inside the details' own inset", async () => {
		api.data.facts = [fact({ id: "a", text: "Alpha fact." })];
		mount();
		await screen.findByRole("button", { name: /Alpha fact/ });
		fireEvent.change(screen.getByLabelText("Filter facts"), { target: { value: "nothing like it" } });
		await waitFor(() => expect(detailPane().getByText("Select a fact")).toBeTruthy());
		expect(detailPane().getByText("Select a fact").className).toContain("p-8");
		expect(detailPane().getByRole("heading", { name: "How it's used" }).parentElement?.className).toContain("px-5");
	});

	it.each([1300, 390])("shows a focus ring wherever it moves keyboard focus (%ipx)", async (at) => {
		width = at;
		api.data.facts = [fact({ id: "a", text: "First fact." }), fact({ id: "b", text: "Second fact." })];
		mount();
		const first = await screen.findByRole("button", { name: /First fact/ });
		// The rows: arrows move focus between them.
		first.focus();
		fireEvent.keyDown(first, { key: "ArrowDown" });
		expect(document.activeElement).toBe(row(/Second fact/));
		for (const name of ring) expect(row(/Second fact/).className).toContain(name);
		// Enter moves it to the details' heading.
		fireEvent.keyDown(row(/Second fact/), { key: "Enter" });
		const heading = detailPane().getByRole("heading", { name: "Fact details" });
		expect(document.activeElement).toBe(heading);
		for (const name of ring) expect(heading.className).toContain(name);
		// `outline-none` would set the outline style to none and hide the ring (Tailwind 4).
		expect(heading.className.split(" ")).not.toContain("outline-none");
		// Escape brings it back to the row (on a phone, through Back).
		fireEvent.keyDown(heading, { key: "Escape" });
		expect(document.activeElement).toBe(row(/Second fact/));
		// Group moves it into the group field, which draws its own focus border.
		if (at === 390) fireEvent.click(row(/Second fact/));
		fireEvent.click(detailPane().getByRole("button", { name: "Group" }));
		const field = detailPane().getByRole("combobox", { name: "Group for this fact" });
		expect(document.activeElement).toBe(field);
		expect(field.className).toContain("focus:border-accent");
	});
});

describe("same-tab return", () => {
	it("brings the remembered row back into view after restoring the list's scroll", async () => {
		api.data.facts = [fact({ id: "a", text: "First fact." }), fact({ id: "b", text: "Second fact." })];
		sessionStorage.setItem(factsTabKey("facts-test-user"), JSON.stringify({ id: "b", open: false, listTop: 400 }));
		// The pane sits at 0 to 600; the remembered row has moved below it since.
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const top = this.textContent?.startsWith("Second fact.") && this.tagName === "BUTTON" ? 900 : 0;
			return {
				top,
				bottom: top + (top ? 40 : 600),
				left: 0,
				right: width,
				width,
				height: 600,
				x: 0,
				y: top,
			} as DOMRect;
		});
		const scrolled: Element[] = [];
		HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
			scrolled.push(this);
		});
		mount();
		await waitFor(() => expect(selectedText()).toContain("Second fact."));
		expect(scrolled).toContain(row(/Second fact/));
	});
});

describe("reading width", () => {
	it("keeps the first-use block at the reading width and lets the split take the full width", async () => {
		const empty = mount();
		await screen.findByRole("heading", { name: "No facts yet" });
		expect(empty.container.querySelector("[data-design=mw]")?.className).not.toContain("max-w-none");
		cleanup();
		api.data.facts = [fact({ id: "a", text: "First fact." })];
		const listed = mount();
		await screen.findByRole("button", { name: /First fact/ });
		expect(listed.container.querySelector("[data-design=mw]")?.className).toContain("max-w-none");
	});
});

describe("phone", () => {
	beforeEach(() => {
		width = 390;
	});

	it("opens a fact only when chosen, and Back restores the search, the position and the row's focus", async () => {
		api.data.facts = [
			fact({ id: "a", text: "Ran the Acme migration." }),
			fact({ id: "b", text: "Ran Globex incident reviews." }),
			fact({ id: "c", text: "Mentored engineers." }),
		];
		mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		// Nothing opens by itself on a phone.
		expect(document.querySelector('section[aria-label="Fact details"]')).toHaveProperty("hidden", true);
		expect(listPane().queryByRole("button", { current: true })).toBeNull();
		fireEvent.change(screen.getByLabelText("Filter facts"), { target: { value: "Ran" } });
		await waitFor(() => expect(listPane().queryByText("Mentored engineers.")).toBeNull());

		Object.defineProperty(window, "scrollY", { configurable: true, value: 640 });
		fireEvent.click(row(/Globex/));
		expect(document.querySelector('section[aria-label="Facts"]')).toHaveProperty("hidden", true);
		expect(detailPane().getByText("Ran Globex incident reviews.")).toBeTruthy();
		expect(document.activeElement).toBe(detailPane().getByRole("heading", { name: "Fact details" }));

		await act(async () => fireEvent.click(detailPane().getByRole("button", { name: "Back to Facts" })));
		expect(screen.getByLabelText("Filter facts")).toHaveValue("Ran");
		expect(window.scrollTo).toHaveBeenLastCalledWith(0, 640);
		expect(document.activeElement).toBe(row(/Globex/));
		expect(listPane().queryByText("Mentored engineers.")).toBeNull();
	});

	const scrollTo = (top: number) => {
		Object.defineProperty(window, "scrollY", { configurable: true, value: top });
		window.dispatchEvent(new Event("scroll"));
	};
	const frames = () => {
		const queued: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => queued.push(callback));
		vi.stubGlobal("cancelAnimationFrame", () => undefined);
		return () => queued.splice(0).forEach((callback) => callback(0));
	};
	const facts3 = () => [
		fact({ id: "a", text: "Ran the Acme migration." }),
		fact({ id: "b", text: "Ran Globex incident reviews." }),
		fact({ id: "c", text: "Mentored engineers." }),
	];

	// A page where the list starts 200px down and each row is 100px tall, scrolled by window.scrollTo.
	const pageLayout = () => {
		vi.mocked(window.scrollTo).mockImplementation(((_: number, top: number) => {
			Object.defineProperty(window, "scrollY", { configurable: true, value: top });
		}) as typeof window.scrollTo);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const rows = [...document.querySelectorAll("li[data-fact]")];
			const index = rows.indexOf(this);
			const top = index < 0 ? 0 : 200 + index * 100 - window.scrollY;
			return {
				top,
				bottom: top + (index < 0 ? 0 : 90),
				left: 0,
				right: 390,
				width: 390,
				height: 90,
				x: 0,
				y: top,
			} as DOMRect;
		});
	};
	const grouped = () => [
		fact({ id: "a", text: "Ran the Acme migration.", group: "acme" }),
		fact({ id: "b", text: "Ran Globex incident reviews.", group: "globex" }),
		fact({ id: "e", text: "Ran Globex on-call.", group: "globex" }),
		fact({ id: "c", text: "Mentored engineers." }),
	];
	const rowTop = (id: string) => document.querySelector(`li[data-fact="${id}"]`)?.getBoundingClientRect().top;

	it("lands the list's anchor row where it sat, though the filters it had are gone, and again after the router's reset", async () => {
		const runFrames = frames();
		pageLayout();
		api.data.facts = grouped();
		const first = mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		fireEvent.change(screen.getByRole("combobox", { name: "Group" }), { target: { value: "group:globex" } });
		window.scrollTo(0, 150);
		window.dispatchEvent(new Event("scroll"));
		// Globex incident reviews is the first row in view, 50px from the top of the screen.
		expect(rowTop("b")).toBe(50);
		first.unmount();
		expect(JSON.parse(sessionStorage.getItem(factsTabKey("facts-test-user")) ?? "{}")).toMatchObject({
			top: 150,
			anchor: "b",
			anchorTop: 50,
		});

		mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		// Every fact shows again (Acme sits above it now), and the same row is back 50px from the top.
		expect(rowTop("b")).toBe(50);
		window.scrollTo(0, 0);
		runFrames();
		expect(rowTop("b")).toBe(50);
	});

	it("falls back to the offset when the anchor fact is gone", async () => {
		frames();
		pageLayout();
		api.data.facts = grouped();
		const first = mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		window.scrollTo(0, 350);
		window.dispatchEvent(new Event("scroll"));
		first.unmount();
		expect(JSON.parse(sessionStorage.getItem(factsTabKey("facts-test-user")) ?? "{}")).toMatchObject({
			anchor: "b",
			anchorTop: -50,
		});

		api.data.facts = grouped().filter((row) => row.id !== "b");
		vi.mocked(window.scrollTo).mockClear();
		mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		expect(window.scrollTo).toHaveBeenLastCalledWith(0, 350);
	});

	it("comes back to where the list was left after visiting another page, even once the router resets the visit", async () => {
		const runFrames = frames();
		api.data.facts = facts3();
		const first = mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		scrollTo(1111);
		first.unmount();
		expect(JSON.parse(sessionStorage.getItem(factsTabKey("facts-test-user")) ?? "{}")).toMatchObject({ top: 1111 });

		vi.mocked(window.scrollTo).mockClear();
		mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		expect(window.scrollTo).toHaveBeenLastCalledWith(0, 1111);
		// The router's reset for a new visit, then the next frame puts the list back.
		window.scrollTo(0, 0);
		runFrames();
		expect(window.scrollTo).toHaveBeenLastCalledWith(0, 1111);
		expect(document.querySelector('section[aria-label="Fact details"]')).toHaveProperty("hidden", true);
	});

	it("reopens open details on return, and Back then finds the list where it was", async () => {
		frames();
		api.data.facts = facts3();
		const first = mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		scrollTo(640);
		fireEvent.click(row(/Globex/));
		// Scrolling the details doesn't move where the list was.
		scrollTo(90);
		first.unmount();

		vi.mocked(window.scrollTo).mockClear();
		mount();
		await screen.findByRole("heading", { name: "Fact details" });
		expect(detailPane().getByText("Ran Globex incident reviews.")).toBeTruthy();
		expect(window.scrollTo).not.toHaveBeenCalled();
		await act(async () => fireEvent.click(detailPane().getByRole("button", { name: "Back to Facts" })));
		expect(window.scrollTo).toHaveBeenLastCalledWith(0, 640);
		expect(document.activeElement).toBe(row(/Globex/));
	});

	it("lets a highlight link win over the remembered place, and keeps each account's place apart", async () => {
		frames();
		api.data.facts = facts3();
		sessionStorage.setItem(factsTabKey("facts-test-user"), JSON.stringify({ id: null, open: false, top: 900 }));
		mount("c");
		await screen.findByRole("button", { name: /Acme migration/ });
		expect(window.scrollTo).not.toHaveBeenCalledWith(0, 900);
		await waitFor(() =>
			expect(api.flash).toHaveBeenCalledWith(listPane().getByText("Mentored engineers.").closest("li")),
		);
		cleanup();

		sessionStorage.clear();
		sessionStorage.setItem(factsTabKey("someone-else"), JSON.stringify({ id: "b", open: true, top: 700 }));
		vi.mocked(window.scrollTo).mockClear();
		mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		expect(window.scrollTo).not.toHaveBeenCalled();
		expect(document.querySelector('section[aria-label="Fact details"]')).toHaveProperty("hidden", true);
	});

	it("shows How it's used under the list, and Escape in the details goes back", async () => {
		api.data.facts = [fact({ id: "a", text: "Ran the Acme migration." })];
		mount();
		await screen.findByRole("button", { name: /Acme migration/ });
		expect(listPane().getByRole("heading", { name: "How it's used" })).toBeTruthy();
		fireEvent.click(row(/Acme migration/));
		fireEvent.keyDown(detailPane().getByRole("heading", { name: "Fact details" }), { key: "Escape" });
		expect(screen.getByRole("region", { name: "Facts" })).toBeTruthy();
		expect(document.activeElement).toBe(row(/Acme migration/));
	});
});
