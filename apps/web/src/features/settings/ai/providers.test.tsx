// @vitest-environment happy-dom

import type { RouterOutput } from "@/libs/orpc/client";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmDialogProvider } from "@/hooks/use-confirm";
import { setAccountScope, invalidateAccountScope } from "@/libs/auth/account-scope";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	remove: vi.fn(),
	test: vi.fn(),
	create: vi.fn(),
	update: vi.fn(),
	setDefault: vi.fn(),
	flags: undefined as { personalAiProviders: boolean } | undefined,
}));

vi.mock("@/libs/orpc/client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/libs/orpc/client")>();
	return {
		...actual,
		orpc: {
			...actual.orpc,
			career: {
				...actual.orpc.career,
				schedules: { queryOptions: () => ({ queryKey: ["schedules"], queryFn: async () => [] }) },
			},
			resume: { list: { queryOptions: () => ({ queryKey: ["resumes"], queryFn: async () => [] }) } },
			applications: { listSummary: { queryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [] }) } },
			aiProviders: {
				list: {
					queryOptions: () => ({ queryKey: ["providers"], queryFn: api.list }),
					key: () => ["providers"],
				},
				delete: { mutationOptions: () => ({ mutationFn: api.remove }) },
				test: { mutationOptions: () => ({ mutationFn: api.test }) },
				create: { mutationOptions: () => ({ mutationFn: api.create }) },
				update: { mutationOptions: () => ({ mutationFn: api.update }) },
				setDefault: { mutationOptions: () => ({ mutationFn: api.setDefault }) },
			},
		},
	};
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(),
	useRouteContext: () => ({ session: { user: { timezone: "Europe/Berlin" } }, flags: api.flags }),
}));

i18n.loadAndActivate({ locale: "en", messages: {} });
const { ProvidersSection } = await import("./providers");

type SavedProvider = RouterOutput["aiProviders"]["list"][number];

const provider = (id: string, label: string, overrides: Partial<SavedProvider> = {}): SavedProvider => ({
	managed: false,
	budget: null,
	id,
	label,
	provider: "openai",
	model: "gpt-5",
	fastModel: null,
	capableModel: null,
	baseURL: null,
	enabled: true,
	isDefault: false,
	testStatus: "success",
	testError: null,
	testErrorKind: null,
	apiKeyPreview: "sk-…1234",
	apiKeyFingerprint: "a".repeat(64),
	recipientVersion: "b".repeat(64),
	reasoning: null,
	contextTokens: null,
	lastTestedAt: null,
	lastUsedAt: null,
	createdAt: new Date(),
	updatedAt: new Date(),
	...overrides,
});

function renderSection() {
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ConfirmDialogProvider>
					<ProvidersSection />
				</ConfirmDialogProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
}

const openDelete = (index: number) => {
	const trigger = screen.getAllByRole("button", { name: /^More for / })[index];
	if (!trigger) throw new Error("Missing provider options trigger");
	fireEvent.click(trigger);
};

beforeEach(() => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({})),
	);
	localStorage.clear();
	api.flags = { personalAiProviders: true };
	setAccountScope("ai-settings-account");
});
afterEach(() => {
	cleanup();
	invalidateAccountScope();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it("deletes a provider from the row menu only after Keep provider is declined", async () => {
	api.list.mockResolvedValue([provider("p1", "Fictional working connection", { isDefault: true })]);
	api.remove.mockResolvedValue(undefined);
	renderSection();

	expect(await screen.findByText("Fictional working connection")).toBeTruthy();
	openDelete(0);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));

	expect(await screen.findByText("Delete “Fictional working connection”?")).toBeTruthy();
	expect(
		screen.getByText(
			"Its saved key is deleted. Conversations that used it need another connection before you can continue them.",
		),
	).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Keep connection" }));
	expect(api.remove).not.toHaveBeenCalled();

	openDelete(0);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
	fireEvent.click(await screen.findByRole("button", { name: "Delete connection" }));
	await waitFor(() => expect(api.remove).toHaveBeenCalledWith({ id: "p1" }, expect.anything()));
});

it("removes the default row and shows the provider the server promoted", async () => {
	api.list
		.mockResolvedValueOnce([
			provider("p1", "Fictional working connection", { isDefault: true }),
			provider("p2", "Fictional backup connection"),
		])
		.mockResolvedValue([provider("p2", "Fictional backup connection", { isDefault: true })]);
	api.remove.mockResolvedValue(undefined);
	renderSection();

	expect(await screen.findByText("Fictional working connection")).toBeTruthy();
	openDelete(0);
	fireEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
	fireEvent.click(await screen.findByRole("button", { name: "Delete connection" }));

	await waitFor(() => expect(screen.queryByText("Fictional working connection")).toBeNull());
	expect(screen.getByText("Fictional backup connection")).toBeTruthy();
});

// A key typed for one vendor must not be sent to the vendor picked next.
it.each(["add", "edit"])("clears the typed key when the provider changes in %s", async (mode) => {
	api.list.mockResolvedValue([provider("p1", "Fictional working connection", { isDefault: true })]);
	renderSection();
	if (mode === "add") fireEvent.click(await screen.findByRole("button", { name: /^Add a connection/ }));
	else {
		await screen.findByText("Fictional working connection");
		openDelete(0);
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
	}
	const key = await screen.findByLabelText("API key");
	fireEvent.change(key, { target: { value: "sk-openai-secret" } });
	fireEvent.click(screen.getByRole("combobox", { name: "Provider" }));
	fireEvent.click(await screen.findByRole("option", { name: /Anthropic/ }));
	await waitFor(() => expect(screen.getByLabelText("API key")).toHaveValue(""));
});

it.each([
	["the model alone without a budget", null, "gpt-5"],
	["how much of it is used", 42, "gpt-5 · 42% of this month's budget used · starts again January 1"],
	["that nothing is used yet", 0, "gpt-5 · 0% of this month's budget used · starts again January 1"],
	["that it is used up", 100, "gpt-5 · This month's budget is used up · starts again January 1"],
])("the server's connection shows %s", async (_name, usedPercent, line) => {
	const budget = usedPercent === null ? null : { usedPercent, resetAt: new Date("2027-01-01T00:00:00.000Z") };
	api.list.mockResolvedValue([provider("server-ai", "Managed by your server", { managed: true, budget })]);
	renderSection();
	expect(await screen.findByText(line)).toBeTruthy();
	expect(screen.getByText("Managed by your server")).toBeTruthy();
});

const SERVER = provider("server-ai", "Server AI", { managed: true, model: "gpt-5-mini" });
const rowTitles = () =>
	screen.getAllByText(/^(Fictional .*|OpenAI|Add a connection)$/).map((element) => element.textContent);

it("lists the account's own connections, then the server's without a menu, then the row that adds one", async () => {
	api.list.mockResolvedValue([
		provider("p1", "Fictional first", { isDefault: true }),
		provider("p2", "Fictional second"),
		SERVER,
	]);
	renderSection();
	await screen.findByText("Managed by your server");
	expect(rowTitles()).toEqual(["Fictional first", "Fictional second", "OpenAI", "Add a connection"]);
	expect(screen.getAllByText("Default")).toHaveLength(1);
	expect(screen.getAllByRole("button", { name: /^More for / }).map((menu) => menu.getAttribute("aria-label"))).toEqual([
		"More for Fictional first",
		"More for Fictional second",
	]);
});

it("offers to add a connection beside the server's alone", async () => {
	api.list.mockResolvedValue([{ ...SERVER, isDefault: true }]);
	renderSection();
	await screen.findByText("Managed by your server");
	expect(rowTitles()).toEqual(["OpenAI", "Add a connection"]);
	fireEvent.click(screen.getByRole("button", { name: /^Add a connection/ }));
	expect(await screen.findByLabelText("API key")).toBeTruthy();
});

it("shows the server's connection alone when personal ones are turned off", async () => {
	api.flags = { personalAiProviders: false };
	api.list.mockResolvedValue([{ ...SERVER, isDefault: true }]);
	renderSection();
	await screen.findByText("Managed by your server");
	expect(rowTitles()).toEqual(["OpenAI"]);
	expect(screen.queryByRole("button")).toBeNull();
});

it("requires the Responses gateway URL and clears the key when the destination changes", async () => {
	api.list.mockResolvedValue([]);
	renderSection();
	fireEvent.click(await screen.findByRole("button", { name: /^Add a connection/ }));
	fireEvent.click(await screen.findByRole("combobox", { name: "Provider" }));
	fireEvent.click(await screen.findByRole("option", { name: /OpenAI Responses-compatible/ }));
	const url = await screen.findByLabelText("Base URL (required)");
	const model = screen.getByLabelText("Model");
	expect(model).toHaveValue("");
	fireEvent.change(model, { target: { value: "gateway/model" } });
	const save = screen.getByRole("button", { name: "Save and test" });
	expect(save).toBeDisabled();
	fireEvent.change(url, { target: { value: "https://first.example.test/v1" } });
	fireEvent.change(screen.getByLabelText("API key"), { target: { value: "first-key" } });
	fireEvent.change(url, { target: { value: "https://second.example.test/v1?token=value" } });
	expect(screen.getByLabelText("API key")).toHaveValue("");
	expect(save).toBeDisabled();
	fireEvent.change(url, { target: { value: "https://second.example.test/v1" } });
	expect(model).toHaveValue("gateway/model");
	expect(save).toBeEnabled();
});

it("shows a keyless gateway's test time without a key suffix", async () => {
	api.list.mockResolvedValue([
		provider("p1", "Fictional gateway", {
			provider: "openai-responses-compatible",
			apiKeyPreview: "",
			lastTestedAt: new Date(),
		}),
	]);
	renderSection();
	expect(await screen.findByText(/gpt-5 · tested/)).toBeTruthy();
	expect(screen.queryByText(/key ends in/)).toBeNull();
});

it("keeps the first successful connection's next steps across reloads until dismissed", async () => {
	let saved: SavedProvider[] = [];
	const connected = provider("first", "Fictional first connection", { isDefault: true });
	api.list.mockImplementation(async () => saved);
	api.create.mockResolvedValue({ ...connected, enabled: false, testStatus: "untested" });
	api.test.mockImplementation(async () => {
		saved = [connected];
		return connected;
	});
	const first = renderSection();
	fireEvent.click(await screen.findByRole("button", { name: /^Add a connection/ }));
	fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "fictional-test-key" } });
	fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-5" } });
	fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
	await screen.findByText("AI is ready");
	first.unmount();
	const reopened = renderSection();
	await screen.findByText("AI is ready");
	fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
	reopened.unmount();
	renderSection();
	await screen.findByText("Fictional first connection");
	expect(screen.queryByText("AI is ready")).toBeNull();
});

it("connects rejected-key feedback to the API key field", async () => {
	const { ProviderFieldsForm } = await import("./provider-fields");
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ProviderFieldsForm
					provider="openai"
					value={{
						label: "",
						apiKey: "invalid",
						model: "gpt-5",
						baseURL: "",
						fastModel: "",
						capableModel: "",
						reasoning: null,
					}}
					onChange={() => {}}
					keyError="The key was rejected. Check the key and test again."
				/>
			</QueryClientProvider>
		</I18nProvider>,
	);
	const key = screen.getByLabelText("API key");
	const error = screen.getByRole("alert");
	expect(key.getAttribute("aria-invalid")).toBe("true");
	expect(key.getAttribute("aria-describedby")).toBe(error.id);
	expect(error.parentElement).toBe(key.parentElement);
});
