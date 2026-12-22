// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { ReportAttention } from "./attention";

type Row = {
	run?: import("./conversations").Conversation["run"];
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
	/** A conversation the server has only from the second read of the list on (another tab just started it). */
	later: null as Row | null,
	reads: 0,
}));

const href = (to: string, params: Record<string, string | undefined> = {}) =>
	to
		.replace("/{-$conversationId}", params.conversationId ? `/${params.conversationId}` : "")
		.replace("$threadId", params.threadId ?? "");

vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		params,
		children,
		...props
	}: { to: string; params?: Record<string, string | undefined>; children?: ReactNode } & Record<string, unknown>) => (
		<a
			href={href(to, params)}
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
	toast: { add: (toast: (typeof api.toasts)[number]) => api.toasts.push(toast) },
}));
vi.mock("@/libs/orpc/client", () => {
	const matches = (row: Row, query: string) =>
		`${row.title} ${row.text}`.toLowerCase().includes(query.trim().toLowerCase());
	const public_ = ({ text: _text, ...row }: Row) => row;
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
						queryOptions: (options?: { input?: { query?: string } }) => {
							const query = options?.input?.query ?? "";
							return {
								queryKey: ["threads", "list", query],
								queryFn: async () => {
									if (!query && api.later && api.reads++ > 0) {
										api.threads.push(api.later);
										api.later = null;
									}
									return api.threads.filter((row) => !query || matches(row, query)).map(public_);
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
	ModelMenu: ({ open }: { open: boolean }) => (
		<button type="button" aria-label="Connection: Demo" aria-expanded={open} />
	),
	ChatWelcome: () => null,
}));
vi.mock("@/features/assistant/connection-notice", () => ({ ConnectionNotice: () => null }));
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
	api.navigations = [];
	api.toasts = [];
	api.update.mockClear();
	api.later = null;
	api.reads = 0;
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
		expect(screen.getByText(/^Application · you started it today at/)).toBeTruthy();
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

	it("reads the list again before calling a conversation gone: one started in another tab stays open", async () => {
		api.later = row("fresh", "Started in another tab", "2026-12-17T19:29:00Z");
		show("fresh");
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

it("filters builds, chats and waiting conversations, with a link for each waiting company", async () => {
	const paused = {
		id: "p",
		status: "paused",
		step: "Save the posting",
		stoppedAt: 0,
		pause: { kind: "needs-input", posting: true, explanation: "Paste it" },
		summary: "Needs the posting",
	} as const;
	const failed = {
		id: "f",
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
			run: { ...failed, id: "b", status: "completed", summary: "Reviewers 88%, 91%" },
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

it("shows the failed build immediately and adds its unread dot only when the report arrives", async () => {
	const { refreshReports } = await import("../runs/build-updates");
	const failed = {
		id: "run",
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
