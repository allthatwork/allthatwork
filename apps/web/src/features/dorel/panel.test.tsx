// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { domAnimation, LazyMotion } from "motion/react";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { ReportAttention } from "./attention";
import { useRead } from "./use-read";
import { useWindowStatus } from "./window-state";
import { setAccountScope } from "@/libs/auth/account-scope";

type Row = {
	unread?: boolean;
	id: string;
	title: string;
	scope: "career" | "application" | "document";
	applicationId: string | null;
	messageCount: number;
	editsProposed: number;
	editsAccepted: number;
	aiProviderId: string | null;
	providerLabel: string | null;
	lastMessageAt: Date;
	createdAt: Date;
	archivedAt: Date | null;
};

const api = vi.hoisted(() => ({
	breakpoint: "wide" as "mobile" | "tablet" | "desktop" | "wide",
	apple: true,
	/** The workspace the address shows, or false. */
	workspace: false as { applicationId: string; tab?: string } | false,
	onDorelPage: false,
	threads: [] as Row[],
	attention: { runs: [] as unknown[], unread: 0, total: 0 },
	starts: 0,
	navigations: [] as { to: string; params?: Record<string, string | undefined>; search?: Record<string, string> }[],
	hotkeys: new Map<string, { callback: () => void; enabled: boolean; name: string | undefined }>(),
	/** The size of the list's first page. */
	first: 5000,
	/** What was asked of the server, in order: the first page, or one conversation. */
	asked: [] as string[],
	failLookup: false,
}));

vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => (
		<a
			href="#link"
			className={props.className as string}
			onClick={(event) => {
				event.preventDefault();
				(props.onClick as (() => void) | undefined)?.();
				const { to, params, search } = props as unknown as (typeof api.navigations)[number];
				api.navigations.push({ to, ...(params ? { params } : {}), ...(search ? { search } : {}) });
			}}
		>
			{children}
		</a>
	),
	useNavigate: () => (options: { to: string; params?: Record<string, string | undefined> }) =>
		api.navigations.push(options),
	useRouteContext: () => ({ session: { user: { id: "account-1", timezone: "America/Los_Angeles" } } }),
	useMatchRoute: () => (options: { to: string }) =>
		options.to === "/dashboard/dorel" ? api.onDorelPage : options.to.includes("$applicationId") && api.workspace,
}));
vi.mock("@tanstack/react-hotkeys", () => ({
	useHotkey: (keys: string, callback: () => void, options: { enabled?: boolean; meta?: { name?: string } }) =>
		api.hotkeys.set(keys, { callback, enabled: options.enabled ?? true, name: options.meta?.name }),
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@reactive-resume/ui/components/kbd", async (original) => ({
	...(await original<typeof import("@reactive-resume/ui/components/kbd")>()),
	isApple: () => api.apple,
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: () => {} } }));
vi.mock("@reactive-resume/schema/career", async (original) => ({
	...(await original<typeof import("@reactive-resume/schema/career")>()),
	get THREAD_LIST_MAX() {
		return api.first;
	},
}));
vi.mock("@/libs/orpc/client", () => {
	const list = {
		key: () => ["threads", "list"],
		queryKey: () => ["threads", "list", ""],
		queryOptions: ({ input: { id, query = "" } = {} }: { input?: { id?: string; query?: string } } = {}) => ({
			queryKey: id === undefined ? ["threads", "list", query] : ["threads", "list", "id", id],
			queryFn: async () => {
				api.asked.push(id ?? "first");
				if (id !== undefined && api.failLookup) throw new Error("offline");
				const rows = id === undefined ? api.threads.slice(0, api.first) : api.threads.filter((row) => row.id === id);
				return rows.map((row) => ({ ...row }));
			},
		}),
	};
	return {
		orpc: {
			agent: {
				threads: {
					attention: {
						key: () => ["attention"],
						queryOptions: () => ({ queryKey: ["attention"], queryFn: async () => api.attention }),
					},
					key: () => ["threads"],
					list,
				},
			},
		},
		client: {
			agent: {
				threads: {
					// The server's find-or-create: an application has one live conversation.
					start: async (input: { scope: "application"; applicationId: string }) => {
						await new Promise((resolve) => setTimeout(resolve, 5));
						const live = api.threads.find(
							(row) => row.scope === "application" && row.applicationId === input.applicationId && !row.archivedAt,
						);
						if (live) return { ...live };
						api.starts++;
						const row: Row = {
							id: `conversation-${api.starts}`,
							title: "",
							scope: "application",
							applicationId: input.applicationId,
							messageCount: 0,
							editsProposed: 0,
							editsAccepted: 0,
							aiProviderId: "provider-1",
							providerLabel: "Demo",
							lastMessageAt: new Date(),
							createdAt: new Date(),
							archivedAt: null,
						};
						api.threads.push(row);
						return { ...row };
					},
					update: async ({ id, read }: { id: string; read?: boolean }) => {
						const thread = api.threads.find((row) => row.id === id);
						if (read && thread?.unread) {
							thread.unread = false;
							api.attention = { ...api.attention, unread: api.attention.unread - 1 };
						}
						return {};
					},
				},
			},
		},
	};
});
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({
		queryKey: ["applications"],
		queryFn: async () => [
			{ id: "app-1", company: "Halden Robotics", role: "Platform Engineer", status: "saved" },
			{ id: "app-2", company: "Tessel Grid", role: "Release Engineer", status: "applied" },
		],
	}),
}));
// The chat itself is Coach's, tested on its own: here Send starts the conversation the way it does (the first message
// creates it, unless the conversation is already there), and the composer's draft is named by its key.
vi.mock("@/features/career/coach-thread", async (original) => ({
	...(await original<typeof import("@/features/career/coach-thread")>()),
	CoachThread: (props: {
		threadId: string | null;
		unread?: boolean;
		draftKey?: string;
		createThread: () => Promise<string>;
		onThreadCreated: (id: string, text: string) => void;
		header: (messages: []) => ReactNode;
		placeholder: string;
		closed?: ReactNode;
		chips: ReactNode;
		variant: "page" | "sheet";
	}) => {
		useRead(props.threadId ?? "", props.unread ? "shown" : undefined);
		return (
			<div
				data-testid="chat"
				data-thread={props.threadId ?? "none"}
				data-draft={props.draftKey ?? ""}
				data-look={props.variant}
			>
				{props.header([])}
				{props.chips}
				{props.closed ?? <textarea aria-label={props.placeholder} />}
				<button
					type="button"
					onClick={async () => props.onThreadCreated(props.threadId ?? (await props.createThread()), "Hello")}
				>
					Send
				</button>
			</div>
		);
	},
	useCoachKnowledge: () => ({ kept: 3, isPending: false, isError: false, retry: () => {} }),
	useWebSearch: () => ({ status: {}, canSearch: false }),
	WebResearchChip: () => null,
}));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({
		usableProviders: [{ id: "provider-1", label: "Demo" }],
		providers: [],
		hasUsableProvider: true,
		isLoading: false,
		isUnavailable: false,
		error: null,
		retry: () => {},
	}),
}));
vi.mock("@/features/assistant/chat-chrome", () => ({
	ModelMenu: () => <button type="button" aria-label="Connection: Demo" />,
	ChatWelcome: () => null,
}));
vi.mock("@/features/assistant/connection-notice", () => ({ ConnectionNotice: () => null }));
vi.mock("@/features/assistant/provider-setup", () => ({ SetUpAi: () => null }));
vi.mock("@/features/ai/set-up-ai", () => ({ SetUpAi: () => null }));
vi.mock("@/features/settings/ai/web-access", () => ({ WebAccessAttention: () => null }));
vi.mock("@/features/settings/integrations/ai-provider-load-state", () => ({ AiProviderLoadState: () => null }));
vi.mock("@/features/career/prepare-now", () => ({ PracticeHandoff: () => null }));
vi.mock("./starters", () => ({ DorelWelcome: () => <p>What should we work on?</p> }));

const { DorelButton } = await import("./button");
const { DorelDock, useDorelHost } = await import("./dock");
const { openDorelPanel, useDorelPanel } = await import("./store");
const { PanelConversations } = await import("./panel");
const { WindowFrameContext } = await import("./window-frame");
const { ApplicationConversation } = await import("./application-conversation");

/** What the dashboard shell does: a page header's button, the host and its ⌘J. */
function Shell() {
	const host = useDorelHost();
	return (
		<>
			<main data-design="main">
				<p>The page beside the panel</p>
			</main>
			<DorelButton />
			<DorelDock context={host.context} shown={host.shown} />
		</>
	);
}

let client: QueryClient;
const tree = () => (
	<I18nProvider i18n={i18n}>
		<QueryClientProvider client={client}>
			<ReportAttention>
				<Shell />
			</ReportAttention>
		</QueryClientProvider>
	</I18nProvider>
);
// With the app's motion, so the drawer really slides, and takes its time leaving.
const moving = () => <LazyMotion features={domAnimation}>{tree()}</LazyMotion>;
const show = () => render(tree());

const row = (id: string, title: string, extra: Partial<Row> = {}): Row => ({
	id,
	title,
	scope: "career",
	applicationId: null,
	messageCount: 2,
	editsProposed: 0,
	editsAccepted: 0,
	aiProviderId: "provider-1",
	providerLabel: "Demo",
	lastMessageAt: new Date("2026-12-17T18:00:00Z"),
	createdAt: new Date("2026-12-17T18:00:00Z"),
	archivedAt: null,
	...extra,
});

const button = () => screen.getByRole("button", { name: "Dorel" });
const panel = () => screen.findByRole("region", { name: "Dorel" });
const chat = () => screen.getByTestId("chat");
const shortcut = () => {
	const hotkey = api.hotkeys.get("Mod+J");
	if (!hotkey) throw new Error("⌘J isn't registered");
	return hotkey;
};
/** The application's conversations, on the server. */
const conversationsOf = (applicationId: string) =>
	api.threads.filter((item) => item.scope === "application" && item.applicationId === applicationId);

beforeAll(async () => {
	// Keep the first interaction assertion independent of the cold transform of the lazy panel and its imports.
	await import("./panel");
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	api.attention = { runs: [], unread: 0, total: 0 };
	api.breakpoint = "wide";
	api.apple = true;
	api.workspace = false;
	api.onDorelPage = false;
	api.threads = [];
	api.starts = 0;
	api.navigations = [];
	api.hotkeys.clear();
	api.first = 5000;
	api.asked = [];
	api.failLookup = false;
	localStorage.clear();
	sessionStorage.clear();
	useDorelPanel.setState({ open: false, tab: "conversations", conversation: null, selected: null, focus: false });
});
afterEach(() => {
	cleanup();
	client.clear();
});

describe("the button", () => {
	it("shows the own-window tag with no second panel", () => {
		useWindowStatus.setState({ away: true });
		try {
			show();
			expect(
				within(screen.getByRole("button", { name: "Dorel, in its own window" })).getByText("In its own window"),
			).toBeInTheDocument();
			expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
		} finally {
			act(() => useWindowStatus.setState({ away: false }));
		}
	});
	it("opens the panel on Conversations where the page has no application, and closes it again", async () => {
		show();
		expect(button()).toHaveAttribute("aria-expanded", "false");
		fireEvent.click(button());
		expect(button()).toHaveAttribute("aria-expanded", "true");
		const region = await panel();
		expect(within(region).queryByRole("tab", { name: "This application" })).toBeNull();
		expect(within(region).getByRole("tab", { name: "Conversations" })).toHaveAttribute("aria-selected", "true");
		await waitFor(() => expect(region).toHaveFocus());

		fireEvent.click(button());
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
		expect(button()).toHaveAttribute("aria-expanded", "false");
	});

	it("opens on This application on an application", async () => {
		api.workspace = { applicationId: "app-1", tab: "fit" };
		show();
		fireEvent.click(button());
		const region = await panel();
		expect(within(region).getByRole("tab", { name: "This application" })).toHaveAttribute("aria-selected", "true");
		expect(await within(region).findByText(/Halden Robotics, Platform Engineer\./)).toBeInTheDocument();
		expect(within(region).getByRole("textbox", { name: "Ask about this application…" })).toBeInTheDocument();
	});

	it("is the same panel as a full-screen sheet on a phone", async () => {
		api.breakpoint = "mobile";
		api.workspace = { applicationId: "app-1" };
		show();
		fireEvent.click(button());
		const region = await panel();
		expect(within(region).getByRole("tab", { name: "This application" })).toBeInTheDocument();
		expect(within(region).getByRole("tab", { name: "Conversations" })).toBeInTheDocument();
		expect(region.closest(".fixed")).toHaveClass("inset-0");
	});
});

describe("closing", () => {
	it("closes with Esc from inside the panel and hands focus back to the button", async () => {
		show();
		fireEvent.click(button());
		const region = await panel();
		fireEvent.keyDown(within(region).getByRole("tab", { name: "Conversations" }), { key: "Escape" });
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
		await waitFor(() => expect(button()).toHaveFocus());
	});

	it("leaves Esc to what inside the panel took it first", async () => {
		show();
		fireEvent.click(button());
		const region = await panel();
		const tab = within(region).getByRole("tab", { name: "Conversations" });
		tab.addEventListener("keydown", (event) => event.preventDefault());
		fireEvent.keyDown(tab, { key: "Escape" });
		expect(screen.getByRole("region", { name: "Dorel" })).toBeInTheDocument();
	});

	it("closes the drawer with a press on the page beside it, and not with one inside it", async () => {
		api.breakpoint = "tablet";
		show();
		fireEvent.click(button());
		const region = await panel();
		fireEvent.pointerDown(within(region).getByRole("tab", { name: "Conversations" }));
		expect(useDorelPanel.getState().open).toBe(true);
		fireEvent.pointerDown(screen.getByText("The page beside the panel"));
		expect(useDorelPanel.getState().open).toBe(false);
	});

	it("stays open on a press on the page when docked beside it", async () => {
		show();
		fireEvent.click(button());
		await panel();
		fireEvent.pointerDown(screen.getByText("The page beside the panel"));
		expect(useDorelPanel.getState().open).toBe(true);
	});

	it("closes with Close", async () => {
		show();
		fireEvent.click(button());
		fireEvent.click(within(await panel()).getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
	});
});

describe("⌘J", () => {
	it("toggles the panel on a Mac, and is listed under the name", async () => {
		const view = show();
		expect(shortcut()).toMatchObject({ enabled: true, name: "Dorel" });
		act(() => shortcut().callback());
		view.rerender(tree());
		expect(await panel()).toBeInTheDocument();
		act(() => shortcut().callback());
		view.rerender(tree());
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
	});

	it("only closes elsewhere, where Ctrl+J is the browser's Downloads", async () => {
		api.apple = false;
		const view = show();
		expect(shortcut().enabled).toBe(false);
		fireEvent.click(button());
		view.rerender(tree());
		expect(shortcut().enabled).toBe(true);
	});

	it("opens This application on an application, whose first message starts its one conversation", async () => {
		api.workspace = { applicationId: "app-1" };
		const view = show();
		act(() => shortcut().callback());
		view.rerender(tree());
		const send = await within(await panel()).findByRole("button", { name: "Send" });
		fireEvent.click(send);
		await waitFor(() => expect(chat()).toHaveAttribute("data-thread", "conversation-1"));
		fireEvent.click(send);
		await waitFor(() => expect(conversationsOf("app-1")).toHaveLength(1));
	});

	it("does nothing on Dorel's page", () => {
		api.onDorelPage = true;
		show();
		expect(shortcut().enabled).toBe(false);
	});
});

describe("never shown twice", () => {
	it("is closed on Dorel's page, also after a reload with the panel kept open", async () => {
		sessionStorage.setItem(
			"dorel-panel",
			JSON.stringify({ state: { open: true, tab: "conversations", conversation: null }, version: 0 }),
		);
		await useDorelPanel.persist.rehydrate();
		expect(useDorelPanel.getState().open).toBe(true);
		api.onDorelPage = true;
		show();
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
		await waitFor(() => expect(useDorelPanel.getState().open).toBe(false));
	});

	it("goes at once, without sliding out over Dorel's page, when the drawer is open", async () => {
		api.breakpoint = "tablet";
		const view = render(moving());
		// In at once (as ⌘J opens it), so only the way out could take time.
		act(() => openDorelPanel(true));
		const region = await panel();
		expect(region.closest(".fixed")).toHaveClass("w-[400px]");
		act(() => useDorelPanel.setState({ instant: false }));
		api.onDorelPage = true;
		view.rerender(moving());
		// No waiting: the drawer's exit motion would leave it on screen for its 220ms.
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
		expect(region.isConnected).toBe(false);
	});

	it("closes when the user goes to Dorel's page with the panel open, and stays closed after", async () => {
		const view = show();
		fireEvent.click(button());
		await panel();
		api.onDorelPage = true;
		view.rerender(tree());
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
		api.onDorelPage = false;
		view.rerender(tree());
		expect(screen.queryByRole("region", { name: "Dorel" })).toBeNull();
	});
});

describe("This application", () => {
	it("follows the page, keeps one conversation per application, and each its own draft", async () => {
		api.workspace = { applicationId: "app-1" };
		const view = show();
		fireEvent.click(button());
		const region = await panel();
		await within(region).findByText(/Halden Robotics/);
		expect(chat()).toHaveAttribute("data-draft", "application:app-1");
		fireEvent.click(within(region).getByRole("button", { name: "Send" }));
		await waitFor(() => expect(chat()).toHaveAttribute("data-thread", "conversation-1"));

		api.workspace = { applicationId: "app-2" };
		view.rerender(tree());
		await within(region).findByText(/Tessel Grid, Release Engineer\./);
		expect(chat()).toHaveAttribute("data-thread", "none");
		expect(chat()).toHaveAttribute("data-draft", "application:app-2");

		api.workspace = { applicationId: "app-1" };
		view.rerender(tree());
		await within(region).findByText(/Halden Robotics/);
		expect(chat()).toHaveAttribute("data-thread", "conversation-1");
		fireEvent.click(within(region).getByRole("button", { name: "Send" }));
		await waitFor(() => expect(conversationsOf("app-1")).toHaveLength(1));
		expect(conversationsOf("app-2")).toHaveLength(0);
	});

	it("starts one conversation when a second message goes before the first one's reply", async () => {
		api.workspace = { applicationId: "app-1" };
		show();
		fireEvent.click(button());
		const send = await within(await panel()).findByRole("button", { name: "Send" });
		fireEvent.click(send);
		fireEvent.click(send);
		await waitFor(() => expect(chat()).toHaveAttribute("data-thread", "conversation-1"));
		expect(conversationsOf("app-1")).toHaveLength(1);
		const listed = client.getQueryData<Row[]>(["threads", "list", ""]) ?? [];
		expect(listed.filter((item) => item.applicationId === "app-1")).toHaveLength(1);
	});

	it("shows the application's live conversation, never an archived one", async () => {
		api.threads = [
			row("old", "Older", { scope: "application", applicationId: "app-1", archivedAt: new Date() }),
			row("live", "Live", { scope: "application", applicationId: "app-1" }),
		];
		api.workspace = { applicationId: "app-1" };
		show();
		fireEvent.click(button());
		await within(await panel()).findByText(/Halden Robotics/);
		await waitFor(() => expect(chat()).toHaveAttribute("data-thread", "live"));
	});

	it("follows the application selected on Applications, and leaves with it", async () => {
		show();
		act(() => useDorelPanel.setState({ selected: "app-2" }));
		fireEvent.click(button());
		const region = await panel();
		expect(await within(region).findByText(/Tessel Grid/)).toBeInTheDocument();
		act(() => useDorelPanel.setState({ selected: null }));
		await waitFor(() => expect(within(region).queryByRole("tab", { name: "This application" })).toBeNull());
		expect(within(region).getByRole("tab", { name: "Conversations" })).toHaveAttribute("aria-selected", "true");
	});
});

describe("Conversations", () => {
	it("opens on the conversation you were last in, with Back to the list where its row is marked", async () => {
		api.threads = [row("call", "Should I take the call?"), row("salary", "Salary range")];
		localStorage.setItem("dorel-last:account-1", "call");
		show();
		fireEvent.click(button());
		const region = await panel();
		expect(await within(region).findByRole("heading", { name: "Should I take the call?" })).toBeInTheDocument();
		fireEvent.click(within(region).getByRole("button", { name: "Back to Conversations" }));
		const list = await within(region).findByRole("navigation", { name: "Conversations" });
		const marked = within(list)
			.getAllByRole("button")
			.filter((item) => item.getAttribute("aria-current") === "page");
		expect(marked.map((item) => item.textContent)).toEqual(["Should I take the call?"]);
		expect(within(list).getByRole("button", { name: "New chat" })).toBeInTheDocument();
	});

	it("opens a chat from the list in the panel, and a resume's conversation in its editor", async () => {
		api.threads = [row("chat", "A chat"), row("resume", "Resume edits", { scope: "document" })];
		useDorelPanel.setState({ conversation: "list" });
		show();
		act(() => useDorelPanel.setState({ open: true }));
		const list = await within(await panel()).findByRole("navigation", { name: "Conversations" });
		fireEvent.click(within(list).getByRole("button", { name: "Resume edits" }));
		expect(api.navigations).toEqual([{ to: "/agent/$threadId", params: { threadId: "resume" } }]);
		fireEvent.click(within(list).getByRole("button", { name: "A chat" }));
		expect(await screen.findByRole("heading", { name: "A chat" })).toBeInTheDocument();
		expect(localStorage.getItem("dorel-last:account-1")).toBe("chat");
	});

	it("keeps the view it was on through a reload", async () => {
		api.threads = [row("call", "Should I take the call?")];
		show();
		fireEvent.click(button());
		const region = await panel();
		fireEvent.click(await within(region).findByRole("button", { name: "Back to Conversations" }));
		await within(region).findByRole("navigation", { name: "Conversations" });
		cleanup();
		const stored = sessionStorage.getItem("dorel-panel") ?? "{}";
		expect((JSON.parse(stored) as { state?: unknown }).state).toEqual({
			open: true,
			tab: "application",
			conversation: "list",
		});

		// A reload: the page starts from nothing and reads the browser tab's storage.
		useDorelPanel.setState({ open: false, conversation: null });
		sessionStorage.setItem("dorel-panel", stored);
		await useDorelPanel.persist.rehydrate();
		show();
		expect(await within(await panel()).findByRole("navigation", { name: "Conversations" })).toBeInTheDocument();
	});
});

describe("one look", () => {
	const knowledge = () => within(chat()).getByRole("button", { name: /^Knowledge/ });

	it("uses the compact look and a plain Knowledge chip in both tabs", async () => {
		api.workspace = { applicationId: "app-1" };
		api.threads = [row("call", "Should I take the call?")];
		show();
		fireEvent.click(button());
		const region = await panel();
		await within(region).findByText(/Halden Robotics/);
		expect(chat()).toHaveAttribute("data-look", "sheet");
		const chip = knowledge();
		expect(chip).toHaveAccessibleName("Knowledge");

		fireEvent.click(within(region).getByRole("tab", { name: "Conversations" }));
		await within(region).findByRole("heading", { name: "Should I take the call?" });
		expect(chat()).toHaveAttribute("data-look", "sheet");
		expect(knowledge()).toHaveAccessibleName("Knowledge");
		expect(knowledge().className).toBe(chip.className);
		// A career chat keeps its own chips.
		const applications = within(chat()).getByRole("button", { name: "Applications" });
		fireEvent.focus(applications);
		expect(
			await screen.findByText(
				`Summaries of your applications, and the saved postings ${ASSISTANT_NAME} reads to compare them`,
			),
		).toBeInTheDocument();
	});

	it.each([
		["the wide window", <p key="list">The list</p>, "page", "Knowledge · 3 facts"],
		["the narrow window", null, "sheet", "Knowledge"],
	])("in %s shows a conversation as Dorel's page or the panel does", async (_name, list, look, label) => {
		api.threads = [row("call", "Should I take the call?")];
		useDorelPanel.setState({ conversation: "call" });
		const frame = {
			actions: null,
			choose: () => {},
			banner: null,
			list,
			manual: undefined,
			openDocument: () => {},
		};
		render(
			<I18nProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<WindowFrameContext value={frame}>
						<PanelConversations modelSlot={null} />
					</WindowFrameContext>
				</QueryClientProvider>
			</I18nProvider>,
		);
		await screen.findByRole("heading", { name: "Should I take the call?" });
		expect(chat()).toHaveAttribute("data-look", look);
		expect(knowledge()).toHaveAccessibleName(label);
	});

	it.each([
		["the wide window", <p key="list">The list</p>, "page", "Knowledge · 3 facts"],
		["the narrow window", null, "sheet", "Knowledge"],
	])("in %s shows This application the same way", async (_name, list, look, label) => {
		api.threads = [row("build", "Build", { scope: "application", applicationId: "app-1" })];
		const frame = {
			actions: null,
			choose: () => {},
			banner: null,
			list,
			manual: undefined,
			openDocument: () => {},
		};
		render(
			<I18nProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<WindowFrameContext value={frame}>
						<ApplicationConversation
							application={{ id: "app-1", company: "Halden Robotics", role: "Platform Engineer", status: "saved" }}
							tab={undefined}
							modelSlot={null}
						/>
					</WindowFrameContext>
				</QueryClientProvider>
			</I18nProvider>,
		);
		expect(await screen.findByTestId("chat")).toHaveAttribute("data-look", look);
		expect(knowledge()).toHaveAccessibleName(label);
	});
});

it("gives waiting runs priority over new conversations and links both companies from the short line", async () => {
	api.attention = { unread: 3, total: 0, runs: [] };
	show();
	const toggle = await screen.findByRole("button", { name: "Dorel, 3 new" });
	expect(toggle).toHaveTextContent("3 new");
	api.attention = {
		unread: 3,
		total: 2,
		runs: [
			{ threadId: "p", company: "Fennel Labs", run: { id: "p" } },
			{ threadId: "f", company: "Orrin Systems", run: { id: "f" } },
		],
	};
	api.threads = [row("p", "Fennel"), row("f", "Orrin")];
	await act(() => client.invalidateQueries({ queryKey: ["attention"] }));
	await waitFor(() => expect(toggle).toHaveAccessibleName("Dorel, 2 need you"));
	expect(toggle).toHaveTextContent("Needs you");
	fireEvent.click(toggle);
	const line = await screen.findByText("2 runs are waiting for you:");
	expect(line.parentElement?.textContent).toBe("2 runs are waiting for you: Fennel Labs and Orrin Systems.");
	fireEvent.click(screen.getByRole("button", { name: "Orrin Systems" }));
	await waitFor(() => expect(chat()).toHaveAttribute("data-thread", "f"));
});

it("leaves a listed report unread until opened, then clears its dot and lowers the header count", async () => {
	setAccountScope("account-1");
	api.attention.unread = 2;
	api.threads = [row("report", "The new package", { unread: true }), row("second", "Another report", { unread: true })];
	useDorelPanel.setState({ open: true, tab: "conversations", conversation: "list" });
	show();
	expect(await screen.findByRole("button", { name: "Dorel, 2 new" })).toBeVisible();
	expect(screen.getAllByRole("img", { name: "New since you read it" })).toHaveLength(2);
	fireEvent.click(screen.getByRole("button", { name: "The new package" }));
	await screen.findByRole("button", { name: "Dorel, 1 new" });
	fireEvent.click(screen.getByRole("button", { name: "Back to Conversations" }));
	expect(screen.getAllByRole("img", { name: "New since you read it" })).toHaveLength(1);
	expect(api.threads.map((t) => t.unread)).toEqual([false, true]);
});

it.each([
	["wide", true],
	["tablet", true],
	// There the panel is the whole screen, so it makes way for the page.
	["mobile", false],
] as const)("opens Build for a waiting run without a conversation and starts none (%s)", async (breakpoint, open) => {
	setAccountScope("account-1");
	api.breakpoint = breakpoint;
	api.threads = [row("old", "Halden", { scope: "application", applicationId: "app-1", archivedAt: new Date() })];
	api.attention = {
		unread: 0,
		total: 4,
		runs: [{ applicationId: "app-1", company: "Halden Robotics", threadId: null, run: { id: "r" } }],
	};
	show();
	fireEvent.click(await screen.findByRole("button", { name: "Dorel, 4 need you" }));
	expect(await screen.findByRole("status")).toHaveTextContent(
		"4 runs are waiting for you: Halden Robotics and 3 more.",
	);
	fireEvent.click(screen.getByRole("link", { name: "Halden Robotics" }));
	expect(api.navigations).toEqual([
		{
			to: "/dashboard/applications/$applicationId/{-$tab}",
			params: { applicationId: "app-1", tab: undefined },
			search: { show: "build" },
		},
	]);
	expect(useDorelPanel.getState().open).toBe(open);
	expect(api.starts).toBe(0);
	expect(api.threads.map((thread) => [thread.id, thread.archivedAt !== null])).toEqual([["old", true]]);
	expect(screen.getByRole("button", { name: "Dorel, 4 need you" })).toBeInTheDocument();
});

describe("a conversation past the first page", () => {
	beforeEach(() => {
		api.first = 1;
		api.threads = [row("newest", "The newest chat"), row("older", "An older chat")];
		useDorelPanel.setState({ open: true, tab: "conversations", conversation: "older" });
	});
	const list = () => screen.findByRole("navigation", { name: "Conversations" });

	it("opens by its ID, without reading the full list again", async () => {
		show();
		expect(await screen.findByRole("heading", { name: "An older chat" })).toBeInTheDocument();
		expect(chat()).toHaveAttribute("data-thread", "older");
		expect(api.asked).toEqual(["first", "older"]);
	});

	it("shows the list when it is gone", async () => {
		useDorelPanel.setState({ conversation: "deleted-since" });
		show();
		expect(await list()).toBeInTheDocument();
		expect(useDorelPanel.getState().conversation).toBe("list");
		expect(api.asked).toEqual(["first", "deleted-since"]);
	});

	it("offers Retry and Back when the lookup fails", async () => {
		api.failLookup = true;
		show();
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Couldn't load conversations. Try again.");
		expect(useDorelPanel.getState().conversation).toBe("older");
		expect(screen.getByRole("button", { name: "Back to Conversations" })).toBeInTheDocument();
		api.failLookup = false;
		fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		expect(await screen.findByRole("heading", { name: "An older chat" })).toBeInTheDocument();
		expect(api.asked).toEqual(["first", "older", "older"]);
	});

	it("in the separate window opens a resume's with its resume, and shows the list elsewhere", async () => {
		api.threads.push(Object.assign(row("edits", "Resume edits", { scope: "document" }), { workingResumeId: "resume" }));
		useDorelPanel.setState({ conversation: "edits" });
		const openDocument = vi.fn();
		const frame = { actions: null, choose: () => {}, banner: null, list: null, manual: undefined, openDocument };
		const inside = (value: typeof frame | null) => (
			<I18nProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<WindowFrameContext value={value}>
						<PanelConversations modelSlot={null} />
					</WindowFrameContext>
				</QueryClientProvider>
			</I18nProvider>
		);
		const view = render(inside(frame));
		await waitFor(() => expect(openDocument).toHaveBeenCalledOnce());
		expect(openDocument.mock.calls[0]?.[0]).toMatchObject({ id: "edits", workingResumeId: "resume" });
		expect(useDorelPanel.getState().conversation).toBe("edits");
		view.unmount();
		render(inside(null));
		expect(await list()).toBeInTheDocument();
		expect(openDocument).toHaveBeenCalledOnce();
	});
});

it("refreshes a stale panel list before opening a waiting link to a new conversation", async () => {
	api.threads = [row("old", "An older chat")];
	api.attention = {
		unread: 0,
		total: 1,
		runs: [{ threadId: "late", applicationId: "job", company: "Fennel Labs", run: { id: "run" } }],
	};
	useDorelPanel.setState({ open: true, tab: "conversations", conversation: "list" });
	show();
	await screen.findByRole("button", { name: "An older chat" });
	api.threads.push(row("late", "New build", { scope: "application", applicationId: "job" }));
	fireEvent.click(screen.getByRole("button", { name: "Fennel Labs" }));
	await waitFor(() => expect(chat()).toHaveAttribute("data-thread", "late"));
});
