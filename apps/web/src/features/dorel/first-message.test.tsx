// @vitest-environment happy-dom
import type { Conversation as Thread } from "./conversations";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { useConversationActions } from "./actions";
import { ApplicationConversation } from "./application-conversation";
import { DorelConversation } from "./dorel-conversation";
import { pendingInputs, windowKey } from "./window-state";
import { setAccountScope, invalidateAccountScope } from "@/libs/auth/account-scope";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	update: vi.fn(),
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
		client: { agent: { threads: { start: mocks.start, update: mocks.update } } },
		streamClient: { agent: { messages: { send: mocks.send } } },
		orpc: {
			agent: {
				threads: {
					list: {
						key: () => ["threads"],
						queryKey: () => ["threads"],
						queryOptions: () =>
							query(
								"threads",
								() =>
									mocks.list() ?? [
										{ id: "thread-1", scope: "career", aiProviderId: "provider-1", title: "New conversation" },
									],
							),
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

type ConversationProps = { existing?: Thread };
function Conversation({ existing }: ConversationProps) {
	const [threadId, setThreadId] = useState<string | null>(null);
	return (
		<DorelConversation
			threadId={existing?.id ?? threadId}
			summary={existing}
			threads={{ isPending: false, isError: false, error: null, hasData: true, refetch: vi.fn() }}
			offerIds={[]}
			actions={useConversationActions()}
			onCreated={setThreadId}
			variant="page"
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
	invalidateAccountScope();
	sessionStorage.clear();
	pendingInputs.clear();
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

it.each(["cold", "warm"])("keeps a new draft's connection and outgoing sharing on a %s switch", async (mode) => {
	setAccountScope("test-user");
	const key = `${windowKey("test-user")}:input:conversation:new`;
	const selected = {
		owner: null,
		providerId: "provider-2",
		chips: { application: false, memory: false, web: false, offers: true },
	};
	sessionStorage.setItem(key, JSON.stringify(mode === "cold" ? selected : null));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const existing = {
		id: "existing",
		scope: "career",
		title: "Existing",
		aiProviderId: "provider-1",
		createdAt: new Date(),
		lastMessageAt: new Date(),
		unread: false,
		archivedAt: null,
	} as Thread;
	const page = (old: boolean) => (
		<QueryClientProvider client={queryClient}>
			<I18nProvider i18n={i18n}>
				<Conversation {...(old && { existing })} />
			</I18nProvider>
		</QueryClientProvider>
	);
	const view = render(page(mode === "cold"));
	if (mode === "warm") {
		fireEvent.click(await screen.findByRole("button", { name: /^Connection: OpenAI/ }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /Second provider/ }));
		for (const name of [/^Knowledge/, /^Applications/])
			fireEvent.click(screen.getByRole("button", { name, pressed: true }));
		fireEvent.change(screen.getByRole("textbox", { name: `Message ${ASSISTANT_NAME}` }), {
			target: { value: "Only this draft" },
		});
		view.rerender(page(true));
	}
	await screen.findByRole("button", { name: /^Connection: OpenAI/ });
	expect(await screen.findByRole("button", { name: "Applications", pressed: true })).toBeVisible();
	view.rerender(page(false));
	await screen.findByRole("button", { name: /^Connection: Second provider/ });
	for (const name of [/^Knowledge/, /^Applications/])
		expect(screen.getByRole("button", { name, pressed: false })).toBeVisible();
	expect(JSON.parse(sessionStorage.getItem(key) ?? "null")).toEqual(selected);
	await send("Only this draft", "provider-2");
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({ context: expect.objectContaining({ application: false, memory: false }) }),
		expect.anything(),
	);
});

it.each([false, true])(
	"keeps a chat draft but blocks sends after a failed connection refresh (popup %s)",
	async (followed) => {
		const thread = {
			id: "thread-1",
			scope: "application",
			applicationId: "job",
			archivedAt: null,
			lastMessageAt: new Date(),
			unread: false,
		};
		mocks.list
			.mockReset()
			.mockReturnValueOnce([{ ...thread, aiProviderId: "provider-1" }])
			.mockRejectedValueOnce(new Error("offline"))
			.mockReturnValueOnce([{ ...thread, aiProviderId: "provider-2" }]);
		const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={cache}>
				<I18nProvider i18n={i18n}>
					<ApplicationConversation
						application={{ id: "job", company: "Example", role: "Engineer", status: "saved" }}
						followed={followed}
						tab={undefined}
						modelSlot={document.body}
					/>
				</I18nProvider>
			</QueryClientProvider>,
		);
		const input = await screen.findByRole("textbox", { name: `Message ${ASSISTANT_NAME}` }, { timeout: 3000 });
		fireEvent.change(input, { target: { value: "Draft for the right connection" } });
		const sendButton = screen.getByRole("button", { name: "Send" });
		expect(sendButton).toBeEnabled();
		fireEvent.click(screen.getByRole("button", { name: /^Connection: OpenAI/ }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /Second provider/ }));
		await waitFor(() => expect(cache.getQueryState(["threads"])?.status).toBe("error"));
		expect(mocks.update).toHaveBeenCalledWith({ id: "thread-1", aiProviderId: "provider-2" });
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't refresh this conversation.");
		expect(sendButton).toBeDisabled();
		fireEvent.click(sendButton);
		fireEvent.keyDown(input, { key: "Enter" });
		expect(mocks.send).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await screen.findByRole("button", { name: /^Connection: Second provider/ });
		expect(screen.queryByRole("alert")).toBeNull();
		expect(input).toHaveValue("Draft for the right connection");
		expect(sendButton).toBeEnabled();
		fireEvent.click(sendButton);
		await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
	},
);
