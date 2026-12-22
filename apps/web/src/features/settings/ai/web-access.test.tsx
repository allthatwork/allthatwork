// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmDialogProvider } from "@/hooks/use-confirm";

const api = vi.hoisted(() => ({ status: vi.fn(), test: vi.fn(), save: vi.fn() }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		webAccess: {
			status: { queryOptions: () => ({ queryKey: ["web-access"], queryFn: api.status }), key: () => ["web-access"] },
			save: { mutationOptions: (options: object) => ({ ...options, mutationFn: api.save }) },
			delete: { mutationOptions: (options: object) => ({ ...options, mutationFn: vi.fn() }) },
			test: { mutationOptions: () => ({ mutationFn: api.test }) },
		},
	},
}));
vi.mock("./ai-limits", () => ({ AiLimitsForm: () => null }));
vi.mock("../integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({ hasUsableProvider: true, isUnavailable: false }),
}));

i18n.loadAndActivate({ locale: "en", messages: {} });
const { WebAccessSection, WebAccessAttention } = await import("./web-access");

const status = (overrides: object) => ({
	builtInReader: true,
	configured: false,
	provider: null,
	managed: false,
	canSave: true,
	search: true,
	searxng: true,
	read: true,
	...overrides,
});

function renderSection(attention = false, operation: "search" | "read" = "search") {
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ConfirmDialogProvider>
					{attention ? <WebAccessAttention failure="auth" operation={operation} /> : <WebAccessSection />}
				</ConfirmDialogProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

it.each([
	{ managed: true, searxng: false, name: "Firecrawl · .*rejected the API key" },
	{ managed: false, searxng: true, name: "SearXNG · SearXNG refused the search" },
])(
	"routes search repair for $name to the operator rather than personal key controls",
	async ({ managed, searxng, name }) => {
		api.status.mockResolvedValue(status({ configured: true, provider: "firecrawl", managed, searxng }));
		renderSection(true);
		expect(await screen.findByText(/Ask your server administrator to fix web access/)).toBeTruthy();
		expect(screen.getByText(new RegExp(name))).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Set up web access" })).toBeNull();
	},
);

it("keeps a personal reader repair separate from the server's working search", async () => {
	api.status.mockResolvedValue(status({ configured: true, provider: "firecrawl", searxng: true }));
	renderSection(true, "read");
	expect(await screen.findByText(/Firecrawl · .*rejected the API key/)).toBeTruthy();
	expect(screen.getByRole("button", { name: "Set up web access" })).toBeTruthy();
	expect(screen.queryByText(/Ask your server administrator/)).toBeNull();
});

it("tests the server's search without a connection and leaves reading to the built-in reader", async () => {
	api.status.mockResolvedValue(status({}));
	api.test.mockResolvedValue({ search: { success: true }, read: { success: false, error: "unavailable" } });
	renderSection();

	expect(await screen.findByText(/Your server provides search/)).toBeTruthy();
	expect(screen.getByText(/Searches with your server's search and reads links with the built-in reader/)).toBeTruthy();
	expect(screen.queryByText(/AI provider's own web search/)).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Test" }));

	expect(await screen.findByText("Search works")).toBeTruthy();
	expect(screen.queryByText("Reading failed")).toBeNull();
	expect(
		screen.getByText(/Search was tested with your server's search. Links are read with the built-in reader./),
	).toBeTruthy();
});

it("names the server's search and the connection's reading separately", async () => {
	api.status.mockResolvedValue(status({ configured: true, provider: "tavily" }));
	api.test.mockResolvedValue({ search: { success: true }, read: { success: true } });
	renderSection();

	expect(await screen.findByText(/Searches with your server's search and reads pages with Tavily/)).toBeTruthy();
	expect(screen.getByText("Search · your server")).toBeTruthy();
	expect(screen.queryByText("Search and reading · Tavily")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Test" }));

	expect(await screen.findByText("Reading works")).toBeTruthy();
	expect(screen.getByText("Search was tested with your server's search, and reading with Tavily.")).toBeTruthy();
});

it("keeps the connection's wording without SearXNG", async () => {
	api.status.mockResolvedValue(status({ configured: true, provider: "tavily", searxng: false }));
	api.test.mockResolvedValue({ search: { success: true }, read: { success: true } });
	renderSection();

	expect(await screen.findByText("Search and reading · Tavily")).toBeTruthy();
	expect(screen.getByText(/Searches and reads pages with Tavily/)).toBeTruthy();
	expect(screen.queryByText(/Your server provides search/)).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Test" }));
	expect(await screen.findByText("Key stored encrypted · tested just now")).toBeTruthy();
	expect(screen.queryByText(/Search was tested/)).toBeNull();
});

it("shows the built-in search as active above the search provider when nothing is set up", async () => {
	api.status.mockResolvedValue(status({ searxng: false, builtInSearch: true }));
	renderSection();

	expect(await screen.findByText("Built-in search")).toBeTruthy();
	expect(screen.getByText("Searches through DuckDuckGo · no account needed")).toBeTruthy();
	expect(screen.getAllByText("Active")).toHaveLength(2);
	expect(screen.getByText("Not connected · gives more reliable search and reads pages the reader can't")).toBeTruthy();
	expect(screen.getByRole("button", { name: "Set up" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
});

it("hides the built-in search once a service is set up", async () => {
	api.status.mockResolvedValue(status({ configured: true, provider: "tavily", searxng: false, builtInSearch: false }));
	renderSection();

	expect(await screen.findByText("Search and reading · Tavily")).toBeTruthy();
	expect(screen.queryByText("Built-in search")).toBeNull();
});

it("keeps today's search provider line when the server turns the built-in search off", async () => {
	api.status.mockResolvedValue(status({ search: false, searxng: false, builtInSearch: false }));
	renderSection();

	expect(await screen.findByText("Not connected · finds roles and reads pages the reader can't")).toBeTruthy();
	expect(screen.queryByText("Built-in search")).toBeNull();
});

it("points a blocked built-in search at a search service", async () => {
	api.status.mockResolvedValue(status({ searxng: false, builtInSearch: true }));
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ConfirmDialogProvider>
					<WebAccessAttention failure="rate-limit" />
				</ConfirmDialogProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);

	expect(
		await screen.findByText(
			/DuckDuckGo · Too many requests. Try again later. A search service gives more reliable results./,
		),
	).toBeTruthy();
	expect(screen.getByRole("button", { name: "Set up web access" })).toBeTruthy();
});

const personal = (overrides: object = {}) =>
	status({
		configured: true,
		provider: "searxng",
		apiUrl: "https://search.example.com/searxng",
		searxng: false,
		...overrides,
	});
const REFUSED =
	"Enter a public https address. A SearXNG on your own network can only be set by the server administrator.";

it("shows a personal SearXNG with its host, and its test as search only", async () => {
	const result = { search: { success: true }, read: { success: false, error: "unavailable" } };
	api.status.mockResolvedValue(personal({ testResult: result }));
	api.test.mockResolvedValue(result);
	renderSection();

	expect(await screen.findByText("Search · SearXNG")).toBeTruthy();
	expect(screen.getByText("search.example.com")).toBeTruthy();
	expect(
		screen.getByText(
			"Searches with your SearXNG and reads links with the built-in reader, whichever AI provider you use.",
		),
	).toBeTruthy();
	expect(screen.getByText("Reads the job links you save")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Test" }));
	await waitFor(() => expect(api.test).toHaveBeenCalled());
	expect(await screen.findByText("Search works")).toBeTruthy();
	expect(screen.queryByText("Reading failed")).toBeNull();
	expect(screen.queryByText("Needs attention")).toBeNull();
});

it("names both causes when SearXNG refuses the test", async () => {
	api.status.mockResolvedValue(personal());
	api.test.mockResolvedValue({
		search: { success: false, error: "auth" },
		read: { success: false, error: "unavailable" },
	});
	renderSection();
	fireEvent.click(await screen.findByRole("button", { name: "Test" }));
	expect(
		await screen.findByText(
			"SearXNG refused the search. Add json to search.formats in its settings, or check the access token.",
		),
	).toBeTruthy();
	expect(screen.getByText("Needs attention")).toBeTruthy();
});

it("says a personal SearXNG isn't used while the server provides search", async () => {
	api.status.mockResolvedValue(personal({ searxng: true }));
	renderSection();
	expect(await screen.findByText("Search · your server")).toBeTruthy();
	expect(
		screen.getByText("Your server provides search, so your SearXNG at search.example.com isn't used"),
	).toBeTruthy();
	expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
});

it.each([
	{ name: "a working search", search: { success: true }, shown: false },
	{ name: "a refused search", search: { success: false, error: "auth" }, shown: true },
])("asks for attention for $name only by its search", async ({ search, shown }) => {
	api.status.mockResolvedValue(personal({ testResult: { search, read: { success: false, error: "unavailable" } } }));
	const { container } = render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<ConfirmDialogProvider>
					<WebAccessAttention />
				</ConfirmDialogProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
	await waitFor(() => expect(api.status).toHaveBeenCalled());
	if (shown) expect(await screen.findByText(/SearXNG · SearXNG refused the search/)).toBeTruthy();
	else expect(container.textContent).toBe("");
});

it("blames the built-in reader, not SearXNG, for a page it couldn't read", async () => {
	api.status.mockResolvedValue(personal());
	renderSection(true, "read");
	expect(await screen.findByText(/Built-in reader · /)).toBeTruthy();
	expect(screen.queryByText(/SearXNG/)).toBeNull();
});

async function openSearxngForm(button: string) {
	fireEvent.click(await screen.findByRole("button", { name: button }));
	fireEvent.click(await screen.findByRole("radio", { name: "SearXNG" }));
	return screen.findByLabelText<HTMLInputElement>("Base URL (required)");
}

it("connects a SearXNG by its address, with the token optional", async () => {
	api.status.mockResolvedValue(status({ searxng: false }));
	renderSection();
	const url = await openSearxngForm("Set up");
	expect(screen.getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
		"Firecrawl",
		"Tavily",
		"Exa",
		"SearXNG",
	]);
	expect(screen.getByRole("link", { name: "Setup guide" }).getAttribute("href")).toBe(
		"https://docs.searxng.org/admin/settings/settings_search.html",
	);
	expect(screen.getByText("Your instance must allow JSON: add json to search.formats in its settings.")).toBeTruthy();
	const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save connection" });
	expect(save.disabled).toBe(true);
	fireEvent.change(url, { target: { value: "https://search.example.com" } });
	fireEvent.click(save);
	await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
	expect(api.save.mock.calls[0]?.[0]).toEqual({ provider: "searxng", apiUrl: "https://search.example.com" });
});

it("starts Change from the saved address, and asks for the token again at a new one", async () => {
	api.status.mockResolvedValue(personal());
	renderSection();
	const url = await openSearxngForm("Change");
	expect(url.value).toBe("https://search.example.com/searxng");
	const token = screen.getByLabelText<HTMLInputElement>("Access token (optional)");
	expect(token.placeholder).toBe("Leave empty to keep a saved token");
	// The same address in another spelling keeps the token on the server, so the form says so.
	fireEvent.change(url, { target: { value: "https://Search.example.com/searxng/search/" } });
	expect(token.placeholder).toBe("Leave empty to keep a saved token");
	expect(screen.queryByText(/A saved token isn't sent to a new base URL/)).toBeNull();
	fireEvent.change(token, { target: { value: "typed" } });
	fireEvent.change(url, { target: { value: "https://other.example.com" } });
	expect(token.value).toBe("");
	expect(screen.getByText(/A saved token isn't sent to a new base URL/)).toBeTruthy();
	fireEvent.change(token, { target: { value: "new-token" } });
	fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
	await waitFor(() => expect(api.save).toHaveBeenCalledOnce());
	expect(api.save.mock.calls[0]?.[0]).toEqual({
		provider: "searxng",
		apiUrl: "https://other.example.com",
		apiKey: "new-token",
	});
});

it("says why an address is refused: at once without https, or when the server refuses it", async () => {
	api.status.mockResolvedValue(status({ searxng: false }));
	api.save.mockRejectedValue(new ORPCError("BAD_REQUEST", { message: REFUSED }));
	renderSection();
	const url = await openSearxngForm("Set up");
	fireEvent.change(url, { target: { value: "http://example.com" } });
	expect(screen.queryByText(REFUSED)).toBeNull();
	fireEvent.blur(url);
	expect(screen.getByRole("alert").textContent).toBe(REFUSED);

	fireEvent.change(url, { target: { value: "https://192.168.1.10" } });
	expect(screen.queryByRole("alert")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
	expect((await screen.findByRole("alert")).textContent).toBe(REFUSED);
	expect(url.getAttribute("aria-invalid")).toBe("true");
});
