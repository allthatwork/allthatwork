// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { ReportAttention } from "./attention";

type Row = {
	run?: import("./conversations").Conversation["run"];
	unread?: boolean;
	procedure?: string | null;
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
	/** The words its messages hold, for the search. */
	text: string;
};

const api = vi.hoisted(() => ({
	breakpoint: "wide" as "mobile" | "tablet" | "desktop" | "wide",
	threads: [] as Row[],
	attention: { runs: [] as unknown[], total: 0, unread: 0 },
	navigations: [] as { to: string; params?: Record<string, string | undefined> }[],
	go: (_to: string, _params?: Record<string, string | undefined>) => {},
	update: vi.fn(),
	toasts: [] as { description: string; actionProps?: { children: string; onClick: () => void } }[],
	/** The size of the list's first page, and of one older page. */
	first: 5000,
	older: 100,
	/** What was asked of the server, in order: the whole first page, one conversation, or an older page. */
	asked: [] as string[],
	/** The next lookup or older page waits for this, or fails. */
	gate: null as Promise<void> | null,
	fail: null as "lookup" | "older" | null,
	starts: 0,
	connections: [] as { id: string; label: string }[],
}));

const href = (to: string, params: Record<string, string | undefined> = {}) =>
	to
		.replace("$applicationId", params.applicationId ?? "")
		.replace("/{-$tab}", params.tab ? `/${params.tab}` : "")
		.replace("/{-$conversationId}", params.conversationId ? `/${params.conversationId}` : "")
		.replace("$threadId", params.threadId ?? "");

vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		params,
		search,
		children,
		...props
	}: {
		to: string;
		params?: Record<string, string | undefined>;
		search?: Record<string, string>;
		children?: ReactNode;
	} & Record<string, unknown>) => (
		<a
			href={href(to, params) + (search ? `?${new URLSearchParams(search)}` : "")}
			{...props}
			onClick={(event) => {
				event.preventDefault();
				api.go(to, params);
			}}
		>
			{children}
		</a>
	),
	useNavigate: () => (options: { to: string; params?: Record<string, string | undefined> }) =>
		api.go(options.to, options.params),
	useRouteContext: () => ({ session: { user: { id: "account-1", timezone: "America/Los_Angeles" } } }),
}));
vi.mock("@/features/settings/use-save-timezone", () => ({
	// The device sits in the account's timezone, so clock times carry no zone wherever the tests run.
	deviceTimeZone: () => "America/Los_Angeles",
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@reactive-resume/ui/components/toast", () => ({
	toast: { add: (toast: (typeof api.toasts)[number]) => api.toasts.push(toast), close: () => {} },
}));
vi.mock("@reactive-resume/schema/career", async (original) => ({
	...(await original<typeof import("@reactive-resume/schema/career")>()),
	get THREAD_LIST_MAX() {
		return api.first;
	},
}));
vi.mock("./limits", async (original) => ({
	...(await original<typeof import("./limits")>()),
	get OLDER_PAGE() {
		return api.older;
	},
}));
vi.mock("@/libs/orpc/client", () => {
	const public_ = ({ text: _text, ...row }: Row) => row;
	const newest = () => api.threads.toSorted((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
	const answer = async (kind: "lookup" | "older", rows: () => Row[]) => {
		const { gate, fail } = api;
		await gate;
		if (fail === kind) throw new Error("offline");
		return rows().map(public_);
	};
	const matches = (row: Row, query: string) =>
		`${row.title} ${row.text}`.toLowerCase().includes(query.trim().toLowerCase());
	return {
		orpc: {
			agent: {
				threads: {
					attention: {
						key: () => ["attention"],
						queryOptions: () => ({ queryKey: ["attention"], queryFn: async () => api.attention }),
					},
					key: () => ["threads"],
					list: {
						key: () => ["threads", "list"],
						queryKey: () => ["threads", "list", ""],
						queryOptions: (options?: { input?: { query?: string; id?: string } }) => {
							const { query = "", id } = options?.input ?? {};
							if (id !== undefined)
								return {
									queryKey: ["threads", "list", "id", id],
									queryFn: () => {
										api.asked.push(id);
										return answer("lookup", () => newest().filter((row) => row.id === id));
									},
								};
							return {
								queryKey: ["threads", "list", query],
								queryFn: async () => {
									if (!query) api.asked.push("first");
									return newest()
										.filter((row) => !query || matches(row, query))
										.slice(0, api.first)
										.map(public_);
								},
							};
						},
					},
				},
			},
		},
		client: {
			agent: {
				threads: {
					list: ({ limit, offset }: { limit: number; offset: number }) => {
						api.asked.push(`${offset}+${limit}`);
						return answer("older", () => newest().slice(offset, offset + limit));
					},
					start: async () => {
						api.starts++;
						throw new Error("Nothing here starts a conversation");
					},
					delete: async ({ id }: { id: string }) => {
						api.threads = api.threads.filter((row) => row.id !== id);
					},
					update: async (input: { id: string; archived?: boolean; title?: string }) => {
						api.update(input);
						const row = api.threads.find((item) => item.id === input.id);
						if (!row) throw new Error("missing");
						if (input.archived !== undefined) row.archivedAt = input.archived ? new Date() : null;
						if (input.title) row.title = input.title;
						return row;
					},
				},
			},
		},
		prepareRpc: async (procedure: (input: unknown) => Promise<unknown>, input: unknown) => ({
			send: () => procedure(input),
			cancel: () => {},
		}),
	};
});
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({
		queryKey: ["applications"],
		queryFn: async () => [{ id: "app-1", company: "Harbor Labs", role: "Platform Engineer" }],
	}),
}));
// The conversation itself is Coach's, tested on its own: here it shows its head and what replaces its reply box.
vi.mock("@/features/career/coach-thread", async (original) => ({
	...(await original<typeof import("@/features/career/coach-thread")>()),
	CoachThread: (props: {
		onChangeConnection: () => void;
		threadId: string | null;
		header: (messages: []) => ReactNode;
		empty: (send: () => void) => ReactNode;
		closed?: ReactNode;
		notice?: ReactNode;
		placeholder: string;
		chips: ReactNode;
		variant: "page" | "sheet";
	}) => (
		<>
			<div data-testid="look" data-look={props.variant}>
				{props.chips}
			</div>
			{props.header([])}
			{props.threadId === null && props.empty(() => {})}
			{props.notice}
			{props.closed ?? <textarea aria-label={props.placeholder} />}
			<button type="button" onClick={props.onChangeConnection}>
				Change connection
			</button>
		</>
	),
	useCoachKnowledge: () => ({ kept: 3, isPending: false, isError: false, retry: () => {} }),
	useWebSearch: () => ({ status: {}, canSearch: false }),
	WebResearchChip: () => null,
}));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({
		usableProviders: api.connections,
		providers: [],
		hasUsableProvider: true,
		isLoading: false,
		isUnavailable: false,
		error: null,
		retry: () => {},
	}),
}));
vi.mock("@/features/assistant/chat-chrome", () => ({
	ModelMenu: ({ open }: { open: boolean }) => (
		<button type="button" aria-label="Connection: Demo" aria-expanded={open} />
	),
	ChatWelcome: () => null,
}));
vi.mock("@/features/assistant/connection-notice", () => ({
	ConnectionNotice: () => <p role="status">Choose the connection it uses next.</p>,
}));
vi.mock("@/features/assistant/provider-setup", () => ({ SetUpAi: () => null }));
vi.mock("@/features/ai/set-up-ai", () => ({ SetUpAi: () => null }));
vi.mock("@/features/settings/ai/web-access", () => ({ WebAccessAttention: () => null }));
vi.mock("@/features/settings/integrations/ai-provider-load-state", () => ({ AiProviderLoadState: () => null }));
vi.mock("@/features/career/prepare-now", () => ({ PracticeHandoff: () => null }));
vi.mock("@/components/layout/phone-header-actions", () => ({ PhoneHeaderActions: () => null }));
vi.mock("./starters", () => ({ DorelWelcome: () => <p>What should we work on?</p> }));

const { DorelPage } = await import("./dorel-page");

/** What the row's ground class looks for: an open menu inside the row. */
const MENU_OPEN = ":has([aria-haspopup=menu][aria-expanded=true])";

const NOW = new Date("2026-12-17T19:30:00Z"); // 11:30 AM in Los Angeles, a Thursday
const row = (id: string, title: string, at: string, extra: Partial<Row> = {}): Row => ({
	id,
	title,
	scope: "career",
	applicationId: null,
	messageCount: 4,
	editsProposed: 0,
	editsAccepted: 0,
	aiProviderId: "provider-1",
	providerLabel: "Demo",
	lastMessageAt: new Date(at),
	createdAt: new Date(at),
	archivedAt: null,
	text: "",
	...extra,
});

/** The page as the router shows it: an address that moves when the page navigates. */
type HarnessProps = { start: string | undefined; offers: string[] };

function Harness({ start, offers }: HarnessProps) {
	const [conversationId, setConversationId] = useState(start);
	// Before the page's own effects, which may navigate.
	useLayoutEffect(() => {
		api.go = (to, params) => {
			api.navigations.push({ to, ...(params ? { params } : {}) });
			if (to === "/dashboard/dorel/{-$conversationId}") setConversationId(params?.conversationId);
		};
	}, []);
	return <DorelPage conversationId={conversationId} offerIds={offers} />;
}

function show(
	start?: string,
	offers: string[] = [],
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<ReportAttention>
					<Harness start={start} offers={offers} />
				</ReportAttention>
			</QueryClientProvider>
		</I18nProvider>,
	);
}

const list = () => screen.getByRole("navigation", { name: /conversations/i });
const rowTitles = () =>
	within(list())
		.queryAllByRole("link")
		.map((link) => link.textContent);
const marked = () =>
	within(list())
		.queryAllByRole("link")
		.filter((link) => link.getAttribute("aria-current") === "page")
		.map((link) => link.textContent);

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"], shouldAdvanceTime: true });
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	api.breakpoint = "wide";
	api.connections = [{ id: "provider-1", label: "Demo" }];
	api.navigations = [];
	api.toasts = [];
	api.update.mockClear();
	api.first = 5000;
	api.older = 100;
	api.asked = [];
	api.gate = null;
	api.fail = null;
	api.starts = 0;
	api.attention = { runs: [], total: 0, unread: 0 };
	localStorage.clear();
	api.threads = [
		row("call", "Should I take the recruiter call?", "2026-12-17T19:28:00Z", { text: "the rotation has five people" }),
		row("harbor", "Harbor Labs questions", "2026-12-17T17:00:00Z", {
			scope: "application",
			applicationId: "app-1",
			messageCount: 2,
		}),
		row("resume", "Resume for Harbor Labs", "2026-12-16T23:20:00Z", {
			scope: "document",
			editsProposed: 6,
			editsAccepted: 4,
		}),
		row("practice", "What interview answers should I practice?", "2026-12-15T17:00:00Z", { messageCount: 6 }),
		row("old-coach", "Salary bands at Kestrel", "2026-11-02T17:00:00Z", {
			archivedAt: new Date("2026-12-17T08:00:00Z"),
		}),
	];
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Dorel's list of conversations", () => {
	it("lists live conversations newest first under Today, Yesterday and the weekday, each with what it is", async () => {
		show();
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		expect(rowTitles()).toEqual([
			"Should I take the recruiter call?",
			"Harbor Labs questions",
			"Resume for Harbor Labs",
			"What interview answers should I practice?",
		]);
		expect(
			within(list())
				.getAllByRole("heading", { level: 2 })
				.map((heading) => heading.textContent),
		).toEqual(["Today", "Yesterday", "Tuesday, December 15"]);
		await waitFor(() => expect(list().textContent).toContain("Harbor Labs · Platform Engineer"));
		const text = list().textContent ?? "";
		expect(text).toContain("Chat · 4 messages");
		expect(text).toContain("In the editor · 4 of 6 edits accepted");
		expect(text).not.toContain("Salary bands at Kestrel");
		// Rows open where they live: chats and applications here, a resume in its editor.
		expect(screen.getByRole("link", { name: "Harbor Labs questions" }).getAttribute("href")).toBe(
			"/dashboard/dorel/harbor",
		);
		expect(screen.getByRole("link", { name: "Resume for Harbor Labs" }).getAttribute("href")).toBe("/agent/resume");
	});

	it("has no Dorel button in its header, so the panel can't show a conversation beside it", async () => {
		show();
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		expect(screen.getByRole("heading", { level: 1, name: "Dorel" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Dorel" })).toBeNull();
	});

	it("searches by a word in any message after a pause, and shows the full list again once cleared", async () => {
		show();
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		const search = screen.getByRole("searchbox", { name: "Search conversations" });
		fireEvent.change(search, { target: { value: "rotation" } });
		// Nothing changes while typing.
		expect(rowTitles()).toHaveLength(4);
		await waitFor(() => expect(rowTitles()).toEqual(["Should I take the recruiter call?"]));
		fireEvent.change(search, { target: { value: "nothing like this" } });
		expect(await screen.findByText("No conversations match “nothing like this”.")).toBeTruthy();
		fireEvent.change(search, { target: { value: "" } });
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
	});

	it("marks a row while its ⋯ menu or its right-click menu is open, and lets go when the menu closes", async () => {
		show("call");
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		const wrapper = document.querySelector('[data-conversation="practice"]') as HTMLElement;
		const ground = wrapper.querySelector('[data-slot="list-row"]') as HTMLElement;
		expect(ground.matches(MENU_OPEN)).toBe(false);
		fireEvent.click(within(wrapper).getByRole("button", { name: /^More for/ }));
		await screen.findByRole("menuitem", { name: "Rename" });
		expect(ground.matches(MENU_OPEN)).toBe(true);
		expect(ground).toHaveClass("has-[[aria-haspopup=menu][aria-expanded=true]]:before:bg-hover");
		fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
		await waitFor(() => expect(ground.matches(MENU_OPEN)).toBe(false));

		fireEvent.contextMenu(ground);
		await screen.findByRole("menuitem", { name: "Rename" });
		expect(wrapper).toHaveAttribute("data-popup-open");
		expect(wrapper).toHaveClass("group/row");
		expect(ground).toHaveClass("group-data-popup-open/row:before:bg-hover");
		// The open conversation keeps its selected ground instead.
		const current = document.querySelector('[data-conversation="call"] [data-slot="list-row"]') as HTMLElement;
		expect(current).toHaveClass("before:bg-accent-soft");
		expect(current.className).not.toContain("popup-open/row:before:bg-hover");
	});

	it("renames a row in place from its menu", async () => {
		show();
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		fireEvent.click(within(list()).getByRole("button", { name: "More for What interview answers should I practice?" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
		const field = screen.getByRole("textbox", { name: "Conversation name" });
		fireEvent.change(field, { target: { value: "Practice plan" } });
		fireEvent.keyDown(field, { key: "Enter" });
		fireEvent.blur(field);
		await waitFor(() => expect(rowTitles()).toContain("Practice plan"));
		expect(api.update).toHaveBeenCalledWith({ id: "practice", title: "Practice plan" });
	});

	it("archives from the row menu with Undo, shows it read-only under Earlier conversations, and unarchives it there", async () => {
		show("practice");
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		fireEvent.click(within(list()).getByRole("button", { name: "More for What interview answers should I practice?" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
		await waitFor(() => expect(rowTitles()).not.toContain("What interview answers should I practice?"));
		expect(api.update).toHaveBeenCalledWith({ id: "practice", archived: true });

		// Undo in its toast brings it straight back.
		const toast = api.toasts.find((item) => item.description === "Conversation archived");
		expect(toast?.actionProps?.children).toBe("Undo");
		await act(async () => toast?.actionProps?.onClick());
		await waitFor(() => expect(rowTitles()).toContain("What interview answers should I practice?"));
		expect(api.update).toHaveBeenLastCalledWith({ id: "practice", archived: false });

		// Archived again, it sits behind Earlier conversations, read-only: no reply box.
		fireEvent.click(within(list()).getByRole("button", { name: "More for What interview answers should I practice?" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
		await waitFor(() => expect(rowTitles()).not.toContain("What interview answers should I practice?"));
		expect(await screen.findByText("Archived. Unarchive it to continue.")).toBeTruthy();
		expect(screen.queryByRole("textbox", { name: "Message Dorel" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Earlier conversations" }));
		await waitFor(() =>
			expect(rowTitles()).toEqual(["What interview answers should I practice?", "Salary bands at Kestrel"]),
		);
		fireEvent.click(within(list()).getByRole("button", { name: "More for What interview answers should I practice?" }));
		expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
		fireEvent.click(await screen.findByRole("menuitem", { name: "Unarchive" }));
		await waitFor(() => expect(rowTitles()).toEqual(["Salary bands at Kestrel"]));
		expect(await screen.findByRole("textbox", { name: "Message Dorel" })).toBeTruthy();
		// The way back to the list.
		fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
		await waitFor(() => expect(rowTitles()).toContain("What interview answers should I practice?"));
	});

	it("says why an application's older conversation can't be unarchived while it has a live one", async () => {
		api.threads.push(
			row("harbor-old", "Earlier Harbor Labs questions", "2026-11-20T17:00:00Z", {
				scope: "application",
				applicationId: "app-1",
				archivedAt: new Date("2026-12-01T08:00:00Z"),
			}),
		);
		api.update.mockImplementationOnce(() => {
			throw new ORPCError("CONFLICT", { message: "This application already has a live conversation." });
		});
		show();
		await waitFor(() => expect(rowTitles()).toHaveLength(4));
		fireEvent.click(screen.getByRole("button", { name: "Earlier conversations" }));
		fireEvent.click(await within(list()).findByRole("button", { name: "More for Earlier Harbor Labs questions" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Unarchive" }));
		await waitFor(() =>
			expect(api.toasts.map((toast) => toast.description)).toContain(
				"This application already has a conversation. Archive that one first, then unarchive this one.",
			),
		);
		expect(api.toasts.map((toast) => toast.description)).not.toContain(
			"Couldn't unarchive this conversation. Try again.",
		);
	});

	it("says what will appear when a new account has none, and opens on New chat", async () => {
		api.threads = [];
		show();
		expect(
			await screen.findByText("No conversations yet. What Dorel builds, and what you ask, appear here."),
		).toBeTruthy();
		expect(await screen.findByText("Ask anything. It gets its title from your first message.")).not.toHaveClass(
			"truncate",
		);
		expect(screen.getByText("What should we work on?")).toBeTruthy();
	});
});

describe("the conversation the page opens on", () => {
	it("opens where you were last, and keeps the one you open for next time", async () => {
		localStorage.setItem("dorel-last:account-1", "practice");
		show();
		await waitFor(() => expect(marked()).toEqual(["What interview answers should I practice?"]));
		fireEvent.click(screen.getByRole("link", { name: "Harbor Labs questions" }));
		await waitFor(() => expect(marked()).toEqual(["Harbor Labs questions"]));
		expect(localStorage.getItem("dorel-last:account-1")).toBe("harbor");
	});

	it("keeps the conversation it opened on while you stay, so archiving it there leaves it open read-only", async () => {
		localStorage.setItem("dorel-last:account-1", "practice");
		show();
		await waitFor(() => expect(marked()).toEqual(["What interview answers should I practice?"]));
		fireEvent.click(within(list()).getByRole("button", { name: "More for What interview answers should I practice?" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
		expect(await screen.findByText("Archived. Unarchive it to continue.")).toBeTruthy();
		expect(screen.getByRole("heading", { level: 2, name: "What interview answers should I practice?" })).toBeTruthy();
		expect(api.navigations).toEqual([]);
	});

	it("opens the conversation its address names (where Coach's old address lands), whatever was last", async () => {
		localStorage.setItem("dorel-last:account-1", "call");
		show("harbor");
		await waitFor(() => expect(marked()).toEqual(["Harbor Labs questions"]));
		expect(screen.getByRole("heading", { level: 2, name: "Harbor Labs questions" })).toBeTruthy();
		expect(screen.getByText(/^Application · started today at/)).toBeTruthy();
	});

	it("opens an archived conversation's address (a reload) under Earlier conversations, with its row marked", async () => {
		show("old-coach");
		expect(await screen.findByText("Archived. Unarchive it to continue.")).toBeTruthy();
		await waitFor(() => expect(marked()).toEqual(["Salary bands at Kestrel"]));
		expect(screen.getByRole("navigation", { name: "Earlier conversations" })).toBeTruthy();
	});

	it("starts a new chat for offers being planned, never the last conversation", async () => {
		localStorage.setItem("dorel-last:account-1", "call");
		show(undefined, ["offer-1"]);
		expect(await screen.findByText("Ask anything. It gets its title from your first message.")).toBeTruthy();
		expect(marked()).toEqual([]);
	});

	it("opens the newest live conversation when the last one was archived or deleted", async () => {
		localStorage.setItem("dorel-last:account-1", "old-coach");
		show();
		await waitFor(() => expect(marked()).toEqual(["Should I take the recruiter call?"]));
		cleanup();
		localStorage.setItem("dorel-last:account-1", "deleted-since");
		show();
		await waitFor(() => expect(marked()).toEqual(["Should I take the recruiter call?"]));
	});

	it("asks for a conversation the list doesn't have before calling it gone: one started in another tab stays open", async () => {
		const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
		// The list as it was read just before the other tab's chat.
		cache.setQueryData(
			["threads", "list", ""],
			api.threads.map(({ text: _text, ...rest }) => rest),
		);
		api.threads.push(row("fresh", "Started in another tab", "2026-12-17T19:29:00Z"));
		show("fresh", [], cache);
		expect(await screen.findByRole("heading", { level: 2, name: "Started in another tab" })).toBeTruthy();
		expect(marked()).toEqual([]);
		const { refreshReports } = await import("../runs/build-updates");
		await act(() => refreshReports(cache));
		await waitFor(() => expect(marked()).toEqual(["Started in another tab"]));
		expect(api.navigations).toEqual([]);
	});

	it("leaves an address whose conversation was deleted for the page's own, and sends a resume's to its editor", async () => {
		show("deleted-since");
		await waitFor(() =>
			expect(api.navigations).toContainEqual({ to: "/dashboard/dorel/{-$conversationId}", params: {} }),
		);
		// The router keeps a param left out, so the page must clear the conversation by name.
		expect(api.navigations[0]?.params).toHaveProperty("conversationId", undefined);
		cleanup();
		api.navigations = [];
		show("resume");
		await waitFor(() =>
			expect(api.navigations).toContainEqual({ to: "/agent/$threadId", params: { threadId: "resume" } }),
		);
	});
});

describe("on a phone", () => {
	it("opens on the list with the last conversation marked; a row opens it full screen and Back returns", async () => {
		api.breakpoint = "mobile";
		localStorage.setItem("dorel-last:account-1", "harbor");
		show();
		await waitFor(() => expect(marked()).toEqual(["Harbor Labs questions"]));
		expect(screen.queryByRole("textbox", { name: "Message Dorel" })).toBeNull();
		expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Dorel");

		fireEvent.click(screen.getByRole("link", { name: "What interview answers should I practice?" }));
		expect(await screen.findByRole("textbox", { name: "Message Dorel" })).toBeTruthy();
		expect(screen.queryByRole("navigation", { name: /conversations/i })).toBeNull();
		// The connection stays in the head on a phone, so Change connection has a menu to open from.
		const connection = screen.getByRole("button", { name: "Connection: Demo" });
		for (let node: HTMLElement | null = connection; node; node = node.parentElement)
			expect(node.className).not.toMatch(/(^|\s)(max-sm:)?hidden(\s|$)/);
		expect(connection.closest("header")).toBeTruthy();
		// Change connection, after a failed answer, opens that menu: the one in the head.
		expect(connection.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(screen.getByRole("button", { name: "Change connection" }));
		expect(screen.getByRole("button", { name: "Connection: Demo" }).getAttribute("aria-expanded")).toBe("true");
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();

		fireEvent.click(screen.getByRole("link", { name: "Back to Dorel's conversations" }));
		// The router keeps a param left out, so Back must clear the conversation by name.
		expect(api.navigations.at(-1)?.params).toHaveProperty("conversationId", undefined);
		await waitFor(() => expect(marked()).toEqual(["What interview answers should I practice?"]));
		expect(screen.queryByRole("textbox", { name: "Message Dorel" })).toBeNull();
	});
});

/** What the server adds beside a run's English texts. */
const coded = {
	procedure: "resume-package",
	stepKey: null,
	failureCode: null,
	failureValues: null,
	scores: new Array<number>(),
};

it("filters builds, chats and waiting conversations, with a link for each waiting company", async () => {
	const paused = {
		...coded,
		id: "p",
		stepKey: "setup",
		status: "paused",
		step: "Save the posting",
		stoppedAt: 0,
		pause: { kind: "needs-input", posting: true, explanation: "Paste it" },
		summary: "Needs the posting",
	} as const;
	const failed = {
		...coded,
		id: "f",
		stepKey: "editor",
		status: "failed",
		step: "Editor",
		stoppedAt: 4,
		pause: null,
		summary: "At step 5, Editor",
	} as const;
	const at = "2026-12-17T18:00:00Z";
	api.threads = [
		row("p", "Fennel Labs", at, { scope: "application", run: paused, unread: true }),
		row("f", "Orrin Systems", at, { scope: "application", run: failed }),
		row("b", "Halden Robotics", at, {
			scope: "application",
			run: { ...failed, id: "b", status: "completed", scores: [88, 91], summary: "Reviewers 88%, 91%" },
		}),
		row("gone", "No run", at, { scope: "application", run: null }),
		row("chat", "A chat", at),
	];
	api.attention = {
		unread: 1,
		total: 2,
		runs: [
			{ threadId: "p", company: "Fennel Labs", run: paused },
			{ threadId: "f", company: "Orrin Systems", run: failed },
		],
	};
	const cache = new QueryClient();
	show("new", [], cache);
	const waiting = await screen.findByText("2 runs are waiting for you.");
	expect(waiting.parentElement?.textContent).toBe(
		"2 runs are waiting for you. Fennel Labs needs the posting. Orrin Systems failed at Editor.",
	);
	expect(within(screen.getByRole("status")).getByRole("link", { name: "Orrin Systems" }).getAttribute("href")).toBe(
		"/dashboard/dorel/f",
	);
	expect(within(list()).getByRole("img", { name: "New since you read it" })).toBeTruthy();
	expect(list().textContent).toContain("Failed · at step 5, Editor");
	expect(list().textContent).toContain("Paused · needs the posting");
	expect(list().textContent).toContain("Built · Reviewers 88%, 91%");
	expect(within(list()).getAllByText("Needs you")).toHaveLength(3);
	fireEvent.click(screen.getByRole("button", { name: "Needs you 2" }));
	expect(rowTitles()).toEqual(["Fennel Labs", "Orrin Systems"]);
	fireEvent.click(screen.getByRole("button", { name: "Chats" }));
	expect(rowTitles()).toEqual(["A chat"]);
	fireEvent.click(screen.getByRole("button", { name: "Builds" }));
	expect(rowTitles()).toEqual(["Fennel Labs", "Orrin Systems", "Halden Robotics"]);
	fireEvent.click(screen.getByRole("button", { name: "All" }));
	expect(rowTitles()).toContain("No run");
	api.threads = api.threads.map((t) =>
		t.id === "p" ? { ...t, run: { ...paused, status: "queued", pause: null, summary: "Queued" } } : t,
	);
	api.attention = { unread: 1, total: 1, runs: api.attention.runs.slice(1) };
	const { refreshReports } = await import("../runs/build-updates");
	await act(() => refreshReports(cache));
	await screen.findByRole("button", { name: "Needs you 1" });
	expect(list().textContent).not.toContain("Paused");
	expect(within(list()).getAllByText("Needs you")).toHaveLength(2);
	expect(screen.getByText("1 run is waiting for you.")).toBeTruthy();
});

it("shows no sentence of the server's with German active, for a run of every status", async () => {
	const step = { step: "Editor", stepKey: "editor", stoppedAt: 4, pause: null } as const;
	const none = { step: null, stoppedAt: null, pause: null } as const;
	const limit = (provider: string | null) => ({ kind: "provider-limit", provider, until: null }) as const;
	const input = (posting: boolean) => ({ kind: "needs-input", posting, explanation: "Paste it" }) as const;
	const runs: [NonNullable<Row["run"]>, string][] = [
		[{ ...coded, ...none, id: "queued", status: "queued", summary: "Queued" }, "In der Warteschlange"],
		[
			{ ...coded, ...none, id: "running", status: "running", summary: "Building the package" },
			"Das Paket wird erstellt",
		],
		[{ ...coded, ...none, id: "canceled", status: "canceled", summary: "Canceled" }, "Abgebrochen"],
		[
			{ ...coded, ...none, id: "posting", status: "paused", pause: input(true), summary: "Needs the posting" },
			"Pausiert · braucht die Stellenanzeige",
		],
		[
			{ ...coded, ...none, id: "input", status: "paused", pause: input(false), summary: "Needs input" },
			"Pausiert · braucht eine Eingabe",
		],
		[
			{ ...coded, ...none, id: "limit", status: "paused", pause: limit("Work key"), summary: "Work key hit its limit" },
			"Pausiert · Work key hat das Limit erreicht",
		],
		[
			{ ...coded, ...none, id: "someone", status: "paused", pause: limit(null), summary: "The provider hit its limit" },
			"Pausiert · Der Anbieter hat das Limit erreicht",
		],
		[
			{ ...coded, ...step, id: "failed", status: "failed", summary: "At step 5, Editor" },
			"Fehlgeschlagen · bei Schritt 5, Lektorat",
		],
		[
			{ ...coded, ...none, id: "why", status: "failed", failureCode: "worker-stopped", summary: "The worker stopped." },
			"Fehlgeschlagen · Der Hintergrundprozess wurde während dieses Schritts beendet.",
		],
		[
			{ ...coded, ...none, id: "scores", status: "completed", scores: [88, 91], summary: "Reviewers 88%, 91%" },
			"Erstellt · Prüfer 88 %, 91 %",
		],
		[{ ...coded, ...none, id: "built", status: "completed", summary: "Resume package" }, "Erstellt · Lebenslauf-Paket"],
	];
	const search = {
		...coded,
		id: "search",
		procedure: "role-search",
		status: "failed",
		step: "Read the terms",
		stepKey: "terms",
		stoppedAt: 4,
		pause: null,
		summary: "At step 5, Read the terms",
	} as const;
	const run = (id: string) => {
		const found = runs.find(([{ id: other }]) => other === id)?.[0];
		if (!found) throw new Error(id);
		return found;
	};
	const { getLocaleMessages } = await import("@/libs/locale");
	i18n.loadAndActivate(await getLocaleMessages("de-DE"));
	try {
		api.threads = runs.map(([run]) =>
			row(run.id, `Halden ${run.id}`, "2026-12-17T18:00:00Z", { scope: "application", run }),
		);
		api.attention = {
			unread: 0,
			total: 4,
			runs: [
				{ applicationId: "1", threadId: "posting", company: "Fennel", role: "", run: run("posting") },
				{ applicationId: "2", threadId: "input", company: "Orrin", role: "", run: run("input") },
				{ applicationId: "3", threadId: "failed", company: "Halden", role: "", run: run("failed") },
				{ applicationId: null, threadId: "search", company: "", role: "", run: search },
			],
		};
		show("new");
		const waiting = await screen.findByText("4 Läufe warten auf Sie.");
		expect(waiting.parentElement?.textContent).toBe(
			"4 Läufe warten auf Sie. Fennel braucht die Stellenanzeige. Orrin braucht eine Eingabe. Halden ist bei „Lektorat“ fehlgeschlagen. KI-Suche ist bei „Konditionen lesen“ fehlgeschlagen.",
		);
		const text = (document.body.textContent ?? "").replaceAll("\u00a0", " ");
		for (const [{ summary, step }, german] of runs) {
			expect(text).toContain(german);
			expect(document.body.innerHTML).not.toContain(summary);
			if (step) expect(document.body.innerHTML).not.toContain(step);
		}
	} finally {
		cleanup();
		i18n.loadAndActivate({ locale: "en-US", messages: {} });
	}
});

it.each([
	["call", "a chat"],
	["harbor", "an application's conversation"],
])("shows %s in the page look (%s)", async (id) => {
	show(id);
	await waitFor(() => expect(rowTitles()).toHaveLength(4));
	expect(screen.getByTestId("look")).toHaveAttribute("data-look", "page");
	expect(screen.getByRole("button", { name: "Knowledge · 3 facts" })).toBeTruthy();
});

it.each([
	["en-US", "9:12 AM"],
	["de-DE", "09:12"],
])("in %s a row's time reads %s", async (locale, time) => {
	i18n.loadAndActivate({ locale, messages: {} });
	try {
		api.threads = [row("early", "Early chat", "2026-12-17T17:12:00Z")];
		show();
		await waitFor(() => expect(rowTitles()).toEqual(["Early chat"]));
		expect(list().querySelector("time")?.textContent).toBe(time);
	} finally {
		cleanup();
		i18n.activate("en-US");
	}
});

it("shows a provider wait in the account time zone, with a dot but no waiting tag or count", async () => {
	api.threads = [
		row("limit", "Tessel Grid", "2026-12-17T19:00:00Z", {
			scope: "application",
			unread: true,
			run: {
				...coded,
				id: "limit",
				status: "paused",
				step: null,
				stoppedAt: null,
				pause: { kind: "provider-limit", provider: "Work key", until: new Date("2026-12-18T00:00:00Z") },
				summary: "Work key hit its limit",
			},
		}),
	];
	show("new");
	expect(await screen.findByText(/Paused until 4:00 PM/)).toBeTruthy();
	expect(screen.getByRole("img", { name: "New since you read it" })).toBeTruthy();
	expect(screen.queryByText(/waiting for you/)).toBeNull();
	expect(within(list()).getAllByText("Needs you")).toHaveLength(1);
	fireEvent.click(screen.getByRole("button", { name: "Needs you 0" }));
	expect(rowTitles()).toEqual([]);
});

it("names the day a build goes on when it isn't today, as with next month's AI budget", async () => {
	api.threads = [
		row("budget", "Tessel Grid", "2026-12-17T19:00:00Z", {
			scope: "application",
			run: {
				...coded,
				id: "budget",
				status: "paused",
				step: null,
				stoppedAt: null,
				pause: { kind: "provider-limit", provider: "Server AI", until: new Date("2027-01-01T08:00:00Z") },
				summary: "Server AI hit its limit",
			},
		}),
	];
	show("new");
	expect((await screen.findByText(/^Paused until/)).textContent).toMatch(/Jan 1.*12:00 AM/);
});

it("shows the failed build immediately and adds its unread dot only when the report arrives", async () => {
	const { refreshReports } = await import("../runs/build-updates");
	const failed = {
		...coded,
		id: "run",
		stepKey: "editor",
		status: "failed",
		step: "Editor",
		stoppedAt: 4,
		pause: null,
		summary: "At step 5, Editor",
	} as const;
	const thread = row("f", "Orrin Systems", "2026-12-17T18:00:00Z", {
		scope: "application",
		unread: false,
		run: { ...failed, status: "running", summary: "Building the package", step: null, stoppedAt: null },
	});
	api.threads = [thread];
	const cache = new QueryClient();
	show("f", [], cache);
	await screen.findByText("Building the package");
	api.threads = [{ ...thread, run: failed }];
	api.attention = {
		unread: 0,
		total: 1,
		runs: [{ applicationId: "app-1", threadId: "f", company: "Orrin Systems", run: failed }],
	};
	await act(() => refreshReports(cache));
	await screen.findByText("1 run is waiting for you.");
	expect(list().textContent).toContain("Failed · at step 5, Editor");
	expect(within(list()).queryByRole("img", { name: "New since you read it" })).toBeNull();

	api.threads = [{ ...thread, run: failed, unread: true, lastMessageAt: new Date("2026-12-17T18:01:00Z") }];
	api.attention = { ...api.attention, unread: 1 };
	await act(() => refreshReports(cache));
	await within(list()).findByRole("img", { name: "New since you read it" });
	expect(screen.getByText("1 run is waiting for you.")).toBeTruthy();
	expect(list().textContent).toContain("Failed · at step 5, Editor");
});

/** The first page holds the two newest: the call and Harbor. The resume, Practice and the archived one are older. */
describe("a link to a conversation past the first page", () => {
	const firstReads = () => api.asked.filter((read) => read === "first").length;
	beforeEach(() => {
		api.first = 2;
	});

	it("looks it up by its ID, shows a loading state meanwhile, and opens it like any other", async () => {
		let open = () => {};
		api.gate = new Promise((resolve) => {
			open = resolve;
		});
		show("practice");
		await waitFor(() => expect(api.asked).toEqual(["first", "practice"]));
		expect(rowTitles()).toEqual(["Should I take the recruiter call?", "Harbor Labs questions"]);
		expect(screen.getAllByRole("status").some((status) => status.matches("[data-slot=spinner], svg"))).toBe(true);
		expect(screen.queryByText("What should we work on?")).toBeNull();
		expect(screen.queryByRole("textbox", { name: "Message Dorel" })).toBeNull();
		await act(async () => open());

		const title = "What interview answers should I practice?";
		expect(await screen.findByRole("heading", { level: 2, name: title })).toBeTruthy();
		expect(screen.getByRole("textbox", { name: "Message Dorel" })).toBeTruthy();
		// Its row isn't loaded, so none is marked, and the full list wasn't read again.
		expect(marked()).toEqual([]);
		expect(api.navigations).toEqual([]);
		expect(firstReads()).toBe(1);

		fireEvent.click(screen.getByRole("button", { name: `More for ${title}` }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
		expect(await screen.findByText("Archived. Unarchive it to continue.")).toBeTruthy();
		expect(api.update).toHaveBeenCalledWith({ id: "practice", archived: true });
	});

	it("goes to the page's own address when it is gone, without reading the list again", async () => {
		show("deleted-since");
		await waitFor(() => expect(api.navigations).toHaveLength(1));
		expect(api.navigations[0]).toEqual({
			to: "/dashboard/dorel/{-$conversationId}",
			params: { conversationId: undefined },
		});
		expect(api.asked).toEqual(["first", "deleted-since"]);
	});

	it("stays on a failed lookup, and Retry opens it", async () => {
		api.fail = "lookup";
		show("practice");
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Couldn't load conversations. Try again.");
		expect(api.navigations).toEqual([]);
		api.fail = null;
		fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		expect(
			await screen.findByRole("heading", { level: 2, name: "What interview answers should I practice?" }),
		).toBeTruthy();
		expect(firstReads()).toBe(1);
	});

	it("keeps the failure and its Retry through the 10-second refresh", async () => {
		vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
		api.fail = "lookup";
		show("practice");
		await screen.findByRole("alert");
		api.asked = [];
		await act(() => vi.advanceTimersByTimeAsync(10_500));
		expect(api.asked).toEqual(["first"]);
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load conversations. Try again.");
	});

	it("sends a resume's conversation to its editor", async () => {
		show("resume");
		await waitFor(() =>
			expect(api.navigations).toContainEqual({ to: "/agent/$threadId", params: { threadId: "resume" } }),
		);
	});

	it("reads one row with the list's 10-second refresh, never an older page, and leaves when it is deleted", async () => {
		vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
		api.older = 2;
		show("practice");
		await screen.findByRole("heading", { level: 2, name: "What interview answers should I practice?" });
		fireEvent.click(screen.getByRole("button", { name: "Show older conversations" }));
		await waitFor(() => expect(rowTitles()).toHaveLength(3));
		api.asked = [];
		await act(() => vi.advanceTimersByTimeAsync(10_500));
		expect(api.asked.toSorted()).toEqual(["first", "practice"]);
		api.threads = api.threads.filter((row) => row.id !== "practice");
		await act(() => vi.advanceTimersByTimeAsync(10_500));
		expect(api.navigations).toHaveLength(1);
	});

	it("keeps the open conversation in place when newer ones push it off the first page", async () => {
		show("harbor");
		const box = await screen.findByRole("textbox", { name: "Message Dorel" });
		const title = () => screen.getByRole("heading", { level: 2, name: "Harbor Labs questions" });
		expect(title()).toBeTruthy();
		api.gate = new Promise(() => {});
		api.threads.push(row("newer", "A newer chat", "2026-12-17T19:29:00Z"));
		// Any change reads the list again.
		fireEvent.click(within(list()).getByRole("button", { name: "More for Should I take the recruiter call?" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
		await waitFor(() => expect(rowTitles()).toContain("A newer chat"));
		await waitFor(() => expect(api.asked).toContain("harbor"));
		expect(title()).toBeTruthy();
		expect(screen.getByRole("textbox", { name: "Message Dorel" })).toBe(box);
	});
});

describe("Show older conversations", () => {
	const button = () => screen.queryByRole("button", { name: "Show older conversations" });
	const titles = (...names: string[]) => names.map((name) => `Chat ${name}`);
	const chat = (name: string, hour: number, extra: Partial<Row> = {}) =>
		row(name, `Chat ${name}`, `2026-12-17T${String(hour).padStart(2, "0")}:00:00Z`, extra);
	beforeEach(() => {
		api.first = 3;
		// Each page starts at the last loaded row, so two of its rows are new.
		api.older = 3;
		// Newest first: a to g.
		api.threads = ["a", "b", "c", "d", "e", "f", "g"].map((name, index) => chat(name, 18 - index));
	});

	it("isn't there while the first page is the whole list", async () => {
		api.first = 8;
		show("new");
		await waitFor(() => expect(rowTitles()).toHaveLength(7));
		expect(button()).toBeNull();
	});

	it("adds one page per press, in order and without doubles, reads none of them again, and goes at the end", async () => {
		const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		show("new", [], cache);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c")));
		expect(button()).toHaveClass("font-medium", "text-accent-text", "hover:underline");
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d", "e")));

		// A new chat pushes c off the first page; it stays in the list, and the next page still starts where it should.
		api.threads.push(row("z", "Chat z", "2026-12-17T19:00:00Z"));
		const { refreshReports } = await import("../runs/build-updates");
		await act(() => refreshReports(cache));
		await waitFor(() => expect(rowTitles()).toEqual(titles("z", "a", "b", "c", "d", "e")));
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("z", "a", "b", "c", "d", "e", "f", "g")));
		expect(button()).toBeTruthy();
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(button()).toBeNull());
		expect(api.asked).toEqual(["first", "2+3", "first", "5+3", "7+3"]);
	});

	it("skips no conversation when a loaded one was deleted in another tab", async () => {
		show("new");
		await waitFor(() => expect(button()).toBeTruthy());
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d", "e")));
		api.threads = api.threads.filter((thread) => thread.id !== "d");
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toContain("Chat f"));
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toContain("Chat g"));
	});

	it("puts an older row back when the server refuses its rename, archive or unarchive", async () => {
		api.threads = api.threads.map((thread) => (thread.id === "e" ? { ...thread, archivedAt: NOW } : thread));
		api.update.mockImplementation(() => {
			throw Object.assign(new Error("no"), { code: "CONFLICT" });
		});
		onTestFinished(() => void api.update.mockReset());
		show("new");
		await waitFor(() => expect(button()).toBeTruthy());
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d")));
		const choose = async (title: string, item: string) => {
			fireEvent.click(within(list()).getByRole("button", { name: `More for ${title}` }));
			fireEvent.click(await screen.findByRole("menuitem", { name: item }));
		};
		await choose("Chat d", "Rename");
		const field = screen.getByRole("textbox", { name: "Conversation name" });
		fireEvent.change(field, { target: { value: "Refused" } });
		fireEvent.blur(field);
		await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d")));
		await choose("Chat d", "Archive");
		await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d")));
		fireEvent.click(screen.getByRole("button", { name: "Earlier conversations" }));
		expect(rowTitles()).toEqual(titles("e"));
		await choose("Chat e", "Unarchive");
		await waitFor(() => expect(api.update).toHaveBeenCalledTimes(3));
		await waitFor(() => expect(rowTitles()).toEqual(titles("e")));
	});

	it("is disabled while a page loads, and says so beside it when that fails", async () => {
		let release = () => {};
		api.gate = new Promise((resolve) => {
			release = resolve;
		});
		api.fail = "older";
		show("new");
		await waitFor(() => expect(button()).toBeTruthy());
		fireEvent.click(button() as HTMLElement);
		expect(button()).toBeDisabled();
		await act(async () => release());
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Couldn't load conversations. Try again.");
		expect(alert.parentElement).toBe(button()?.parentElement);
		api.fail = null;
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d", "e")));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("shows under Earlier conversations too, and not while searching or filtering", async () => {
		api.threads = api.threads.map((thread) =>
			thread.id === "a" || thread.id === "d" ? { ...thread, archivedAt: NOW } : thread,
		);
		show("new");
		await waitFor(() => expect(button()).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Chats" }));
		expect(button()).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Earlier conversations" }));
		expect(rowTitles()).toEqual(titles("a"));
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "d")));
		fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "chat" } });
		await waitFor(() => expect(button()).toBeNull());
	});

	it("shows a rename, an archive and a delete of an older row at once, with Undo", async () => {
		show("new");
		await waitFor(() => expect(button()).toBeTruthy());
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toHaveLength(5));
		const choose = async (title: string, item: string) => {
			fireEvent.click(within(list()).getByRole("button", { name: `More for ${title}` }));
			fireEvent.click(await screen.findByRole("menuitem", { name: item }));
		};
		await choose("Chat e", "Rename");
		const field = screen.getByRole("textbox", { name: "Conversation name" });
		fireEvent.change(field, { target: { value: "Older plan" } });
		fireEvent.blur(field);
		await waitFor(() => expect(rowTitles()).toEqual([...titles("a", "b", "c", "d"), "Older plan"]));
		await choose("Older plan", "Archive");
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d")));

		const { setAccountScope } = await import("@/libs/auth/account-scope");
		setAccountScope("account-1");
		await choose("Chat d", "Delete");
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c")));
		const toast = api.toasts.find((item) => item.description === "Conversation deleted");
		await act(async () => toast?.actionProps?.onClick());
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "d")));

		// Deleted for good, it no longer counts towards where the next page starts.
		await choose("Chat d", "Delete");
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c")));
		const { pendingCommits } = await import("@/features/career/pending-commits");
		await act(async () => {
			for (const flush of pendingCommits) flush();
		});
		await waitFor(() => expect(api.threads.some((thread) => thread.id === "d")).toBe(false));
		await waitFor(() => expect(api.asked.at(-1)).toBe("d"));
		await act(async () => {});
		fireEvent.click(button() as HTMLElement);
		await waitFor(() => expect(rowTitles()).toEqual(titles("a", "b", "c", "f", "g")));
		expect(api.asked.at(-1)).toBe("3+3");
	});
});

it("links a waiting run without a conversation to Build on its application, and starts none", async () => {
	const failed = {
		...coded,
		id: "f",
		stepKey: "editor",
		status: "failed",
		step: "Editor",
		stoppedAt: 4,
		pause: null,
		summary: "At step 5, Editor",
	};
	api.attention = {
		unread: 0,
		total: 1,
		runs: [{ applicationId: "app-1", threadId: null, company: "Harbor Labs", role: "Engineer", run: failed }],
	};
	show("new");
	const link = await screen.findByRole("link", { name: "Harbor Labs" });
	expect(link).toHaveAttribute("href", "/dashboard/applications/app-1?show=build");
	fireEvent.click(link);
	expect(api.navigations.at(-1)?.to).toBe("/dashboard/applications/$applicationId/{-$tab}");
	expect(api.starts).toBe(0);
	expect(screen.getByText("1 run is waiting for you.")).toBeTruthy();
});

it("names a failed AI search in the waiting line and marks its conversation as a chat that needs the user", async () => {
	const failed = {
		...coded,
		id: "s",
		procedure: "role-search",
		stepKey: "terms",
		status: "failed",
		step: "Read the terms",
		stoppedAt: 4,
		pause: null,
		summary: "At step 5, Read the terms",
	} as const;
	api.threads = [
		row("search", "AI search", "2026-12-17T18:00:00Z", { run: failed, unread: true }),
		row("chat", "A chat", "2026-12-17T17:00:00Z"),
	];
	api.attention = {
		unread: 1,
		total: 1,
		runs: [{ applicationId: null, threadId: "search", company: "", role: "", run: failed }],
	};
	show("new");
	const waiting = await screen.findByText("1 run is waiting for you.");
	expect(waiting.parentElement?.textContent).toBe("1 run is waiting for you. AI search failed at Read the terms.");
	expect(within(screen.getByRole("status")).getByRole("link", { name: "AI search" })).toHaveAttribute(
		"href",
		"/dashboard/dorel/search",
	);
	expect(list().textContent).toContain("Failed · at step 5, Read the terms");
	fireEvent.click(screen.getByRole("button", { name: "Needs you 1" }));
	expect(rowTitles()).toEqual(["AI search"]);
	fireEvent.click(screen.getByRole("button", { name: "Chats" }));
	expect(rowTitles()).toEqual(["AI search", "A chat"]);
});

it("says the assistant started the AI search conversation, and you a chat", async () => {
	api.threads = [
		row("search", "AI search", "2026-12-17T18:00:00Z", { procedure: "role-search" }),
		row("chat", "A chat", "2026-12-17T17:00:00Z", { procedure: null }),
	];
	show("search");
	expect(await screen.findByText(new RegExp(`^Chat · ${ASSISTANT_NAME} started it `))).toBeTruthy();
	fireEvent.click(screen.getByRole("link", { name: "A chat" }));
	expect(await screen.findByText(/^Chat · you started it /)).toBeTruthy();
});

it("says why an older AI search conversation can't be unarchived while there is a live one", async () => {
	api.threads = [
		row("now", "AI search", "2026-12-17T18:00:00Z"),
		row("old", "Older AI search", "2026-11-20T17:00:00Z", { archivedAt: new Date("2026-12-01T08:00:00Z") }),
	];
	api.update.mockImplementationOnce(() => {
		throw new ORPCError("CONFLICT", { message: "The AI search already has a conversation." });
	});
	show();
	await waitFor(() => expect(rowTitles()).toHaveLength(1));
	fireEvent.click(screen.getByRole("button", { name: "Earlier conversations" }));
	fireEvent.click(await within(list()).findByRole("button", { name: "More for Older AI search" }));
	fireEvent.click(await screen.findByRole("menuitem", { name: "Unarchive" }));
	await waitFor(() =>
		expect(api.toasts.map((toast) => toast.description)).toContain(
			"The AI search already has a conversation. Archive that one first, then unarchive this one.",
		),
	);
});

it.each([
	["another one can take over", [{ id: "provider-2", label: "Home" }], /Choose the connection it uses next/],
	["there is no other one", [], /AI connection is unavailable/],
])("says once that a conversation's connection is off when %s", async (_when, connections, text) => {
	api.connections = connections;
	api.threads = [row("chat", "A chat", "2026-12-17T17:00:00Z")];
	show("chat");
	expect(await screen.findByText(text)).toBeTruthy();
	expect(screen.getAllByText(/Choose the connection it uses next|AI connection is unavailable/)).toHaveLength(1);
});
