// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { useConversationActions } from "./actions";
import { DorelConversation } from "./dorel-conversation";

const mocks = vi.hoisted(() => ({
	start: vi.fn(async () => ({ id: "thread-1" })),
	send: vi.fn(async function* () {
		yield 'data: {"type":"start","messageId":"reply"}\n\n';
		yield 'data: {"type":"finish"}\n\n';
	}),
	navigate: vi.fn(),
	webSearch: true,
}));

vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
	createLink: (component: unknown) => component,
	useNavigate: () => mocks.navigate,
	useRouteContext: () => ({
		session: { user: { id: "test-user", timezone: "UTC" } },
	}),
}));
vi.mock("@/libs/orpc/client", () => {
	const query = (key: string, data: () => unknown) => ({
		queryKey: [key],
		queryFn: async () => data(),
	});
	return {
		client: { agent: { threads: { start: mocks.start } } },
		streamClient: { agent: { messages: { send: mocks.send } } },
		orpc: {
			agent: {
				threads: {
					list: {
						key: () => ["threads"],
						queryKey: () => ["threads"],
						queryOptions: () =>
							query("threads", () => [
								{ id: "thread-1", scope: "career", aiProviderId: "provider-1", title: "New conversation" },
							]),
					},
					get: { queryOptions: () => query("thread", () => ({ messages: [], thread: {}, interrupted: [] })) },
				},
			},
			applications: { getById: { queryOptions: () => query("application", () => null) } },
			webAccess: {
				status: {
					key: () => ["web-access"],
					queryOptions: () => query("web-access", () => ({ search: mocks.webSearch })),
				},
			},
			ai: {
				capabilities: {
					queryOptions: () => query("capabilities", () => ({ nativeWebSearch: 0 })),
				},
			},
			career: {
				facts: { key: () => ["facts"], queryOptions: () => query("facts", () => []) },
				stories: { key: () => ["stories"], queryOptions: () => query("stories", () => []) },
				factGroups: { queryOptions: () => query("groups", () => []) },
				overrides: { queryOptions: () => query("overrides", () => []) },
				aiLimits: { queryOptions: () => query("limits", () => null) },
				opportunities: { queryOptions: () => query("opportunities", () => []) },
			},
		},
	};
});
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({
		queryKey: ["applications"],
		queryFn: async () => [],
	}),
}));
vi.mock("@/features/settings/ai/web-access", () => ({ WebAccessAttention: () => null }));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => {
	const provider = {
		id: "provider-1",
		label: "OpenAI",
		provider: "openai",
		enabled: true,
		testStatus: "success",
	};
	const providers = [provider, { ...provider, id: "provider-2", label: "Second provider" }];
	return {
		useHasUsableAiProvider: () => ({
			usableProviders: providers,
			hasUsableProvider: true,
			providers,
			isLoading: false,
		}),
	};
});

function Conversation() {
	const [threadId, setThreadId] = useState<string | null>(null);
	return (
		<DorelConversation
			threadId={threadId}
			summary={undefined}
			threads={{ isPending: false, isError: false, error: null, hasData: true, refetch: vi.fn() }}
			offerIds={[]}
			actions={useConversationActions()}
			onCreated={setThreadId}
		/>
	);
}

function mount() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<I18nProvider i18n={i18n}>
				<Conversation />
			</I18nProvider>
		</QueryClientProvider>,
	);
}

async function send(text: string, aiProviderId = "provider-1") {
	const input = screen.getByRole("textbox", { name: `Message ${ASSISTANT_NAME}` });
	await waitFor(() => expect(input).toBeEnabled());
	fireEvent.change(input, { target: { value: text } });
	fireEvent.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1), { timeout: 3000 });
	expect(mocks.start).toHaveBeenCalledWith({ scope: "career", aiProviderId });
}

const storedContext = () =>
	JSON.parse(localStorage.getItem("career-context:thread-1") ?? "{}") as {
		web?: boolean;
	};

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	mocks.webSearch = true;
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it("sends the selected context exactly once when storage is unavailable as the new thread opens", async () => {
	mount();
	vi.stubGlobal("localStorage", {
		getItem: () => null,
		setItem: () => {
			throw new Error("Storage unavailable");
		},
	});
	fireEvent.click(await screen.findByRole("button", { name: "Web research", pressed: false }));
	fireEvent.click(screen.getByRole("button", { name: /^Knowledge/, pressed: true }));
	fireEvent.click(screen.getByRole("button", { name: "Applications", pressed: true }));
	await send("Find public openings");
	expect(localStorage.getItem("career-context:thread-1")).toBeNull();
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({
			threadId: "thread-1",
			context: expect.objectContaining({ web: true, application: false, memory: false }),
			message: expect.objectContaining({ role: "user", parts: [{ type: "text", text: "Find public openings" }] }),
		}),
		expect.anything(),
	);
});

it("lets the first message in a new chat use web research", async () => {
	mount();
	fireEvent.click(await screen.findByRole("button", { name: "Web research", pressed: false }));
	fireEvent.click(screen.getByRole("button", { name: /^Connection: OpenAI/ }));
	fireEvent.click(await screen.findByRole("menuitem", { name: /Second provider/ }));
	await send("Which companies are hiring?", "provider-2");
	expect(storedContext().web).toBe(true);
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({ context: expect.objectContaining({ web: true }) }),
		expect.anything(),
	);
});

it("keeps web research off by default for the first message", async () => {
	mount();
	await screen.findByRole("button", { name: "Web research", pressed: false });
	await send("Hello");
	expect(storedContext().web).toBe(false);
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({ context: expect.objectContaining({ web: false }) }),
		expect.anything(),
	);
});

it("offers to set up web research when no search service is connected", async () => {
	mocks.webSearch = false;
	mount();
	expect(await screen.findByText("Web research · Set up")).toBeVisible();
});
