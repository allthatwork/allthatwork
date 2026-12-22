// @vitest-environment happy-dom
import type { OpenConversation } from "./conversation-pages";
import type { Conversation } from "./conversations";
import type { Subject, WindowMessage } from "./window-channel";
import type { CoverLetter } from "@reactive-resume/schema/cover-letter/data";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { useConversationPages, useOpenConversation } from "./conversation-pages";
import { useDorelPanel } from "./store";
import { AssistantWindow } from "./window";
import { snapshot, ownerKey, snapshotKey, windowKey, useWindowStatus } from "./window-state";
import { recoverWindowLetter, useLetterEditorStore } from "@/features/letters/store";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

vi.mock("usehooks-ts", async (original) => ({
	...(await original<typeof import("usehooks-ts")>()),
	useMediaQuery: () => false,
}));
const api = vi.hoisted(() => ({
	update: vi.fn(),
	getById: vi.fn(),
	close: vi.fn(),
	send: vi.fn(),
	saveResume: vi.fn(),
	navigate: vi.fn(),
	block: (_next: { pathname: string; search?: object; params?: object }): boolean => false,
	threads: [] as object[],
	runs: [] as object[],
	/** One conversation by its ID, past the list. */
	lookup: vi.fn(),
	start: vi.fn(),
}));
vi.mock("@/libs/orpc/client", () => ({
	client: {
		applications: { getById: api.getById },
		coverLetters: { update: api.update },
		agent: { threads: { start: api.start } },
	},
	orpc: {
		resume: {
			getById: { queryOptions: () => ({ queryKey: ["resume"], queryFn: async () => ({ name: "Main resume" }) }) },
		},
		coverLetters: {
			getById: { queryOptions: () => ({ queryKey: ["letter"], queryFn: async () => ({ name: "Main letter" }) }) },
		},
		agent: {
			threads: {
				attention: {
					queryOptions: () => ({
						queryKey: ["attention"],
						queryFn: async () => ({ runs: api.runs, total: api.runs.length, unread: 0 }),
					}),
				},
				list: {
					key: () => ["threads"],
					queryOptions: ({ input }: { input?: { id: string } } = {}) =>
						input
							? { queryKey: ["threads", input.id], queryFn: () => api.lookup(input.id) }
							: { queryKey: ["threads"], queryFn: async () => api.threads },
				},
			},
		},
	},
}));
// A link asks the window's blocker first, as the router does; what it lets through navigates the window itself.
vi.mock("@tanstack/react-router", () => ({
	useBlocker: ({ shouldBlockFn }: { shouldBlockFn: (_: { next: object }) => boolean }) => {
		api.block = (next) => shouldBlockFn({ next: { search: {}, params: {}, ...next } });
	},
	useNavigate: () => api.navigate,
	useRouteContext: () => ({ session: { user: { id: "user", timezone: "UTC" } } }),
	Link: ({ to, params, search, children }: { to: string; params: object; search?: object; children: ReactNode }) => (
		<a
			href="#link"
			onClick={(event) => {
				event.preventDefault();
				const pathname = to
					.replace("/{-$tab}", "")
					.replace(/\$(\w+)/g, (_, name: string) => (params as Record<string, string>)[name] ?? "");
				if (!api.block({ pathname, search: search ?? {}, params })) api.navigate({ to, params, search });
			}}
		>
			{children}
		</a>
	),
}));
vi.mock("./actions", () => ({ useConversationActions: () => ({ hidden: new Set() }) }));
vi.mock("./conversation-list", () => ({ ConversationList: () => <p>The list</p> }));
vi.mock("./application-conversation", () => ({
	ApplicationConversation: ({ application }: { application: { id: string } }) => <p>{application.id}</p>,
}));
vi.mock("./dorel-conversation", () => ({
	DorelConversation: ({ summary, lookup }: { summary?: { title: string }; lookup?: OpenConversation }) =>
		lookup?.failed ? (
			<button type="button" onClick={lookup.retry}>
				Try the lookup again
			</button>
		) : (
			<h2>{summary?.title}</h2>
		),
}));
vi.mock("@/features/ai/set-up-ai", () => ({ SetUpAi: () => null }));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [] }),
}));
vi.mock("@/features/resume/builder/draft", async () => {
	const { createContext } = await import("react");
	const state = { resume: { id: "resume" }, saveStatus: "saved" };
	return {
		WindowResumeId: createContext(null),
		useResumeStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }),
		savePendingChanges: api.saveResume,
	};
});
vi.mock("./window-document", async () => {
	const { use } = await import("react");
	const { DorelPanelFrame } = await import("./panel");
	const { WindowFrameContext } = await import("./window-frame");
	function Frame({ id: selected }: { id: string }) {
		const frame = use(WindowFrameContext);
		return (
			<>
				<DorelPanelFrame
					tabs={[
						{ value: "document", label: "This resume" },
						{ value: "conversations", label: "Conversations" },
					]}
					tab="document"
					onTabChange={() => {}}
					takeFocus={() => false}
					onClose={() => {}}
				>
					{() => <p>Editing {selected}</p>}
				</DorelPanelFrame>
				{["resume", "other"].map((id) => (
					<button
						key={id}
						type="button"
						onClick={() => frame?.openDocument({ id, scope: "document", workingResumeId: id } as Conversation)}
					>
						{id}
					</button>
				))}
			</>
		);
	}
	return { WindowResume: Frame, WindowLetter: Frame };
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const letter: CoverLetter = {
	id: "letter",
	name: "Letter",
	recipient: "",
	content: "<p>Original</p>",
	greeting: null,
	signOff: null,
	style: copyCoverLetterStyle(defaultResumeData),
	layout: "structured",
	recipientName: "",
	recipientCompany: "",
	letterDate: null,
	sourceResumeId: null,
	sourceApplicationId: null,
	senderLinked: false,
	designLinked: false,
	isLocked: false,
	revision: 1,
	createdAt: new Date(),
	updatedAt: new Date(),
};
const edited = { ...letter, revision: 2, content: "<p>Accepted</p>" };
const store = () => useLetterEditorStore.getState();
const job = (applicationId: string): Subject => ({ applicationId, document: null, tab: undefined, onDorelPage: false });
const button = (name: string) => screen.getByRole("button", { name });
let receive: (message: WindowMessage) => void;
let client: QueryClient;
function mount(
	subject: Subject = { ...job(""), applicationId: null, document: { kind: "letter", id: "letter" } },
	main = subject,
) {
	sessionStorage.setItem(
		snapshotKey("user"),
		JSON.stringify({
			subject,
			main,
			conversation: "list",
			tab: subject.document ? "document" : "application",
			offers: [],
			following: true,
		}),
	);
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<AssistantWindow user="user" />
			</QueryClientProvider>
		</I18nProvider>,
	);
}
beforeEach(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	vi.resetAllMocks();
	api.threads = [];
	api.runs = [];
	localStorage.clear();
	sessionStorage.clear();
	setAccountScope("user");
	useWindowStatus.setState({ initialized: false });
	store().load(letter);
	client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
	sessionStorage.setItem(ownerKey("user"), "token");
	localStorage.setItem(windowKey("user"), JSON.stringify({ token: "token", at: Date.now() }));
	vi.stubGlobal(
		"BroadcastChannel",
		class {
			constructor(name: string) {
				if (name === "atw-dorel:user" && !this.onmessage) {
					receive = (data) => act(() => this.onmessage?.({ data }));
				}
			}
			onmessage?: (event: { data: WindowMessage }) => void;
			postMessage = api.send;
			close = vi.fn();
			addEventListener = vi.fn();
		},
	);
	vi.spyOn(window, "close").mockImplementation(api.close);
	vi.spyOn(window, "opener", "get").mockReturnValue({ closed: false });
});
afterEach(() => {
	cleanup();
	client.clear();
	store().reset();
	invalidateAccountScope();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
it.each(["immediate", "in flight"])("waits for one letter save on local and remote Dock back (%s)", async (mode) => {
	const write = deferred<CoverLetter>();
	api.update.mockReturnValue(write.promise);
	mount();
	act(() => store().edit({ content: edited.content }));
	if (mode === "in flight")
		act(() => {
			void store().flush();
		});
	receive({ type: "return", token: "token" });
	fireEvent.click(button("Dock back"));
	expect(api.update).toHaveBeenCalledOnce();
	expect(api.close).not.toHaveBeenCalled();
	write.resolve(edited);
	await waitFor(() => expect(api.close).toHaveBeenCalledOnce());
	expect(api.send).toHaveBeenCalledWith({ type: "dock", token: "token" });
	expect(store().status).toBe("saved");
});
it("keeps failed edits visible and retries without closing", async () => {
	api.update.mockRejectedValueOnce(Error("offline")).mockResolvedValue(edited);
	mount();
	act(() => store().edit({ content: edited.content }));
	fireEvent.click(button("Dock back"));
	await screen.findByRole("alert");
	expect(store().pending.content).toBe(edited.content);
	expect(api.close).not.toHaveBeenCalled();
	fireEvent.click(button("Retry"));
	await waitFor(() => expect(store().status).toBe("saved"));
	expect(api.close).not.toHaveBeenCalled();
	fireEvent.click(button("Dock back"));
	expect(api.close).toHaveBeenCalledOnce();
	expect(api.update).toHaveBeenCalledTimes(2);
});
it("docks a clean editor without a write", () => {
	mount();
	fireEvent.click(button("Dock back"));
	expect(api.close).toHaveBeenCalledOnce();
	expect(api.update).not.toHaveBeenCalled();
});
it.each(["account", "selection", "lease"])("does not finish an obsolete dock after a change of %s", async (change) => {
	const write = deferred<CoverLetter>();
	api.update.mockReturnValue(write.promise);
	mount();
	act(() => store().edit({ content: edited.content }));
	fireEvent.click(button("Dock back"));
	if (change === "account") invalidateAccountScope();
	if (change === "selection") act(() => useDorelPanel.setState({ conversation: "another" }));
	if (change === "lease") localStorage.removeItem(windowKey("user"));
	await act(async () => {
		write.resolve(edited);
		await write.promise;
	});
	expect(api.close).not.toHaveBeenCalled();
	expect(api.send).not.toHaveBeenCalledWith({ type: "dock", token: "token" });
});
it("recovers a closed popup's session into a clean editor only", () => {
	const session = store().sessionId;
	store().edit({ content: edited.content });
	store().load(letter, { remote: true });
	store().edit({ recipientCompany: "Local" });
	expect(recoverWindowLetter(letter.id, session)).toBe(false);
	expect(store().letter?.recipientCompany).toBe("Local");
	store().load(letter, { remote: true });
	expect(recoverWindowLetter(letter.id, session)).toBe(true);
	expect(store().pending.content).toBe(edited.content);
});
it("waits for a pending resume write", async () => {
	const write = deferred<boolean>();
	api.saveResume.mockReturnValue(write.promise);
	mount({ ...job(""), applicationId: null, document: { kind: "resume", id: "resume" } });
	fireEvent.click(button("Dock back"));
	expect(api.close).not.toHaveBeenCalled();
	write.resolve(true);
	await waitFor(() => expect(api.close).toHaveBeenCalledOnce());
});
it("follows a new application once, respects Stop following and offers retry on a miss", async () => {
	const context = (id: string) => receive({ type: "context", subject: job(id), token: "token" });
	const next = deferred<{ id: string; company: string }>();
	api.getById
		.mockResolvedValueOnce({ id: "a", company: "Alpha" })
		.mockReturnValueOnce(next.promise)
		.mockRejectedValueOnce(Error("missing"))
		.mockResolvedValueOnce({ id: "c", company: "Charlie" });
	client.setQueryData(["applications"], [{ id: "a", company: "Alpha" }]);
	mount(job("a"));
	await screen.findByText("a");
	fireEvent.click(button("Stop following"));
	context("b");
	expect(screen.getByText("a")).toBeVisible();
	expect(api.getById).toHaveBeenCalledOnce();
	fireEvent.click(button("Follow"));
	expect(screen.queryByText("a")).toBeNull();
	next.resolve({ id: "b", company: "Bravo" });
	await screen.findByText("b");
	expect(screen.getByText(/Bravo application/)).toBeVisible();
	context("b");
	context("c");
	await screen.findByRole("alert");
	context("c");
	expect(api.getById).toHaveBeenCalledTimes(3);
	fireEvent.click(button("Retry"));
	await screen.findByText("c");
	expect(api.getById).toHaveBeenCalledTimes(4);
});

it("does not dispatch a parked letter edit after the account generation changes", async () => {
	mount();
	vi.useFakeTimers();
	try {
		act(() => store().edit({ content: edited.content }));
		invalidateAccountScope();
		setAccountScope("user");
		fireEvent.click(button("Dock back"));
		await vi.advanceTimersByTimeAsync(1000);
		expect(api.update).not.toHaveBeenCalled();
		expect(api.close).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it("keeps posting on the current row, respects manual selection and follows only the next opener change", () => {
	const subject: Subject = {
		...job(""),
		applicationId: null,
		document: { kind: "resume", id: "resume" },
		posting: "job",
	};
	client.setQueryData(
		["threads"],
		["resume", "other"].map((id) => ({ id, scope: "document", workingResumeId: id, archivedAt: null })),
	);
	mount(subject);
	const context = (next: Subject) => receive({ type: "context", token: "token", subject: next });
	fireEvent.click(button("resume"));
	expect(snapshot("user")).toMatchObject({ following: true, subject: { posting: "job" }, tab: "document" });
	fireEvent.click(button("other"));
	context(subject);
	context(subject);
	expect(snapshot("user")?.subject.document?.id).toBe("other");
	expect(snapshot("user")?.subject.posting).toBeUndefined();
	fireEvent.click(button("resume"));
	expect(snapshot("user")?.subject.posting).toBe("job");
	fireEvent.click(button("other"));
	context({ ...subject, posting: "two" });
	expect(snapshot("user")).toMatchObject({ following: true, subject: { document: { id: "resume" }, posting: "two" } });
	fireEvent.click(button("Stop following"));
	fireEvent.click(button("other"));
	context(subject);
	expect(snapshot("user")).toMatchObject({ following: false, subject: { document: { id: "other" } } });
	fireEvent.click(button("Follow"));
	expect(snapshot("user")).toMatchObject({ following: true, subject: { document: { id: "resume" }, posting: "job" } });
});

it.each(["resume", "letter", "application"] as const)(
	"keeps a manual document separate from the followed %s in narrow mode",
	async (kind) => {
		const picked: Subject = { ...job(""), applicationId: null, document: { kind: "resume", id: "other" } };
		const main: Subject =
			kind === "application" ? job("a") : { ...picked, document: { kind, id: kind }, posting: "job" };
		api.getById.mockResolvedValue({ id: "a", company: "Alpha" });
		mount(picked, main);
		await screen.findByText(kind === "application" ? /Alpha application/ : new RegExp("Main " + kind));
		expect(screen.getByText("Editing other")).toBeVisible();
		expect(screen.getByRole("tab", { name: "Conversations", selected: true })).toBeVisible();
		for (let i = 0; i < 2; i++) receive({ type: "context", token: "token", subject: main });
		expect(snapshot("user")?.subject).toEqual(picked);
		expect(snapshot("user")?.main).toEqual(main);
		fireEvent.click(screen.getByRole("tab", { name: "This " + kind, selected: false }));
		expect(snapshot("user")?.subject).toEqual(main);
		expect(snapshot("user")).toMatchObject({
			following: true,
			tab: kind === "application" ? "application" : "document",
		});
		expect(screen.queryByText("Editing other")).toBeNull();
	},
);

describe("a link to a conversation the window doesn't have", () => {
	const older = { id: "older", title: "An older chat", scope: "career", archivedAt: null, lastMessageAt: new Date() };
	const follow = (pathname: string) => {
		let blocked = false;
		act(() => {
			blocked = api.block({ pathname });
		});
		expect(blocked).toBe(true);
	};
	beforeEach(() => {
		// The lookup and Retry keep their own rules here; nothing else is read again.
		client.setDefaultOptions({ queries: { staleTime: 60_000, retry: false } });
		api.getById.mockResolvedValue({ id: "a", company: "Alpha" });
	});

	it.each(["/dashboard/dorel/older", "/agent/older"])("opens the one %s names", async (path) => {
		api.lookup.mockResolvedValue([older]);
		mount(job("a"));
		await screen.findByText("a");
		follow(path);
		expect(await screen.findByRole("heading", { name: "An older chat" })).toBeVisible();
		expect(api.lookup).toHaveBeenCalledExactlyOnceWith("older");
		expect(snapshot("user")).toMatchObject({ tab: "conversations", conversation: "older" });
	});

	it("shows the list when it is gone, and for Dorel's own page", async () => {
		api.lookup.mockResolvedValue([]);
		mount(job("a"));
		await screen.findByText("a");
		follow("/dashboard/dorel/gone");
		expect(await screen.findByText("The list")).toBeVisible();
		expect(useDorelPanel.getState().conversation).toBe("list");
		follow("/dashboard/dorel");
		expect(useDorelPanel.getState().conversation).toBe("list");
		expect(api.lookup).toHaveBeenCalledOnce();
	});

	it("shows the open conversation's news on its row among the older ones in the wide window's list", async () => {
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		const windowList = renderHook(() => useConversationPages(), { wrapper });
		api.lookup.mockResolvedValue([{ ...older, unread: true }]);
		const panel = renderHook(
			({ id }: { id: string | null }) => useOpenConversation(id, useConversationPages(), new Set()),
			{ wrapper, initialProps: { id: null as string | null } },
		);
		client.setQueryData(["threads", "older"], [{ ...older, unread: true }]);
		await waitFor(() => expect(windowList.result.current.rows).toMatchObject([{ id: "older", unread: true }]));
		api.lookup.mockResolvedValue([{ ...older, unread: false }]);
		panel.rerender({ id: "older" });
		await waitFor(() => expect(windowList.result.current.rows).toMatchObject([{ id: "older", unread: false }]));
		api.lookup.mockResolvedValue([]);
		await act(async () => panel.result.current.retry());
		await waitFor(() => expect(windowList.result.current.rows).toEqual([]));
	});

	it("stays on a failed lookup and offers Retry", async () => {
		api.lookup.mockRejectedValueOnce(Error("offline")).mockResolvedValue([older]);
		mount(job("a"));
		await screen.findByText("a");
		follow("/dashboard/dorel/older");
		fireEvent.click(await screen.findByRole("button", { name: "Try the lookup again" }));
		expect(await screen.findByRole("heading", { name: "An older chat" })).toBeVisible();
	});

	it("opens an older resume conversation with its resume", async () => {
		api.lookup.mockResolvedValue([{ ...older, scope: "document", workingResumeId: "other", coverLetterId: null }]);
		mount(job("a"));
		await screen.findByText("a");
		follow("/agent/older");
		expect(await screen.findByText("Editing other")).toBeVisible();
		expect(snapshot("user")).toMatchObject({
			subject: { document: { kind: "resume", id: "other" } },
			tab: "conversations",
			conversation: "older",
		});
	});
});

it("sends a waiting run without a conversation to Build in the main window, and starts none", async () => {
	api.getById.mockResolvedValue({ id: "a", company: "Alpha" });
	api.runs = [{ applicationId: "job", threadId: null, company: "Halden Robotics", role: "Engineer", run: { id: "r" } }];
	mount(job("a"));
	fireEvent.click(await screen.findByRole("link", { name: "Halden Robotics" }));
	expect(api.send).toHaveBeenCalledWith({
		type: "navigate",
		token: "token",
		path: "/dashboard/applications/job",
		search: { show: "build" },
	});
	expect(api.navigate).not.toHaveBeenCalled();
	expect(api.start).not.toHaveBeenCalled();
	expect(screen.getByText("a")).toBeVisible();
});
