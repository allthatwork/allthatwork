// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

const api = vi.hoisted(() => ({
	answers: {} as Record<string, unknown>,
	save: vi.fn(),
	toast: vi.fn(),
	flags: { careerSchedulingEnabled: true, smtpEnabled: true },
}));
const { answers } = api;
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast, close: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => {
	// Every procedure answers with `answers["group.name"]`, or an empty list.
	const procedure = (name: string) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: (options: object = {}) => ({
			...options,
			queryKey: [name],
			queryFn: async () => api.answers[name] ?? [],
		}),
		mutationOptions: () => ({
			mutationFn: name === "career.saveSchedule" ? (input: unknown) => api.save(input) : vi.fn(),
		}),
	});
	const group = (name: string) => new Proxy({}, { get: (_, key) => procedure(`${name}.${String(key)}`) });
	return { orpc: new Proxy({}, { get: (_, name) => group(String(name)) }), client: {} };
});
vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children, search: _search, ...props }: { to: string; search?: unknown; children?: ReactNode }) => (
		<a {...props} href={to}>
			{children}
		</a>
	),
	useRouteContext: () => ({
		flags: api.flags,
		session: { user: { id: "made-up-user", email: "jordan@example.com", emailVerified: true, timezone: "UTC" } },
	}),
	useBlocker: () => ({ status: "idle" }),
}));

i18n.loadAndActivate({ locale: "en", messages: {} });
const { ScheduleSheet } = await import("./schedule-sheet");

const connection = (id: string, label: string) => ({
	id,
	label,
	provider: "anthropic",
	model: "made-up-model",
	enabled: true,
	testStatus: "success",
});
const company = (watching: object[]) => ({ id: "harbor", name: "Harbor Labs", jobs: { watching, found: null } });
const saved = (kind: string, values: object = {}) => ({
	id: `${kind}-id`,
	kind,
	applicationId: null,
	interviewId: null,
	query: "",
	lead: null,
	enabled: true,
	email: false,
	nextRunAt: new Date("2099-01-02T07:00:00Z"),
	timezone: "UTC",
	intervalDays: 3,
	aiProviderId: null,
	postingsPerRun: null,
	...values,
});
const savedSearch = (values: object = {}) =>
	saved("role-search", { aiProviderId: "second", postingsPerRun: 30, email: true, ...values });

/** The sheet with its `?schedule=` as the route keeps it. */
function Host({ opened, onDelete }: { opened: string; onDelete: (id: string) => void }) {
	const [schedule, setSchedule] = useState<string | undefined>(opened);
	return <ScheduleSheet schedule={schedule} onScheduleChange={setSchedule} onDelete={onDelete} />;
}

const show = (opened: string) => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const onDelete = vi.fn();
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={queryClient}>
				<Host opened={opened} onDelete={onDelete} />
			</QueryClientProvider>
		</I18nProvider>,
	);
	return { queryClient, onDelete };
};

const kind = (name: string) => screen.getByRole("radio", { name });
const postings = () => screen.findByLabelText<HTMLInputElement>("Postings read per run");
const saveButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save schedule" });
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

beforeEach(() => {
	for (const name of Object.keys(answers)) delete answers[name];
	Object.assign(answers, {
		"career.profile": { targetRoles: ["Designer"], locations: [] },
		"aiProviders.list": [connection("first", "Anthropic"), connection("second", "My gateway")],
		"webAccess.status": { provider: "exa", search: true, searxng: false, builtInSearch: false },
		"directory.companies": [company([{ id: "board" }])],
	});
	Object.assign(api.flags, { careerSchedulingEnabled: true, smtpEnabled: true });
	api.save.mockReset().mockResolvedValue({});
	api.toast.mockReset();
});
afterEach(cleanup);

it.each([
	["tavily", "Searches through Tavily, which may charge."],
	["exa", "Searches through Exa, which may charge."],
	["searxng", "Searches through SearXNG. Your resume"],
])("names %s as its brand, and only a paid service as one that may charge", async (provider, words) => {
	answers["webAccess.status"] = { provider, search: true, searxng: false, builtInSearch: false };
	show("new:discovery");
	expect(await screen.findByText((text) => text.startsWith(words))).toBeTruthy();
});

describe("an AI search", () => {
	it("is the third of five kinds, and saves what the form shows", async () => {
		show("new");
		await screen.findByLabelText("Look for");
		const kinds = within(screen.getByRole("radiogroup", { name: "What should run" })).getAllByRole("radio");
		expect(kinds.map((item) => item.textContent)).toEqual([
			"Find roles",
			"Watched companies",
			"AI search",
			"Interview prep",
			"Remind me",
		]);
		fireEvent.click(kind("AI search"));

		expect((await postings()).value).toBe("20");
		expect(kind("Every day").getAttribute("aria-checked")).toBe("true");
		fireEvent.click(kind("Every week"));
		type(await postings(), "35");
		type(screen.getByLabelText("AI connection"), "second");
		type(screen.getByLabelText("First run"), "2099-03-04");
		type(screen.getByLabelText("Time · UTC"), "07:15");
		fireEvent.click(screen.getByRole("switch", { name: "Also email jordan@example.com" }));
		fireEvent.click(saveButton());

		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toEqual({
			kind: "role-search",
			applicationId: null,
			query: "",
			interviewId: null,
			lead: null,
			enabled: true,
			email: true,
			nextRunAt: new Date("2099-03-04T07:15:00Z"),
			timezone: "UTC",
			locale: "en",
			intervalDays: 7,
			aiProviderId: "second",
			postingsPerRun: 35,
		});
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ description: "Schedule saved" }));
	});

	it("says what it reads, and what it sends to the chosen connection", async () => {
		show("new:role-search");
		await postings();
		expect(screen.getByText(/^Reads new roles at the companies you watch and from web search/)).toBeTruthy();
		const box = screen.getByText("What it sends to Anthropic").parentElement;
		expect([...(box?.children ?? [])].slice(1).map((line) => line.textContent)).toEqual([
			"The postings it finds and reads",
			"Your preferences, such as target roles, places, pay and what matters to you",
			"The shared Knowledge facts and stories that fit each posting. Private groups stay out.",
			"The job titles, companies and dates on one of your resumes",
			"Your provider may charge for the run.",
		]);
		type(screen.getByLabelText("AI connection"), "second");
		expect(screen.getByText("What it sends to My gateway")).toBeTruthy();
	});

	it.each(["", "0", "-3", "2.5", "51", "75"])("keeps Save off while the number of postings is %j", async (value) => {
		show("new:role-search");
		const field = await postings();
		type(field, value);
		expect(screen.getByText("Enter a whole number from 1 to 50.")).toBeTruthy();
		expect(field.getAttribute("aria-invalid")).toBe("true");
		expect(saveButton().disabled).toBe(true);
		for (const fine of ["1", "50"]) {
			type(field, fine);
			expect(screen.queryByText("Enter a whole number from 1 to 50.")).toBeNull();
			expect(saveButton().disabled).toBe(false);
		}
	});

	it("without AI offers to set it up, says nothing is sent, and uses the connection once it's there", async () => {
		answers["aiProviders.list"] = [{ ...connection("first", "Anthropic"), testStatus: "failure" }];
		const { queryClient } = show("new:role-search");
		type(await postings(), "12");
		expect(screen.getByRole("button", { name: "Set up AI" })).toBeTruthy();
		expect(screen.getByText("The AI search needs a connection to read and score roles.")).toBeTruthy();
		expect(screen.queryByText(/^What it sends to/)).toBeNull();
		expect(saveButton().disabled).toBe(true);

		answers["aiProviders.list"] = [connection("first", "Anthropic")];
		await queryClient.invalidateQueries();
		expect(await screen.findByText("What it sends to Anthropic")).toBeTruthy();
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({ aiProviderId: "first", postingsPerRun: 12 });
	});

	it("without target roles links to Preferences and can't be saved", async () => {
		answers["career.profile"] = { targetRoles: [], locations: ["Lisbon"] };
		show("new:role-search");
		await postings();
		expect(screen.getByText(/^Add target roles in Preferences first\./)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open Preferences" }).getAttribute("href")).toBe(
			"/dashboard/career/knowledge/preferences",
		);
		expect(saveButton().disabled).toBe(true);
	});

	it("without web search says only watched companies are searched, and can be saved", async () => {
		answers["webAccess.status"] = { provider: null, search: false, searxng: false, builtInSearch: false };
		show("new:role-search");
		expect(
			await screen.findByText("Web search isn't set up, so only the companies you watch are searched."),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Set up web access" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Watch companies" })).toBeNull();
		expect(saveButton().disabled).toBe(false);
	});

	it("without web search or a watched company warns that nothing new can be found, and can be saved", async () => {
		answers["webAccess.status"] = { provider: null, search: false, searxng: false, builtInSearch: false };
		answers["directory.companies"] = [company([])];
		show("new:role-search");
		expect(await screen.findByText(/so a search can only score roles already waiting in Today\.$/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Set up web access" })).toBeTruthy();
		expect(screen.getByRole("link", { name: "Watch companies" }).getAttribute("href")).toBe("/dashboard/directory");
		expect(saveButton().disabled).toBe(false);
	});

	it("on a server that can't run schedules can be saved only while it's off", async () => {
		api.flags.careerSchedulingEnabled = false;
		show("new:role-search");
		await postings();
		expect(screen.getByText(/^Scheduled work is not available on this server\./)).toBeTruthy();
		expect(saveButton().disabled).toBe(true);
		fireEvent.click(screen.getByRole("switch", { name: "Turn this schedule on" }));
		expect(saveButton().disabled).toBe(false);
	});

	it("picked beside an existing one can't be saved, and opens that one", async () => {
		answers["career.schedules"] = [savedSearch()];
		show("new");
		await screen.findByLabelText("Look for");
		fireEvent.click(kind("AI search"));
		expect(await screen.findByText("You already have an AI search schedule. Edit that one instead.")).toBeTruthy();
		expect(saveButton().disabled).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Open it" }));
		expect(await screen.findByText("Edit schedule")).toBeTruthy();
		await waitFor(async () => expect((await postings()).value).toBe("30"));
		expect(saveButton().disabled).toBe(false);
	});

	it.each(["role-search-id", "new:role-search"])("opened as %s, edits the one the account has", async (opened) => {
		answers["career.schedules"] = [savedSearch()];
		const { onDelete } = show(opened);
		expect((await postings()).value).toBe("30");
		expect(screen.getByText("Edit schedule")).toBeTruthy();
		expect(kind("Every 3 days").getAttribute("aria-checked")).toBe("true");
		expect(screen.getByLabelText<HTMLSelectElement>("AI connection").value).toBe("second");
		type(await postings(), "8");
		fireEvent.click(screen.getByRole("switch", { name: "Turn this schedule on" }));
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({
			id: "role-search-id",
			kind: "role-search",
			enabled: false,
			email: true,
			nextRunAt: new Date("2099-01-02T07:00:00Z"),
			intervalDays: 3,
			aiProviderId: "second",
			postingsPerRun: 8,
		});
		expect(onDelete).not.toHaveBeenCalled();
	});

	it("can be deleted from its sheet", async () => {
		answers["career.schedules"] = [savedSearch()];
		const { onDelete } = show("role-search-id");
		await postings();
		fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		expect(onDelete).toHaveBeenCalledExactlyOnceWith("role-search-id");
	});

	it("shows and keeps an interval the API set, and 20 postings when it set none", async () => {
		answers["career.schedules"] = [savedSearch({ intervalDays: 14, postingsPerRun: null })];
		show("role-search-id");
		expect((await postings()).value).toBe("20");
		expect(kind("Every 14 days").getAttribute("aria-checked")).toBe("true");
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({ intervalDays: 14, postingsPerRun: 20 });
	});

	it.each([
		["was removed", { aiProviderId: null }, "first"],
		["can't be used now", { aiProviderId: "gone" }, "second"],
	])("waits for a new choice when its connection %s, instead of approving another", async (_, values, choice) => {
		answers["career.schedules"] = [savedSearch(values)];
		show("role-search-id");
		await postings();
		expect(screen.getByText(/^Its connection is unavailable\./)).toBeTruthy();
		const field = screen.getByLabelText<HTMLSelectElement>("AI connection");
		expect(field.selectedOptions[0]?.textContent).toBe("Choose a connection");
		expect(screen.queryByText(/^What it sends to/)).toBeNull();
		expect(saveButton().disabled).toBe(true);
		type(field, choice);
		expect(screen.getByText(/^What it sends to/)).toBeTruthy();
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({ aiProviderId: choice });
	});

	it("doesn't move to another connection when the chosen one goes away while the form is open", async () => {
		const { queryClient } = show("new:role-search");
		await postings();
		type(screen.getByLabelText("AI connection"), "second");
		answers["aiProviders.list"] = [connection("first", "Anthropic")];
		await queryClient.invalidateQueries();
		await waitFor(() => expect(screen.queryByText(/^What it sends to/)).toBeNull());
		expect(saveButton().disabled).toBe(true);
	});

	it.each([
		["target roles", "career.profile", { targetRoles: [], locations: [] }],
		["a connection", "aiProviders.list", []],
	])("can be switched off in the sheet without %s, keeping its connection", async (_, name, answer) => {
		answers[name] = answer;
		answers["career.schedules"] = [savedSearch()];
		show("role-search-id");
		await postings();
		expect(saveButton().disabled).toBe(true);
		fireEvent.click(screen.getByRole("switch", { name: "Turn this schedule on" }));
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({ enabled: false, aiProviderId: "second", postingsPerRun: 30 });
	});

	it("doesn't take over an interval it doesn't show", async () => {
		show("new:boards");
		fireEvent.click(await screen.findByRole("radio", { name: "Every 30 days" }));
		fireEvent.click(kind("AI search"));
		await postings();
		await waitFor(() => expect(kind("Every day").getAttribute("aria-checked")).toBe("true"));
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({ intervalDays: 1 });
	});

	it("shows one notice at most", async () => {
		answers["career.profile"] = { targetRoles: [], locations: [] };
		answers["webAccess.status"] = { provider: null, search: false, searxng: false, builtInSearch: false };
		show("new:role-search");
		await postings();
		await waitFor(() => expect(screen.getAllByRole("status")).toHaveLength(1));
		expect(screen.getByRole("status").textContent).toContain("Add target roles in Preferences first.");
	});

	it.each([
		[{ provider: "exa" }, "Web searches go through Exa, which may charge, with"],
		[{ provider: "exa", searxng: true }, "Web searches go through SearXNG, with"],
		[{ provider: null, searxng: true }, "Web searches go through SearXNG, with"],
		[{ provider: null, builtInSearch: true }, "Web searches go through DuckDuckGo, with"],
	])("names the web search service it uses: %j", async (status, words) => {
		answers["webAccess.status"] = { searxng: false, builtInSearch: false, ...status, search: true };
		show("new:role-search");
		expect(await screen.findByText((text) => text.startsWith(words))).toBeTruthy();
	});

	it("keeps the schedule's own timezone when New schedule's link opens it", async () => {
		answers["career.schedules"] = [savedSearch({ timezone: "Asia/Tokyo" })];
		show("new:role-search");
		await postings();
		expect(screen.getByLabelText<HTMLInputElement>("Time · Tokyo").value).toBe("16:00");
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
		expect(api.save.mock.calls[0]?.[0]).toMatchObject({
			timezone: "Asia/Tokyo",
			nextRunAt: new Date("2099-01-02T07:00:00Z"),
		});
	});

	it.each([
		["role-search-id", "Find roles", "Look for"],
		["discovery-id", "AI search", "Postings read per run"],
	])("%s can't become %s: a new schedule is offered instead", async (opened, other, field) => {
		answers["career.schedules"] = [opened === "discovery-id" ? saved("discovery", { query: "nurse" }) : savedSearch()];
		show(opened);
		await screen.findByText("Edit schedule");
		fireEvent.click(await screen.findByRole("radio", { name: other }));
		expect(screen.getByText(/^A saved schedule can't change to or from AI search\./)).toBeTruthy();
		expect(saveButton().disabled).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "New schedule" }));
		await waitFor(() => expect(screen.queryByText("Edit schedule")).toBeNull());
		expect(await screen.findByLabelText(field)).toBeTruthy();
		expect(saveButton().disabled).toBe(false);
	});

	it("keeps the form and shows the server's message when a save fails", async () => {
		const { ORPCError } = await import("@orpc/client");
		const message = "Choose a tested AI connection for the AI search.";
		api.save.mockRejectedValue(new ORPCError("BAD_REQUEST", { message }));
		show("new:role-search");
		type(await postings(), "33");
		fireEvent.click(saveButton());
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ type: "error", description: message }));
		expect((await postings()).value).toBe("33");
		expect(saveButton().disabled).toBe(false);
	});
});
