// @vitest-environment happy-dom
import type { ReportEvent } from "@reactive-resume/schema/runs";
import type { UIMessage } from "ai";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { reviewReportId } from "@reactive-resume/schema/runs";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";

const mocks = vi.hoisted(() => ({
	navigate: vi.fn(),
	read: vi.fn(async (_input: { readMessageId: string }) => ({})),
	getRun: vi.fn(),
	documents: [] as unknown[],
	send: vi.fn(),
	resume: vi.fn(),
	stop: vi.fn(),
	saveFact: vi.fn(),
	updateFact: vi.fn(),
	thread: vi.fn(async () => ({
		history: { cutoffAt: null as Date | null, withheld: [] as string[] },
		interrupted: [] as string[],
	})),
}));

vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	createLink: (component: unknown) => component,
	useNavigate: () => mocks.navigate,
	useRouteContext: () => ({ session: { user: { id: "test-user", timezone: "UTC" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	streamClient: { agent: { messages: { send: mocks.send, resume: mocks.resume } } },
	client: {
		runs: { get: mocks.getRun },
		agent: {
			attachments: { create: vi.fn() },
			messages: { stop: mocks.stop },
			// The saved copy after Stop is the browser suites' job; here the read fails and the local transcript stays.
			threads: { update: mocks.read, get: async () => Promise.reject(new Error("Offline")) },
		},
		career: { saveFact: mocks.saveFact, updateFact: mocks.updateFact, forgetFact: vi.fn() },
	},
	orpc: {
		webAccess: {
			status: {
				key: () => ["web-access"],
				queryOptions: () => ({
					queryKey: ["web-access"],
					queryFn: async () => ({ provider: "firecrawl", managed: false, searxng: false }),
				}),
			},
		},
		agent: {
			threads: {
				list: { key: () => ["threads"] },
				attention: { key: () => ["attention"] },
				get: {
					queryOptions: ({ input }: { input: { id: string } }) => ({
						queryKey: ["thread", input.id],
						queryFn: mocks.thread,
					}),
				},
			},
		},
		documents: { list: { queryOptions: () => ({ queryKey: ["documents"], queryFn: async () => mocks.documents }) } },
		career: {
			facts: { key: () => ["facts"] },
			stories: { key: () => ["stories"] },
			profile: { queryOptions: () => ({ queryKey: ["profile"], queryFn: async () => ({ memoryMode: "off" }) }) },
		},
	},
}));

import { ChatView } from "./coach-chat";
import { Composer } from "./coach-thread";
import { QuestionCard } from "@/features/assistant/question-card";
import { useAssistantChat } from "@/features/assistant/use-assistant-chat";
import { setAccountScope } from "@/libs/auth/account-scope";
import { getLocaleMessages } from "@/libs/locale";

const knowledge = {
	loaded: true,
	updatedAt: 0,
	isPending: false,
	isError: false,
	retry: vi.fn(),
	all: [],
	active: [],
	kept: 0,
	stories: [],
	allStories: [],
	sharedFor: () => ({ facts: [], stories: [] }),
};
const input = { question: "Which office?", choices: ["Berlin", "London"] };
const question = (state = "input-available", extra: Record<string, unknown> = {}) => ({
	type: "tool-ask_user_question",
	toolCallId: "q-1",
	state,
	input,
	...extra,
});
const assistant = (part = question(), id = "a-1"): UIMessage => ({ id, role: "assistant", parts: [part] }) as UIMessage;
const textMessage = (text: string, id = "a-2"): UIMessage =>
	({ id, role: "assistant", parts: [{ type: "text", text, state: "done" }] }) as UIMessage;
const userMessage = (text: string, id = "u-2"): UIMessage =>
	({ id, role: "user", parts: [{ type: "text", text }] }) as UIMessage;

const frame = (chunk: object) => `data: ${JSON.stringify(chunk)}\n\n`;
async function* reply(id = "a-1") {
	for (const chunk of [
		{ type: "start", messageId: id },
		{ type: "start-step" },
		{ type: "text-start", id: "text-1" },
		{ type: "text-delta", id: "text-1", delta: "Continued with your answer." },
		{ type: "text-end", id: "text-1" },
		{ type: "finish-step" },
		{ type: "finish", finishReason: "stop" },
	])
		yield frame(chunk);
}

type ToolPart = UIMessage["parts"][number] & {
	toolCallId?: string;
	state?: string;
	output?: unknown;
};

/** Persist a question answer like the server's merge, so mounts can round-trip through serialized data. */
function answer(stored: UIMessage, incoming: UIMessage): UIMessage {
	const answered = (incoming.parts as ToolPart[]).find(
		(part) => part.type === "tool-ask_user_question" && part.state === "output-available",
	);
	if (!answered) return stored;
	return {
		...stored,
		parts: (stored.parts as ToolPart[]).map((part) =>
			part.type === "tool-ask_user_question" && part.toolCallId === answered.toolCallId
				? { ...part, state: "output-available", output: answered.output }
				: part,
		) as UIMessage["parts"],
	};
}

function mount(
	messages: UIMessage[],
	applicationId: string | null = null,
	activeRun = false,
	knowledgeState: typeof knowledge = knowledge,
	listAt?: number,
	initialAt?: number,
	unread = true,
	variant: "page" | "sheet" = "page",
) {
	const cache = new QueryClient();
	const view = (at?: number) => (
		<QueryClientProvider client={cache}>
			<I18nProvider i18n={i18n}>
				<ChatView
					listAt={at}
					unread={unread}
					initialAt={initialAt}
					threadId="thread-1"
					knowledge={knowledgeState}
					context={{ document: false, posting: false, memory: true }}
					connection="Local"
					onChangeConnection={() => {}}
					header={() => null}
					empty={() => null}
					privacy={() => null}
					placeholder="Ask coach"
					variant={variant}
					createThread={async () => "thread-1"}
					onThreadCreated={() => {}}
					applicationId={applicationId}
					prompt={null}
					onPromptSent={() => {}}
					initialMessages={messages}
					activeRun={activeRun}
					readOnly={false}
				/>
			</I18nProvider>
		</QueryClientProvider>
	);
	const result = render(view(listAt));
	return { ...result, reportArrived: (at: number) => result.rerender(view(at)) };
}

beforeEach(() => {
	setAccountScope("coach-account");
	vi.clearAllMocks();
	mocks.read.mockReset();
	mocks.documents = [];
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	mocks.send.mockImplementation(async () => reply());
});
afterEach(cleanup);

it("answers, continues, persists and restores a choice", async () => {
	let persisted = assistant();
	mocks.send.mockImplementation(async ({ message }: { message: UIMessage }) => {
		persisted = answer(persisted, message);
		return reply();
	});
	const view = mount([persisted]);
	fireEvent.click(screen.getByRole("button", { name: "London" }));
	await screen.findByText("Continued with your answer.");
	expect(mocks.send).toHaveBeenCalledTimes(1);
	expect(mocks.send.mock.calls[0]?.[0].message.id).toBe("a-1");
	expect(screen.getByText("You answered: London")).toBeDefined();
	expect(persisted.parts[0]).toMatchObject({ state: "output-available", output: "London" });
	view.unmount();
	mount([persisted]);
	expect(screen.getByText("You answered: London")).toBeDefined();
	expect(screen.queryByRole("button", { name: "London" })).toBeNull();
});

it.each([
	{ button: "Search the web", approved: true },
	{ button: "Skip", approved: false },
])("waits for a decision on the exact web query in chat history: $button", async ({ button, approved }) => {
	const query = 'site:example.com "Platform Engineer" Lisbon';
	const message: UIMessage = {
		id: "search-request",
		role: "assistant",
		parts: [
			{
				type: "tool-search_web",
				toolCallId: "search",
				state: "approval-requested",
				input: { query },
				approval: { id: "approval-1" },
			},
		],
	};
	mount([message]);
	expect(screen.getByText(query)).toBeVisible();
	expect(mocks.send).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: button }));
	await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
	expect(mocks.send.mock.calls[0]?.[0].message.parts[0]).toMatchObject({
		state: "approval-responded",
		input: { query },
		approval: { id: "approval-1", approved },
	});
});

it("trims a custom answer before sending it", async () => {
	mount([assistant()]);
	const text = screen.getByLabelText("Answer in your own words");
	fireEvent.change(text, { target: { value: "  Munich  " } });
	fireEvent.submit(text.closest("form") as HTMLFormElement);
	await screen.findByText("You answered: Munich");
	expect(mocks.send.mock.calls[0]?.[0].message.parts[0].output).toBe("Munich");
});

// Was flaky on CI: another test file's account switch reached this worker through Node's process-wide BroadcastChannel
// and fenced the account mid-test. apps/web/vitest.setup.ts now keeps each file's account scope to itself.
it.each(["finished", "account changed"])("refreshes saved web status after a reply: %s", async (outcome) => {
	setAccountScope("web-search-owner");
	const queryClient = new QueryClient();
	queryClient.setQueryData(["web-access"], { search: true });
	let release: (() => void) | undefined;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	mocks.send.mockImplementation(async () => {
		await held;
		return reply();
	});
	const { result } = renderHook(
		() =>
			useAssistantChat({
				threadId: "web-search",
				initialMessages: [],
				resume: false,
				context: { document: false, posting: false },
				onFinish: () => {},
			}),
		{ wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> },
	);
	let sending: Promise<void> | undefined;
	act(() => {
		sending = result.current.sendMessage({ text: "Find public roles." });
	});
	await waitFor(() => expect(mocks.send).toHaveBeenCalled());
	if (outcome === "account changed") setAccountScope("different-owner");
	await act(async () => {
		release?.();
		await sending;
	});
	if (outcome === "finished")
		await waitFor(() => expect(queryClient.getQueryState(["web-access"])?.isInvalidated).toBe(true));
	else expect(queryClient.getQueryState(["web-access"])?.isInvalidated).toBe(false);
	queryClient.clear();
	setAccountScope(null);
});

it("shows a recorded web failure with in-place repair instead of hiding the failed tool", async () => {
	mount([
		{
			id: "failed-web",
			role: "assistant",
			parts: [
				{
					type: "tool-search_web",
					toolCallId: "search",
					state: "output-error",
					input: { query: "Public roles" },
					errorText: "Web access failed (auth).",
				},
			],
		},
	] as UIMessage[]);
	expect(await screen.findByText(/Firecrawl · .*rejected the API key/)).toBeTruthy();
	expect(screen.getByRole("button", { name: "Set up web access" })).toBeTruthy();
});

it("does not offer an old unanswered question as actionable", () => {
	mount([assistant(), userMessage("Never mind, another topic."), textMessage("New reply.")]);
	expect(screen.queryByRole("button", { name: "Berlin" })).toBeNull();
	expect(screen.queryByText("You answered: Berlin")).toBeNull();
	cleanup();
	mount([assistant(), textMessage("New reply.")]);
	expect(screen.queryByRole("button", { name: "Berlin" })).toBeNull();
	expect(mocks.send).not.toHaveBeenCalled();
});

it("shows terminal question states without offering an answer the server cannot merge", () => {
	mount([assistant(question("output-error", { errorText: "Invalid tool input" }))]);
	expect(screen.getByText("This question couldn't be asked. Send a new message to continue.")).toBeDefined();
	expect(screen.queryByRole("button", { name: "Berlin" })).toBeNull();
	expect(mocks.send).not.toHaveBeenCalled();
	cleanup();
	mount([assistant(question("input-streaming"))]);
	expect(screen.getByText("This question didn't finish.")).toBeDefined();
	expect(screen.queryByRole("button", { name: "Berlin" })).toBeNull();
	expect(mocks.send).not.toHaveBeenCalled();
});

it("accepts only the first of two activations before a render", async () => {
	let persisted = assistant();
	mocks.send.mockImplementation(async ({ message }: { message: UIMessage }) => {
		persisted = answer(persisted, message);
		return reply();
	});
	mount([assistant()]);
	const berlin = screen.getByRole("button", { name: "Berlin" });
	const london = screen.getByRole("button", { name: "London" });
	act(() => {
		fireEvent.click(berlin);
		fireEvent.click(london);
	});
	await screen.findByText("You answered: Berlin");
	expect(screen.queryByText("You answered: London")).toBeNull();
	await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
	expect(mocks.send.mock.calls[0]?.[0].message.parts[0].output).toBe("Berlin");
	expect(persisted.parts[0]).toMatchObject({ output: "Berlin" });
});

it("locks the question until a pending active-run resume settles", async () => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	mocks.resume.mockImplementation(async () => {
		await gate;
		return (async function* () {
			yield frame({ type: "start", messageId: "a-1" });
			yield frame({ type: "tool-input-available", toolCallId: "q-1", toolName: "ask_user_question", input });
			yield frame({ type: "finish", finishReason: "tool-calls" });
		})();
	});
	mount([assistant()], null, true);
	await waitFor(() => expect(mocks.resume).toHaveBeenCalled());
	expect((screen.getByRole("button", { name: "Berlin" }) as HTMLButtonElement).disabled).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "Berlin" }));
	expect(mocks.send).not.toHaveBeenCalled();
	await act(async () => release?.());
	await waitFor(() =>
		expect((screen.getByRole("button", { name: "Berlin" }) as HTMLButtonElement).disabled).toBe(false),
	);
});

it("aborts a pending resume RPC and unlocks choices when stopped", async () => {
	let signal: AbortSignal | undefined;
	mocks.resume.mockImplementation(
		(_input, options?: { signal?: AbortSignal }) =>
			new Promise((_resolve, reject) => {
				signal = options?.signal;
				signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
			}),
	);
	mocks.stop.mockResolvedValue(undefined);
	mount([assistant()], null, true);
	await waitFor(() => expect(mocks.resume).toHaveBeenCalled());
	fireEvent.click(screen.getByRole("button", { name: /stop/i }));
	await waitFor(() =>
		expect((screen.getByRole("button", { name: "Berlin" }) as HTMLButtonElement).disabled).toBe(false),
	);
	expect(signal?.aborted).toBe(true);
});

it("keeps a newer resume locked when a superseded request settles late", async () => {
	const release: Array<() => void> = [];
	// A response can arrive after cancellation; it must not clear the newer request's busy state.
	mocks.resume.mockImplementation(() => new Promise((resolve) => release.push(() => resolve(reply()))));
	const queryClient = new QueryClient();
	const { result } = renderHook(
		() =>
			useAssistantChat({
				threadId: "overlapping-resumes",
				initialMessages: [assistant()],
				resume: false,
				context: { document: false, posting: false, memory: true },
				onFinish: () => {},
			}),
		{ wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> },
	);
	let first: Promise<void> | undefined;
	let second: Promise<void> | undefined;
	act(() => {
		first = result.current.resumeStream();
	});
	await waitFor(() => expect(mocks.resume).toHaveBeenCalledTimes(1));
	act(() => {
		second = result.current.resumeStream();
	});
	await waitFor(() => expect(mocks.resume).toHaveBeenCalledTimes(2));
	await act(async () => {
		release[0]?.();
		await first;
	});
	expect(result.current.resuming).toBe(true);
	await act(async () => {
		release[1]?.();
		await second;
	});
	expect(result.current.resuming).toBe(false);
});

it("retries a failed continuation with the same persisted answer", async () => {
	let persisted = assistant();
	let attempt = 0;
	mocks.send.mockImplementation(async ({ message }: { message: UIMessage }) => {
		persisted = answer(persisted, message);
		attempt += 1;
		if (attempt === 1)
			return (async function* () {
				yield frame({ type: "start", messageId: "a-1" });
				yield frame({ type: "error", errorText: "Provider unavailable." });
			})();
		return reply();
	});
	mount([persisted]);
	fireEvent.click(screen.getByRole("button", { name: "Berlin" }));
	await screen.findByRole("alert");
	expect(screen.getByRole("alert").textContent).toContain("Provider unavailable");
	expect(persisted.parts[0]).toMatchObject({ state: "output-available", output: "Berlin" });
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	await screen.findByText("Continued with your answer.");
	expect(mocks.send).toHaveBeenCalledTimes(2);
});

it("keeps the card visible but inert while busy or read-only", () => {
	const onAnswer = vi.fn();
	const view = render(
		<I18nProvider i18n={i18n}>
			<QuestionCard part={question()} readOnly={false} busy onAnswer={onAnswer} />
		</I18nProvider>,
	);
	expect((screen.getByRole("button", { name: "Berlin" }) as HTMLButtonElement).disabled).toBe(true);
	const inputElement = screen.getByLabelText("Answer in your own words");
	fireEvent.change(inputElement, { target: { value: "  " } });
	fireEvent.submit(inputElement.closest("form") as HTMLFormElement);
	expect(onAnswer).not.toHaveBeenCalled();
	view.rerender(
		<I18nProvider i18n={i18n}>
			<QuestionCard part={question()} readOnly onAnswer={onAnswer} />
		</I18nProvider>,
	);
	expect(screen.queryByRole("button", { name: "Berlin" })).toBeNull();
	view.rerender(
		<I18nProvider i18n={i18n}>
			<QuestionCard part={question("input-streaming")} readOnly={false} busy onAnswer={onAnswer} />
		</I18nProvider>,
	);
	expect(screen.queryByText("This question didn't finish.")).toBeNull();
});

it("marks a reply that ended early after a reopen, without crediting Knowledge to an empty one", async () => {
	const used = {
		context: { facts: ["f-1"], stories: [], preferences: true, applications: false, offers: [], web: false },
	};
	const asked = { ...userMessage("Answer slowly please."), metadata: used } as UIMessage;
	mocks.thread.mockResolvedValue({ history: { cutoffAt: null, withheld: [] }, interrupted: ["a-2"] });
	const view = mount([asked, { id: "a-2", role: "assistant", parts: [] } as UIMessage]);
	await screen.findByText("Stopped before answering.");
	expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
	expect(screen.queryByText("Sent")).toBeNull();
	view.unmount();
	mount([asked, textMessage("word0 word1 word27")]);
	await screen.findByText("Stopped before the answer finished.");
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
	expect(mocks.send.mock.calls[0]?.[0].message).toMatchObject({
		role: "user",
		parts: [{ type: "text", text: "Continue" }],
	});
});

it("says which messages Knowledge changes hold back, as the server names them", async () => {
	mocks.thread.mockResolvedValue({
		history: { cutoffAt: new Date("2026-10-30T10:00:00Z"), withheld: ["u-2", "a-2"] },
		interrupted: [],
	});
	mount([userMessage("My code word is PELICAN-42."), textMessage("Noted."), userMessage("What was it?", "u-3")]);
	await screen.findByText(/Messages above aren't sent to the AI anymore/);
});

it("remembers a message only after the user reviews it, in Never mode, without asking the AI", async () => {
	mocks.saveFact.mockResolvedValue({ id: "fact-1" });
	mount([userMessage("I mentored three junior designers; two were promoted.", "u-9")], "application-1");
	fireEvent.click(screen.getByRole("button", { name: "Remember" }));
	const field = screen.getByRole("textbox", { name: "Remember as a fact in Knowledge" });
	fireEvent.change(field, { target: { value: "Mentored three junior designers" } });
	fireEvent.click(screen.getAllByRole("button", { name: "Remember" }).at(-1) as HTMLElement);
	await screen.findByText("Added to Knowledge.");
	expect(mocks.saveFact).toHaveBeenCalledWith(
		{
			applicationId: "application-1",
			text: "Mentored three junior designers",
			category: "accomplishment",
			source: { kind: "user-message", id: "u-9", quote: "I mentored three junior designers; two were promoted." },
		},
		{ context: { accountId: "coach-account" } },
	);
	expect(mocks.send).not.toHaveBeenCalled();
});

it("says an automatic memory is private to one application and shares it only when asked", async () => {
	mocks.updateFact.mockResolvedValue(undefined);
	const remembered = {
		id: "a-3",
		role: "assistant",
		parts: [
			{
				type: "tool-remember_fact",
				toolCallId: "r-1",
				state: "output-available",
				input: {},
				output: {
					status: "saved",
					id: "fact-2",
					fact: {
						applicationId: "application-1",
						text: "I gave a talk on design tokens.",
						category: "accomplishment",
						source: { kind: "user-message", id: "row-1", quote: "I gave a talk on design tokens." },
					},
				},
			},
		],
	} as UIMessage;
	const fact = { id: "fact-2", applicationId: "application-1", company: "Figma", status: "active", text: "x" };
	mount([remembered], "application-1", false, { ...knowledge, all: [fact] as never });
	await screen.findByText(/Remembered for/);
	fireEvent.click(screen.getByRole("button", { name: "Use for all applications" }));
	await waitFor(() => expect(mocks.updateFact).toHaveBeenCalledWith({ id: "fact-2", share: true }));
});

it("names a lost connection and offers another AI connection only for provider failures", async () => {
	mocks.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	mount([]);
	const view = screen.getByRole("textbox", { name: `Message ${ASSISTANT_NAME}` });
	fireEvent.change(view, { target: { value: "Hello" } });
	fireEvent.keyDown(view, { key: "Enter" });
	await screen.findByText(`Couldn't reach ${APP_NAME}. Check your internet connection, then try again.`);
	expect(screen.queryByRole("button", { name: "Change connection" })).toBeNull();
});

it("keeps the coach draft when sending is declined, and clears only after successful send", async () => {
	const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	render(
		<I18nProvider i18n={i18n}>
			<Composer
				variant="page"
				placeholder="Ask about your next career step…"
				draftKey="shared-chrome"
				chips={<span>Applications context</span>}
				privacy={() => <p>Coach privacy stays here</p>}
				streaming={false}
				disabled={false}
				ensureThread={async () => "thread"}
				onSend={send}
				onStop={() => {}}
			/>
		</I18nProvider>,
	);
	const input = screen.getByRole("textbox", { name: `Message ${ASSISTANT_NAME}` });
	fireEvent.change(input, { target: { value: "My career draft" } });
	fireEvent.keyDown(input, { key: "Enter", isComposing: true });
	expect(send).not.toHaveBeenCalled();
	fireEvent.keyDown(input, { key: "Enter" });
	await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	expect(input).toHaveValue("My career draft");
	expect(screen.getByText("Applications context")).toBeVisible();
	expect(screen.getByText("Coach privacy stays here")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => expect(input).toHaveValue(""));
	expect(send).toHaveBeenLastCalledWith("My career draft", []);
});

it("shimmers each working phrase on its own, never through a shimmering parent that would show them all at once", async () => {
	mocks.resume.mockImplementation(() => new Promise(() => {}));
	const view = mount([assistant()], null, true);
	await waitFor(() => expect(mocks.resume).toHaveBeenCalled());
	const phrases = ["Thinking…", "Reading what you shared…", "Still working…"].map((text) =>
		Array.from(view.container.querySelectorAll("span[aria-hidden='true']")).find((node) => node.textContent === text),
	);
	for (const phrase of phrases) {
		expect(phrase?.classList.contains("shimmer")).toBe(true);
		expect(phrase?.parentElement?.closest(".shimmer, [data-slot='trace-title']")).toBeNull();
	}
});

it("opens one of the job's copies from its Coach with the job, and any other resume without it", async () => {
	mocks.documents = [
		{ id: "copy-1", type: "resume", name: "Harbor copy", isLocked: false, application: { id: "job-1" } },
		{ id: "base", type: "resume", name: "Base resume", isLocked: false, application: null },
	];
	mount([textMessage("Led the migration to Postgres.")], "job-1");
	fireEvent.click(await screen.findByRole("button", { name: "Add to resume" }));
	fireEvent.click(await screen.findByRole("menuitem", { name: "Harbor copy" }));
	expect(mocks.navigate).toHaveBeenCalledWith({
		to: "/builder/$resumeId",
		params: { resumeId: "copy-1" },
		search: { applicationId: "job-1" },
	});

	// A resume the job doesn't own opens without it: its assistant and Check would otherwise work for this job.
	cleanup();
	mocks.navigate.mockClear();
	mount([textMessage("Led the migration to Postgres.")], "job-1");
	fireEvent.click(await screen.findByRole("button", { name: "Add to resume" }));
	fireEvent.click(await screen.findByRole("menuitem", { name: "Base resume" }));
	expect(mocks.navigate).toHaveBeenCalledWith({ to: "/builder/$resumeId", params: { resumeId: "base" }, search: {} });

	// The Coach in Career has no job, so the editor returns to Documents.
	cleanup();
	mocks.navigate.mockClear();
	mount([textMessage("Led the migration to Postgres.")]);
	fireEvent.click(await screen.findByRole("button", { name: "Add to resume" }));
	fireEvent.click(await screen.findByRole("menuitem", { name: "Base resume" }));
	expect(mocks.navigate).toHaveBeenCalledWith({ to: "/builder/$resumeId", params: { resumeId: "base" }, search: {} });
});

it("opens the saved data-run part in place", async () => {
	mocks.getRun.mockResolvedValue({
		id: "run",
		procedure: "resume-package",
		status: "canceled",
		updatedAt: new Date(),
		display: { kept: [], stoppedAt: null, subject: { company: "Halden", role: "Engineer" } },
		steps: [],
	});
	mount([{ id: "report", role: "assistant", parts: [{ type: "data-run", data: { runId: "run" } }] }]);
	fireEvent.click(await screen.findByRole("button", { name: "Steps" }));
	expect(screen.getByRole("list", { name: "Build steps" })).toBeVisible();
	expect(screen.getByRole("button", { name: "Hide steps" })).toBeVisible();
});

it("adds an arriving report to the mounted transcript and reads it only when visible", async () => {
	const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
	try {
		const at = new Date();
		const detail = {
			thread: { lastMessageAt: at },
			history: { cutoffAt: null, withheld: [] },
			interrupted: [],
			messages: [
				{
					id: "report",
					role: "assistant",
					parts: [
						{ type: "text", text: "The package is ready." },
						{ type: "data-run", data: { runId: "run" } },
					],
				},
			],
		};
		mocks.thread.mockResolvedValueOnce(detail);
		mount([], null, false, knowledge, at.getTime());
		expect(await screen.findByText("The package is ready.")).toBeVisible();
		expect(mocks.read).not.toHaveBeenCalled();
		visibility.mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await waitFor(() =>
			expect(mocks.read).toHaveBeenCalledWith(
				{ id: "thread-1", read: true, readMessageId: "report" },
				{ context: { accountId: "coach-account" } },
			),
		);
		document.dispatchEvent(new Event("visibilitychange"));
		expect(mocks.read).toHaveBeenCalledTimes(1);
	} finally {
		visibility.mockRestore();
	}
});

it.each([true, false])("marks a briefly opened report only when its transcript is current (current: %s)", (current) => {
	mocks.thread.mockImplementationOnce(() => new Promise(() => {}));
	const view = mount(
		[{ id: "saved", role: "assistant", parts: [{ type: "text", text: "The package is ready." }] }],
		null,
		false,
		knowledge,
		200,
		current ? 200 : 100,
	);
	expect(screen.getByText("The package is ready.")).toBeVisible();
	view.unmount();
	expect(mocks.read).toHaveBeenCalledTimes(current ? 1 : 0);
});

it("shows a delayed report in the open conversation and marks it read after it arrives", async () => {
	const before = textMessage("I started your package.");
	const view = mount([before], "application");
	expect(await screen.findByText("I started your package.")).toBeVisible();
	expect(mocks.read).not.toHaveBeenCalled();
	const report = {
		thread: { lastMessageAt: new Date(300) },
		history: { cutoffAt: null, withheld: [] },
		interrupted: [],
		messages: [
			before,
			{
				id: "late",
				role: "assistant",
				parts: [
					{ type: "text", text: "I need the posting." },
					{ type: "data-run", data: { runId: "run" } },
				],
			},
		],
	};
	mocks.thread.mockResolvedValueOnce(report);
	view.reportArrived(300);
	expect(await screen.findByText("I need the posting.")).toBeVisible();
	expect(screen.getByText("I started your package.")).toBeVisible();
	await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
});

it("shows a review's text-only message in the open conversation, but not another reply it missed", async () => {
	const before = textMessage("I started the review.");
	const view = mount([before], "application");
	expect(await screen.findByText("I started the review.")).toBeVisible();
	const id = reviewReportId({ id: "run", attempts: 1 }, "completed");
	mocks.thread.mockResolvedValueOnce(
		historyAt(300, [
			before,
			textMessage("Another window's reply.", "elsewhere"),
			textMessage("The review is ready.", id),
		]),
	);
	view.reportArrived(300);
	expect(await screen.findByText("The review is ready.")).toBeVisible();
	expect(screen.queryByText("Another window's reply.")).not.toBeInTheDocument();
	expect(screen.queryByRole("button", { name: "Steps" })).not.toBeInTheDocument();
});

it.each([true, false])("reads a fresh transcript ahead of its list on quick close (list unread: %s)", (unread) => {
	mocks.thread.mockImplementationOnce(() => new Promise(() => {}));
	const view = mount([textMessage("Fresh reply", "fresh")], "application", false, knowledge, 100, 200, unread);
	expect(screen.getByText("Fresh reply")).toBeVisible();
	view.unmount();
	expect(mocks.read).toHaveBeenCalledWith({ id: "thread-1", read: true, readMessageId: "fresh" }, expect.anything());
});

it("inserts all delayed reports in saved order around local turns, preserving the composer and latest reply", async () => {
	const start = textMessage("Started", "start");
	const local = userMessage("Local question", "question");
	const newest = textMessage("Latest reply", "last");
	const report = (id: string) => ({
		id,
		role: "assistant",
		parts: [
			{ type: "text", text: id },
			{ type: "data-run", data: { runId: "run" } },
		],
	});
	const view = mount([start, local, newest], "application", false, knowledge, 100, 100, false);
	const input = screen.getByRole("textbox", { name: `Message ${ASSISTANT_NAME}` });
	fireEvent.change(input, { target: { value: "Unsent draft" } });
	const detail = {
		thread: { lastMessageAt: new Date(300), lastReadAt: new Date(300) },
		history: { cutoffAt: null, withheld: [] },
		interrupted: [],
		messages: [
			start,
			report("First report"),
			report("Second report"),
			userMessage("Saved question", "question"),
			report("Third report"),
			newest,
		],
	};
	mocks.thread.mockResolvedValueOnce(detail);
	view.reportArrived(300);
	await screen.findByText("Third report");
	expect(view.container.textContent).toMatch(
		/Started.*First report.*Second report.*Local question.*Third report.*Latest reply/s,
	);
	expect(screen.queryByText("Saved question")).toBeNull();
	expect(screen.getAllByText("First report")).toHaveLength(1);
	expect(input).toHaveValue("Unsent draft");
	expect(mocks.read).not.toHaveBeenCalled();
});

it.each<[string | null, string]>([
	["job", "This run"],
	[null, "Tessel Grid build"],
	["another", "Tessel Grid build"],
])("shows a run read by the answer in conversation %s", (applicationId, label) => {
	const message = {
		...textMessage("No reason was recorded."),
		metadata: { context: { runs: [{ id: "run", applicationId: "job", company: "Tessel Grid" }] } },
	};
	mount([{ ...userMessage("What did reviewer C flag?"), metadata: { context: {} } }, message], applicationId);
	expect(screen.getByText("Used")).toBeDefined();
	expect(screen.getByText(label)).toBeDefined();
});

it("shows the AI searches an answer read as one source, apart from the builds", () => {
	const searches = ["one", "two"].map((id) => ({ id, applicationId: null, company: null, procedure: "role-search" }));
	const runs = [{ id: "run", applicationId: "job", company: "Tessel Grid" }, ...searches];
	const message = { ...textMessage("Two searches ran this week."), metadata: { context: { runs } } };
	mount([{ ...userMessage("What did the searches find?"), metadata: { context: {} } }, message], null);
	expect(screen.getAllByRole("button", { name: "AI search" })).toHaveLength(1);
	expect(screen.getAllByText(/ build$/)).toHaveLength(1);
});

const resumeEvent = "build:run:2:resume";
it("finishes a streamed resume without sending the confirmation back as a question answer", async () => {
	const confirmation = "I resumed the build from step 1.";
	mocks.send.mockResolvedValueOnce(
		(async function* () {
			yield frame({ type: "start", messageId: "a-1" });
			yield frame({ type: "start-step" });
			yield frame({ type: "tool-input-available", toolCallId: "resume", toolName: "resume_run", input: {} });
			yield frame({
				type: "tool-output-available",
				toolCallId: "resume",
				output: { resumed: true, runId: "run", reportId: resumeEvent },
			});
			yield frame({ type: "text-start", id: "confirmation" });
			yield frame({ type: "text-delta", id: "confirmation", delta: confirmation });
			yield frame({ type: "text-end", id: "confirmation" });
			yield frame({ type: "finish-step" });
			yield frame({ type: "finish", finishReason: "tool-calls" });
		})(),
	);
	const queryClient = new QueryClient();
	const { result } = renderHook(
		() =>
			useAssistantChat({
				threadId: "paused-build",
				initialMessages: [],
				resume: false,
				context: { document: false, posting: false, memory: true },
				onFinish: () => {},
			}),
		{ wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> },
	);
	await act(async () => {
		await result.current.sendMessage({ text: "Here is the posting." });
	});
	expect(mocks.send).toHaveBeenCalledTimes(1);
	expect(result.current.status).toBe("ready");
	expect(result.current.messages.at(-1)?.parts).toContainEqual(
		expect.objectContaining({ type: "text", text: confirmation }),
	);
});

function resumeAnswer() {
	const response = textMessage("Continuing from the paused step.");
	response.parts.unshift({
		type: "tool-resume_run",
		toolCallId: "resume",
		state: "output-available",
		input: {},
		output: { resumed: true, runId: "run", reportId: resumeEvent },
	});
	return response;
}
function runReport(id: string, text: string) {
	const message = textMessage(text, id);
	message.parts.push({ type: "data-run", data: { runId: "run" } });
	return message;
}
const reportText = "You sent the posting. I went on from step 1.";

function historyAt(at: number, messages: UIMessage[]) {
	return {
		thread: { lastMessageAt: new Date(at), lastReadAt: new Date(100) },
		history: { cutoffAt: null, withheld: [] },
		interrupted: [],
		messages,
	};
}

const runCards = () => screen.findAllByRole("button", { name: "Steps" });
/** The message a run card sits in, by its text. */
const cardMessages = async () =>
	(await runCards()).map((card) => card.closest("[data-message-id]")?.getAttribute("data-message-id"));
function shownRuns(procedure = "resume-package") {
	mocks.getRun.mockImplementation(async ({ id }: { id: string }) => ({
		id,
		procedure,
		status: "canceled",
		updatedAt: new Date(),
		display: {
			kept: [],
			stoppedAt: null,
			subject: procedure === "role-search" ? null : { company: `Company of ${id}`, role: "Engineer" },
		},
		steps: [],
	}));
}
function reportOf(runId: string, id: string) {
	const message = textMessage(`Text of ${id}`, id);
	message.parts.push({ type: "data-run", data: { runId } });
	return message;
}

it("shows one card for a run's three reports, under the latest, and each report's own text", async () => {
	shownRuns();
	const reports = ["first", "second", "third"].map((id) => reportOf("run", id));
	mount([...reports, userMessage("Thanks."), textMessage("Any time.", "answer")]);
	expect(await cardMessages()).toEqual(["third"]);
	for (const id of ["first", "second", "third"]) expect(screen.getByText(`Text of ${id}`)).toBeVisible();
	// Nothing stands where the card was: the text, then the row with Copy.
	const parts = (id: string) => screen.getByText(`Text of ${id}`).closest(".grid")?.childElementCount;
	expect([parts("first"), parts("second"), parts("third")]).toEqual([2, 2, 3]);
});

const STORED = "The stored English.";
/** A report as the server stores it: its text, and what happened. */
const reportWith = (event: unknown, text = STORED, id = "report") =>
	({
		id,
		role: "assistant",
		parts: [
			{ type: "text", text },
			{ type: "data-run", data: { runId: "run", event } },
		],
	}) as unknown as UIMessage;
const editorStep = { key: "editor", position: 4 };
const eachReport: { event: ReportEvent; english: string; german: string }[] = [
	{
		event: {
			version: 1,
			kind: "completed",
			company: "Halden",
			resume: true,
			targetingNote: true,
			rounds: [{ step: { key: "review_1", position: 7 }, passed: 2, answered: 3 }],
		},
		english:
			"The package for Halden is built: a resume and the targeting note. Review round 1: 2 of 3 reviewers passed it.",
		german:
			"Das Paket für Halden ist erstellt: ein Lebenslauf und die Ausrichtungsnotiz. Prüfrunde 1: Bei 2 von 3 Prüfern bestanden.",
	},
	{
		event: {
			version: 1,
			kind: "failed",
			company: "Halden",
			stopped: editorStep,
			failureCode: "few-reviewers",
			failureValues: null,
			kept: [0, 1, 2],
		},
		english:
			"The Halden build failed at the Editor step. Too few reviewers answered. No new package was published. I kept the results of steps 1, 2, 3.",
		german:
			"Die Lebenslauf-Erstellung für Halden ist beim Schritt „Lektorat“ fehlgeschlagen. Zu wenige Prüfer haben geantwortet. Es wurde kein neues Paket veröffentlicht. Die Ergebnisse der Schritte 1, 2 und 3 habe ich behalten.",
	},
	{
		event: {
			version: 1,
			kind: "provider-limit",
			company: "Halden",
			stopped: editorStep,
			provider: "Work key",
			until: "2027-01-01T15:00:00.000Z",
		},
		english:
			"The Halden build is paused at Editor. Work key hit its limit. I'll go on at Fri, Jan 1, 3:00 PM when the limit resets.",
		german:
			"Die Lebenslauf-Erstellung für Halden ist beim Schritt „Lektorat“ pausiert. Work key hat das Limit erreicht. Sobald das Limit zurückgesetzt wird, mache ich weiter: Fr., 1. Jan., 15:00.",
	},
	{
		event: {
			version: 1,
			kind: "needs-input",
			company: "Halden",
			stopped: { key: "setup", position: 0 },
			posting: true,
		},
		english:
			"I couldn't start the Halden build. Reply with the posting or a public HTTPS link, and I'll go on from step 1.",
		german:
			"Ich konnte die Lebenslauf-Erstellung für Halden nicht starten. Antworten Sie mit der Stellenanzeige oder einem öffentlichen HTTPS-Link, dann mache ich ab Schritt 1 weiter.",
	},
	{
		event: { version: 1, kind: "resume", company: "Halden", stopped: editorStep },
		english: "You pressed Resume on the application. The Halden build is queued to continue at Editor.",
		german:
			"Sie haben in der Bewerbung „Fortsetzen“ gewählt. Die Lebenslauf-Erstellung für Halden ist in der Warteschlange und geht beim Schritt „Lektorat“ weiter.",
	},
	{
		event: { version: 1, kind: "retry", company: "Halden", stopped: editorStep },
		english: "You pressed Retry on the application. The Halden build is queued to continue at Editor.",
		german:
			"Sie haben in der Bewerbung „Wiederholen“ gewählt. Die Lebenslauf-Erstellung für Halden ist in der Warteschlange und geht beim Schritt „Lektorat“ weiter.",
	},
	{
		event: { version: 1, kind: "posting-reply", stopped: { key: "setup", position: 0 } },
		english: "You sent the posting. I went on from step 1.",
		german: "Sie haben die Stellenanzeige gesendet. Ich habe ab Schritt 1 weitergemacht.",
	},
];

it.each(eachReport.flatMap((report) => (["page", "sheet"] as const).map((variant) => ({ ...report, variant }))))(
	"says a $event.kind report in the reader's language, and copies what is on screen ($variant)",
	async ({ event, english, german, variant }) => {
		shownRuns();
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		try {
			mount([reportWith(event)], null, false, knowledge, undefined, undefined, true, variant);
			expect(screen.getByText(english)).toBeVisible();
			const catalog = await getLocaleMessages("de-DE");
			// The open conversation follows a language change.
			act(() => i18n.loadAndActivate(catalog));
			expect(screen.getByText(german)).toBeVisible();
			expect(screen.queryByText(english)).toBeNull();
			expect(screen.queryByText(STORED)).toBeNull();
			fireEvent.click(screen.getByRole("button", { name: "Kopieren" }));
			await waitFor(() => expect(writeText).toHaveBeenCalledWith(german));
		} finally {
			writeText.mockRestore();
		}
	},
);

const resumed = { version: 1, kind: "resume", company: "Halden", stopped: null };
it.each([
	["no event", undefined],
	["an empty event", null],
	["a newer version", { ...resumed, version: 2 }],
	["a kind this app doesn't know", { ...resumed, kind: "newer" }],
	["a missing value", { version: 1, kind: "resume" }],
	[
		"a failure code this app doesn't know",
		{ ...resumed, kind: "failed", failureCode: "newer", failureValues: null, kept: [] },
	],
	[
		"a failure without the values its sentence needs",
		{ ...resumed, kind: "failed", failureCode: "status", failureValues: null, kept: [] },
	],
	["a time that isn't one", { ...resumed, kind: "provider-limit", provider: null, until: "soon" }],
	["something else entirely", "You pressed Resume"],
])("shows a report's stored text, with its run, for %s", async (_name, event) => {
	shownRuns();
	i18n.loadAndActivate(await getLocaleMessages("de-DE"));
	mount([reportWith(event)]);
	expect(screen.getByText(STORED)).toBeVisible();
	expect(screen.queryByText(/Halden/)).toBeNull();
	expect(await screen.findByText("Company of run")).toBeVisible();
});

it("keeps one card under the latest report when this app can't read the events", async () => {
	shownRuns();
	const newer = { ...resumed, version: 2 };
	mount([reportWith(newer, "First stored text.", "first"), reportWith(newer, "Second stored text.", "second")]);
	expect(await cardMessages()).toEqual(["second"]);
	expect(screen.getByText("First stored text.")).toBeVisible();
});

it("keeps what a failed report said once the build was retried and finished", async () => {
	mocks.getRun.mockResolvedValue({
		id: "run",
		procedure: "resume-package",
		status: "completed",
		updatedAt: new Date(),
		display: { kept: [0, 1], stoppedAt: null, subject: { company: "Renamed", role: "Engineer" } },
		steps: [],
	});
	const [completed, failed] = eachReport;
	if (!completed || !failed) throw new Error("No reports");
	mount([reportWith(failed.event, STORED, "failed"), reportWith(completed.event, STORED, "completed")]);
	expect(await screen.findByText("Renamed")).toBeVisible();
	expect(screen.getByText(failed.english)).toBeVisible();
	expect(screen.getByText(completed.english)).toBeVisible();
});

it("shows a card for each of two runs, under each one's latest report", async () => {
	shownRuns();
	mount([reportOf("one", "one-a"), reportOf("two", "two-a"), reportOf("one", "one-b"), reportOf("two", "two-b")]);
	await waitFor(async () => expect(await cardMessages()).toEqual(["one-b", "two-b"]));
	expect(screen.getByText("Company of one")).toBeVisible();
	expect(screen.getByText("Company of two")).toBeVisible();
});

it("shows one card for each AI search in their shared conversation, and no Add to resume", async () => {
	shownRuns("role-search");
	mocks.documents = [{ id: "resume-1", type: "resume", name: "Main", isLocked: false, application: null }];
	mount([reportOf("monday", "failed"), reportOf("monday", "retried"), reportOf("tuesday", "found")], null);
	await waitFor(async () => expect(await cardMessages()).toEqual(["retried", "found"]));
	expect(screen.getByText("Text of failed")).toBeVisible();
	expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(3);
	expect(screen.queryByRole("button", { name: "Add to resume" })).toBeNull();
});

it("moves the card to a report that arrives while the conversation is open", async () => {
	shownRuns();
	const first = reportOf("run", "first");
	mocks.thread.mockResolvedValueOnce(historyAt(100, [first]));
	const view = mount([first], "application", false, knowledge, 100, 100, false);
	expect(await cardMessages()).toEqual(["first"]);
	mocks.thread.mockResolvedValueOnce(historyAt(300, [first, reportOf("run", "late")]));
	view.reportArrived(300);
	expect(await screen.findByText("Text of late")).toBeVisible();
	await waitFor(async () => expect(await cardMessages()).toEqual(["late"]));
	expect(screen.getByText("Text of first")).toBeVisible();
});

it.each(["page", "sheet"] as const)("offers Copy but no Add to resume under a build report (%s)", async (variant) => {
	shownRuns();
	mocks.documents = [{ id: "resume-1", type: "resume", name: "Main", isLocked: false, application: null }];
	const messages = [reportOf("run", "first"), reportOf("run", "second"), textMessage("An ordinary answer.", "answer")];
	mount(messages, null, false, knowledge, undefined, undefined, true, variant);
	const add = await screen.findAllByRole("button", { name: "Add to resume" });
	expect(add.map((button) => button.closest("[data-message-id]")?.getAttribute("data-message-id"))).toEqual(["answer"]);
	expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(3);
});

it.each([
	{ separate: true, later: true },
	{ separate: true, later: false },
	{ separate: false, later: true },
	{ separate: false, later: false },
])("merges a pause and resume once, separate=$separate, later turn=$later", async ({ separate, later }) => {
	const response = resumeAnswer();
	const previous = runReport("build:run:1:resume", "An earlier resume");
	const pause = runReport("build:run:2:paused", "Waiting for the posting");
	const report = runReport(resumeEvent, reportText);
	const followup = later ? [userMessage("Anything else?"), textMessage("All done.", "later")] : [];
	const earlier = [response, previous, pause];
	const initial = separate ? earlier : [response];
	mocks.thread.mockResolvedValueOnce(historyAt(200, [...initial, ...followup]));
	mocks.thread.mockResolvedValue(historyAt(300, [...earlier, report, ...followup]));
	const reads: string[] = [];
	mocks.read.mockImplementation(async ({ readMessageId }) => {
		const rendered = [response, previous, pause, report, ...followup].find((message) => message.id === readMessageId);
		const firstText = rendered?.parts.find((part) => part.type === "text");
		reads.push(firstText && screen.queryByText(firstText.text) ? readMessageId : "not displayed");
		return {};
	});
	const view = mount([response, ...followup], "job", false, knowledge, 100, 100, false);
	const composer = screen.getByRole("textbox", { name: `Message ${ASSISTANT_NAME}` });
	fireEvent.change(composer, { target: { value: "Unsent draft" } });
	if (separate) {
		expect(await screen.findByText("Waiting for the posting")).toBeVisible();
		expect(screen.queryByText(reportText)).toBeNull();
	}
	expect(await screen.findByText(reportText, {}, { timeout: 4000 })).toBeVisible();
	expect(view.container.textContent).toMatch(
		/Continuing from the paused step.*An earlier resume.*Waiting for the posting.*You sent the posting/s,
	);
	if (later) expect(view.container.textContent).toMatch(/You sent the posting.*Anything else.*All done/s);
	for (const text of ["Continuing from the paused step.", "An earlier resume", "Waiting for the posting", reportText])
		expect(screen.getAllByText(text)).toHaveLength(1);
	expect(composer).toHaveValue("Unsent draft");
	const expected = later ? ["later"] : [separate ? pause.id : response.id, report.id];
	await waitFor(() => expect(reads).toEqual(expected));
});

it("keeps refreshing past another run and never acknowledges a newer reply missing from the view", async () => {
	const response = resumeAnswer();
	const other = textMessage("An unrelated report", "another");
	other.parts.push({ type: "data-run", data: { runId: "different" } });
	const report = runReport(resumeEvent, reportText);
	const unseen = textMessage("Newer reply in another window", "remote");
	mocks.thread.mockResolvedValueOnce(historyAt(200, [response, other, unseen]));
	mocks.thread.mockResolvedValue(historyAt(300, [response, other, report, unseen]));
	mount([response], "job", false, knowledge, 100, 100, false);
	expect(await screen.findByText("An unrelated report")).toBeVisible();
	expect(await screen.findByText(reportText, {}, { timeout: 4000 })).toBeVisible();
	expect(screen.queryByText("Newer reply in another window")).toBeNull();
	expect(mocks.read).not.toHaveBeenCalled();
});

it.each([true, false])("stops refreshing when the resume report is present or unavailable: %s", async (present) => {
	vi.useFakeTimers();
	try {
		const messages = [resumeAnswer(), ...(present ? [runReport(resumeEvent, reportText)] : [])];
		mocks.thread.mockResolvedValue(historyAt(100, messages));
		mount(messages, "job");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(35000);
		});
		const calls = mocks.thread.mock.calls.length;
		if (present) expect(calls).toBe(1);
		else expect(calls).toBeGreaterThan(1);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10000);
		});
		expect(mocks.thread).toHaveBeenCalledTimes(calls);
	} finally {
		cleanup();
		vi.useRealTimers();
	}
});

it.each([
	{ variant: "page", applicationId: null },
	{ variant: "page", applicationId: "job-1" },
	{ variant: "sheet", applicationId: null },
	{ variant: "sheet", applicationId: "job-1" },
] as const)("takes its look from $variant, not from the application ($applicationId)", async (shown) => {
	mocks.documents = [{ id: "resume-1", type: "resume", name: "Main", isLocked: false, application: null }];
	const answer = {
		id: "a-9",
		role: "assistant",
		parts: [
			{ type: "text", text: "Two roles are open.", state: "done" },
			{
				type: "tool-list_opportunities",
				toolCallId: "list",
				state: "output-available",
				input: {},
				output: [{ id: "job-2", company: "Harbor Labs", role: "Engineer" }],
			},
		],
	} as unknown as UIMessage;
	const asked = {
		...userMessage("What is open?", "u-9"),
		metadata: { context: { facts: ["fact-1"], stories: [], preferences: false, offers: [] } },
	} as UIMessage;
	mount([asked, answer], shown.applicationId, false, knowledge, undefined, undefined, true, shown.variant);

	const compact = shown.variant === "sheet";
	expect(screen.getByRole("button", { name: "Copy" }).textContent).toBe(compact ? "" : "Copy");
	const add = await screen.findByRole("button", { name: "Add to resume" });
	expect(add.textContent).toBe(compact ? "" : "Add to resume");
	expect(screen.queryByText("Sent") !== null).toBe(compact);
	expect(screen.queryByText("Sent with your message") !== null).toBe(!compact);
	// What a chat lists as used follows the application, in either look.
	expect(screen.queryByRole("button", { name: "1 application" }) !== null).toBe(shown.applicationId === null);
});
