// @vitest-environment happy-dom
import type { AssistantDocument } from "./document";
import type { Proposal } from "@reactive-resume/resume/proposals";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { applyProposals, getStateIn } from "@reactive-resume/resume/proposals";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

type Row = {
	id: string;
	title: string;
	scope: "career" | "application" | "document";
	applicationId: string | null;
	workingResumeId: string | null;
	sourceResumeId: string | null;
	coverLetterId: string | null;
	review?: boolean;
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
	threads: [] as Row[],
	realChat: false,
	selected: "application-2" as string | undefined,
	stream: vi.fn(),
	files: new Map<string, { id: string; filename: string; mediaType: string; messageId: string | null }[]>(),
	listOffline: false,
	detailOffline: false,
	onList: vi.fn(),
	onDetail: vi.fn(),
	afterDetail: vi.fn(),
	switchProvider: vi.fn(),
	remote: false,
	/** Messages each conversation holds on the server. */
	messages: new Map<string, unknown[]>(),
	/** What the chat sent, per conversation. */
	sent: [] as { threadId: string; text: string }[],
	starts: vi.fn(),
	attach: vi.fn(),
	remove: vi.fn(),
	navigate: vi.fn(),
	usable: true,
	/** The chat's status: "streaming" while a reply is still coming. */
	status: "ready" as "ready" | "streaming",
	/** Resolves `threads.start`; null answers at once. */
	hold: null as Promise<void> | null,
}));

vi.mock("@/libs/orpc/client", () => {
	const list = {
		key: () => ["threads", "list"],
		queryKey: () => ["threads", "list", ""],
		queryOptions: (options?: { input?: { query?: string } }) => ({
			queryKey: ["threads", "list", options?.input?.query ?? ""],
			queryFn: async () => {
				await api.onList();
				if (api.listOffline) throw new Error("offline");
				return api.threads.map((row) => ({ ...row }));
			},
		}),
	};
	const detail = (id: string) => {
		const thread = api.threads.find((row) => row.id === id);
		if (!thread) throw new ORPCError("NOT_FOUND");
		return {
			thread,
			messages: api.messages.get(id) ?? [],
			attachments: api.files.get(id) ?? [],
			document: thread?.workingResumeId
				? { kind: "resume", id: thread.workingResumeId, name: "Resume", locked: false }
				: null,
			interrupted: [],
			isReadOnly: !thread?.aiProviderId,
		};
	};
	return {
		streamClient: { agent: { messages: { send: api.stream } } },
		orpc: {
			webAccess: { status: { key: () => ["web-access"] } },
			agent: {
				threads: {
					attention: {
						queryOptions: () => ({ queryKey: ["attention"], queryFn: async () => ({ unread: 0, runs: [] }) }),
					},
					key: () => ["threads"],
					list,
					get: {
						queryOptions: ({ input }: { input: { id: string } }) => ({
							queryKey: ["thread", input.id],
							queryFn: async ({ signal }: { signal: AbortSignal }) => {
								await api.onDetail(input.id);
								signal.throwIfAborted();
								if (api.detailOffline) throw new Error("offline");
								const value = detail(input.id);
								const snapshot = { ...value, thread: { ...value.thread } };
								await api.afterDetail();
								return snapshot;
							},
						}),
					},
				},
			},
			career: {
				facts: { key: () => ["facts"], queryOptions: () => ({ queryKey: ["facts"], queryFn: async () => [] }) },
			},
			resume: { getById: { queryOptions: () => ({ queryKey: ["resume"], queryFn: async () => ({ name: "Base" }) }) } },
		},
		client: {
			agent: {
				threads: {
					// The server's find-or-create: a resume has one live conversation.
					start: async (input: { resumeId?: string; coverLetterId?: string }) => {
						api.starts(input);
						if (api.hold) await api.hold;
						const live = api.threads.find(
							(row) =>
								row.scope === "document" &&
								!row.archivedAt &&
								!row.review &&
								(input.coverLetterId
									? row.coverLetterId === input.coverLetterId
									: row.workingResumeId === input.resumeId && !row.coverLetterId),
						);
						if (live) return { ...live };
						const row: Row = {
							id: `conversation-${api.threads.length + 1}`,
							title: "",
							scope: "document",
							applicationId: null,
							workingResumeId: input.resumeId ?? null,
							sourceResumeId: input.resumeId ?? null,
							coverLetterId: input.coverLetterId ?? null,
							messageCount: 0,
							editsProposed: 0,
							editsAccepted: 0,
							aiProviderId: "provider-1",
							providerLabel: "Local",
							lastMessageAt: new Date(),
							createdAt: new Date(),
							archivedAt: null,
						};
						api.threads.push(row);
						return { ...row };
					},
					update: async ({ id, archived, aiProviderId }: { id: string; archived?: boolean; aiProviderId?: string }) => {
						if (aiProviderId) await api.switchProvider();

						const row = api.threads.find((item) => item.id === id);
						if (row && aiProviderId) row.aiProviderId = aiProviderId;
						if (row && archived !== undefined) row.archivedAt = archived ? new Date() : null;
						return row;
					},
				},
				attachments: { create: api.attach, delete: api.remove },
			},
		},
	};
});
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => api.navigate,
	useSearch: () => ({ applicationId: api.selected }),
	useRouteContext: () => ({ session: { user: { id: "account-1", timezone: "America/Los_Angeles" } } }),
	useParams: () => ({}),
	Link: ({ children }: { children?: ReactNode }) => <a href="#link">{children}</a>,
}));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({
		providers: [
			{ id: "provider-1", label: "Local", enabled: true, testStatus: "success" },
			...(api.remote ? [{ id: "provider-2", label: "Remote", enabled: true, testStatus: "success" }] : []),
		],
		usableProviders: [
			{ id: "provider-1", label: "Local", enabled: true, testStatus: "success" },
			...(api.remote ? [{ id: "provider-2", label: "Remote", enabled: true, testStatus: "success" }] : []),
		],
		hasUsableProvider: api.usable,
		isLoading: false,
		isUnavailable: false,
		error: null,
		retry: () => {},
	}),
}));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryKey: () => ["applications"],
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [] }),
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("./use-assistant-chat", async (original) => {
	const real = await original<typeof import("./use-assistant-chat")>();
	return {
		// The chat is tested on its own: here each conversation shows what the server holds, and Send records the message.
		useAssistantChat: (input: Parameters<typeof real.useAssistantChat>[0]) => {
			if (api.realChat) return real.useAssistantChat(input);
			const { threadId, initialMessages } = input;
			return {
				messages: api.messages.get(threadId) ?? initialMessages,
				setMessages: vi.fn(),
				sendMessage: (message: { text: string }) => {
					api.sent.push({ threadId, text: message.text });
					const row = api.threads.find((item) => item.id === threadId);
					if (row) row.messageCount += 1;
				},
				status: api.status,
				clearError: () => {},
				regenerate: () => {},
				stop: () => {},
				resuming: false,
				addToolOutput: () => {},
				addToolApprovalResponse: () => {},
			};
		},
	};
});
vi.mock("./chat", async (importOriginal) => ({
	...(await importOriginal<typeof import("./chat")>()),
	fileToBase64: async () => "Zm9v",
}));
// Conversations' chats are Dorel's page's, tested there: here only which one opens.
vi.mock("@/features/dorel/dorel-conversation", () => ({
	DorelConversation: ({ threadId, headStart }: { threadId: string | null; headStart?: ReactNode }) => (
		<div data-testid="chat" data-thread={threadId ?? "new"}>
			{headStart}
		</div>
	),
}));
vi.mock("@/features/resume/editor/proposals/page-fit", () => ({ ProposalPageFit: () => null }));

const { useWindowStatus } = await import("@/features/dorel/window-state");
const { leaveRequest } = await import("@/features/dorel/window-requests");
const { EditorFrame } = await import("@/features/resume/editor/chrome/shell");
const { Tabs } = await import("@reactive-resume/ui/components/tabs");
const { openAssistantFrom, closeAssistant, toggleAssistant } = await import("./open");
const postingActions = await import("./save-posting");
const copyActions = await import("./accept-on-copy");
const { AssistantPanel } = await import("./assistant-panel");
const { useEditorStore } = await import("@/features/resume/editor/store");
const { useDorelPanel } = await import("@/features/dorel/store");

const document: AssistantDocument = {
	kind: "resume",
	id: "resume-1",
	name: "Resume",
	locked: false,
	jobCopy: true,
	madeFor: null,
	posting: null,
	stateOf: () => "pending",
	accept: () => ({ applied: [], stale: [] }),
	locationOf: () => undefined,
};

const row = (id: string, extra: Partial<Row> = {}): Row => ({
	id,
	title: `Conversation ${id}`,
	scope: "document",
	applicationId: null,
	workingResumeId: "resume-1",
	sourceResumeId: "resume-1",
	coverLetterId: null,
	messageCount: 2,
	editsProposed: 0,
	editsAccepted: 0,
	aiProviderId: "provider-1",
	providerLabel: "Local",
	lastMessageAt: new Date("2026-12-17T18:00:00Z"),
	createdAt: new Date("2026-12-17T18:00:00Z"),
	archivedAt: null,
	...extra,
});

let client: QueryClient;
const view = (doc: AssistantDocument = document, onClose = () => {}) => (
	<I18nProvider i18n={i18n}>
		<QueryClientProvider client={client}>
			<AssistantPanel document={doc} onClose={onClose} />
		</QueryClientProvider>
	</I18nProvider>
);
/** The resume's conversations on the server. */
const conversationsOf = (resumeId: string) =>
	api.threads.filter((item) => item.scope === "document" && item.workingResumeId === resumeId);
const tab = (name: string) => screen.getByRole("tab", { name });
const replyBox = () => screen.getByRole("textbox", { name: "Message Dorel" });
const send = (text: string) => {
	fireEvent.change(replyBox(), { target: { value: text } });
	fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	setAccountScope("account-1");
	api.threads = [];
	api.realChat = false;
	api.selected = "application-2";
	api.files.clear();
	api.stream.mockReset();
	api.listOffline = false;
	api.detailOffline = false;
	api.onList.mockReset();
	api.onDetail.mockReset();
	api.afterDetail.mockReset();
	api.switchProvider.mockReset();
	api.remote = false;
	api.messages = new Map();
	api.sent = [];
	api.usable = true;
	api.status = "ready";
	api.hold = null;
	api.starts.mockClear();
	api.navigate.mockClear();
	api.remove.mockReset().mockImplementation(async () => {
		api.files.clear();
	});
	api.attach.mockReset();
	api.attach.mockImplementation(async ({ threadId }: { threadId: string }) => {
		const file = { id: "file-1", filename: "posting.txt", mediaType: "text/plain", messageId: null };
		api.files.set(threadId, [...(api.files.get(threadId) ?? []), file]);
		return file;
	});
	localStorage.clear();
	sessionStorage.clear();
	useEditorStore.getState().reset();
	useEditorStore.getState().setAssistantOpen(true);
	useDorelPanel.setState({ open: false, tab: "conversations", conversation: null, selected: null, focus: false });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	client.clear();
	invalidateAccountScope();
});

const proposalReply = (tailoredFor: string | null) => [
	{
		id: "reply",
		role: "assistant",
		parts: [
			{
				type: "tool-propose_edits",
				toolCallId: "call",
				state: "output-available",
				output: {
					title: "Summary",
					skipped: [],
					tailoredFor,
					edits: [
						{
							id: "edit-1",
							target: { sectionId: "summary", field: "content" },
							location: "Summary",
							before: "<p>Old</p>",
							after: "<p>Platform engineer who moved a 340-robot fleet.</p>",
							why: "Specific",
							status: "pending",
						},
					],
				},
			},
		],
	},
];

describe("This resume", () => {
	it("opens on a resume twice, with a message in between, and finds one conversation for it", async () => {
		const first = render(view());
		expect(tab("This resume")).toHaveAttribute("aria-selected", "true");
		expect(tab("Conversations")).toBeDefined();
		await screen.findByRole("button", { name: /Find weak bullets/ });
		send("Make the summary more specific");
		await waitFor(() =>
			expect(api.sent).toEqual([{ threadId: "conversation-1", text: "Make the summary more specific" }]),
		);
		first.unmount();
		openAssistantFrom({ draft: "Next editor" });

		// Opened again: the same conversation, from the list, and the next message goes to it.
		render(view());
		await waitFor(() => expect(screen.queryByRole("button", { name: /Find weak bullets/ })).toBeNull());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Now tighten it");
		expect(api.sent.at(-1)).toEqual({ threadId: "conversation-1", text: "Now tighten it" });
		expect(conversationsOf("resume-1")).toHaveLength(1);
		expect(api.starts).toHaveBeenCalledTimes(1);
	});

	it.each([
		["application-2", "application-2", undefined],
		["another-job", undefined, "copy-own"],
		[null, undefined, undefined],
	] as const)("opens the right conversation and carries only a matching job for %s", async (postingId, origin, own) => {
		api.threads = [row("live")];
		api.messages.set("live", proposalReply(null));
		const posting = postingId ? { id: postingId, company: "Fieldnote", role: "Engineer" } : null;
		const accept = vi.spyOn(copyActions, "acceptOnCopy").mockImplementation(async ({ open }) => {
			await open("copy-1", own);
		});
		render(view({ ...document, posting }));
		fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
		expect(accept).toHaveBeenCalledWith(
			expect.objectContaining({
				threadId: "live",
				resumeId: document.id,
				posting,
				explicitApplicationId: "application-2",
			}),
		);
		expect(api.navigate).toHaveBeenCalledWith({
			to: "/builder/$resumeId",
			params: { resumeId: "copy-1" },
			search: { assistant: own ?? "live", applicationId: origin },
		});
	});

	it("does not bind a conversation moved after listing to the old resume", async () => {
		api.threads = [row("live", { workingResumeId: "copy-1" })];
		api.messages.set("live", proposalReply(null));
		client.setQueryData(["threads", "list", ""], [row("live")]);
		client.setDefaultOptions({ queries: { staleTime: Infinity } });
		render(view());
		await screen.findByRole("button", { name: /Draft a summary/ });
		expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
	});

	it("accepts a proposed edit in the panel, which changes the resume as it does today", async () => {
		let summary = "<p>Old</p>";
		const applications: Record<string, boolean> = {};
		const copy: AssistantDocument = {
			...document,
			madeFor: "application-2",
			posting: { id: "application-2", company: "Halden Robotics", role: "Engineer" },
			stateOf: (edit) => getStateIn(summary, edit, applications),
			accept: (chosen: readonly Proposal[]) => {
				const result = applyProposals(
					chosen,
					() => summary,
					(_, value) => {
						summary = value;
					},
				);
				for (const edit of result.applied) applications[edit.id] = true;
				return result;
			},
		};
		api.threads = [row("live", { workingResumeId: "resume-1", sourceResumeId: "base" })];
		api.messages.set("live", proposalReply("application-2"));
		render(view(copy));
		fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
		expect(summary).toBe("<p>Platform engineer who moved a 340-robot fleet.</p>");
		expect(api.starts).not.toHaveBeenCalled();
	});

	it("starts one conversation when a second message goes before the first one's reply", async () => {
		let release = () => {};
		api.hold = new Promise((resolve) => {
			release = resolve;
		});
		render(view());
		await screen.findByRole("button", { name: /Find weak bullets/ });
		send("First");
		// Still on its way: Enter again, and a starter, go nowhere new.
		fireEvent.keyDown(replyBox(), { key: "Enter" });
		fireEvent.click(screen.getByRole("button", { name: /Draft a summary/ }));
		await act(async () => {
			release();
			await api.hold;
		});
		await waitFor(() => expect(api.sent).toEqual([{ threadId: "conversation-1", text: "First" }]));
		expect(api.starts).toHaveBeenCalledTimes(1);
		expect(conversationsOf("resume-1")).toHaveLength(1);
		// The reply box is the conversation's own now: the next message goes to the same one.
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Second");
		expect(api.sent.at(-1)).toEqual({ threadId: "conversation-1", text: "Second" });
		expect(conversationsOf("resume-1")).toHaveLength(1);
	});

	it("does not send the first resume's delayed message to the next editor", async () => {
		let release = () => {};
		api.hold = new Promise((resolve) => {
			release = resolve;
		});
		const first = render(view());
		await screen.findByRole("button", { name: /Find weak bullets/ });
		send("First resume only");
		expect(api.starts).toHaveBeenCalledOnce();
		first.unmount();
		openAssistantFrom({ draft: "Next editor" });
		api.threads.push(row("second", { workingResumeId: "resume-2", sourceResumeId: "resume-2" }));
		render(view({ ...document, id: "resume-2" }));
		await act(async () => {
			release();
			await api.hold;
		});
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(useEditorStore.getState().assistantPrompt).toBeNull();
		await waitFor(() => expect(replyBox()).toHaveValue("Next editor"));
		expect(api.sent).toEqual([]);
	});

	it("shows only the resume's live conversation: never an archived one, a review or another document's", async () => {
		api.threads = [
			row("archived", { archivedAt: new Date("2026-12-16T18:00:00Z") }),
			row("review", { review: true }),
			row("other", { workingResumeId: "resume-2", sourceResumeId: "resume-2" }),
			row("letter", { workingResumeId: "resume-1", coverLetterId: "letter-1" }),
			row("chat", { scope: "career", workingResumeId: null, sourceResumeId: null }),
		];
		render(view());
		// Nothing of its own yet: what Dorel can do here, and a new conversation starts with the first message.
		expect(await screen.findByRole("button", { name: /Find weak bullets/ })).toBeDefined();
		send("Hello");
		await waitFor(() => expect(api.sent).toEqual([{ threadId: "conversation-6", text: "Hello" }]));
	});

	it("states what an accepted edit changes before sending, and offers translation", async () => {
		render(view());
		expect(await screen.findByText(/Edits go to a copy, never to this resume/)).toBeDefined();
		expect(await screen.findByRole("button", { name: "Translate into another language…" })).toBeDefined();
		expect(api.starts).not.toHaveBeenCalled();
	});

	it("has the chips This resume, Posting and Knowledge, and the reply box asks for a change", async () => {
		render(view({ ...document, posting: { id: "application-2", company: "Halden Robotics", role: "Engineer" } }));
		await screen.findByRole("button", { name: /Find weak bullets/ });
		expect(screen.getByRole("button", { name: "Don't send This resume" })).toBeDefined();
		expect(screen.getByRole("button", { name: "Don't send Posting" })).toBeDefined();
		expect(screen.getByRole("button", { name: "Knowledge" })).toHaveAttribute("aria-pressed", "false");
		expect(replyBox()).toHaveAttribute("placeholder", "Ask, or describe a change…");
	});

	it("names the tab This letter in the letter editor", async () => {
		render(view({ ...document, kind: "letter", id: "letter-1" }));
		expect(tab("This letter")).toHaveAttribute("aria-selected", "true");
		expect(screen.queryByRole("tab", { name: "This resume" })).toBeNull();
		expect(await screen.findByText(/Accepted edits change this letter/)).toBeDefined();
	});

	it("hands Edit a section to Write on this resume, closing the panel without starting a conversation", async () => {
		api.usable = false;
		const onClose = vi.fn();
		render(view(document, onClose));
		fireEvent.click(await screen.findByRole("button", { name: /Edit a section/ }));
		expect(onClose).toHaveBeenCalledOnce();
		expect(useEditorStore.getState().mobileView).toBe("write");
		expect(api.navigate).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ to: "/builder/$resumeId", params: { resumeId: "resume-1" } }),
		);
		const [navigation] = api.navigate.mock.calls[0] as [{ search: (previous: object) => object }];
		expect(navigation.search({ applicationId: "application-2", mode: "check", assistant: "new" })).toEqual({
			applicationId: "application-2",
			mode: undefined,
			assistant: undefined,
		});
		expect(api.starts).not.toHaveBeenCalled();
	});

	it("keeps first-message text and attachments when the conversation appears in a background list refetch", async () => {
		const { container } = render(view());
		await screen.findByRole("button", { name: /Find weak bullets/ });
		fireEvent.change(replyBox(), { target: { value: "Keep my first message" } });
		const input = container.querySelector('input[type="file"]');
		if (!input) throw new Error("First-message attachment picker missing");
		fireEvent.change(input, { target: { files: [new File(["foo"], "posting.txt", { type: "text/plain" })] } });
		await waitFor(() => expect(screen.getByText("posting.txt")).toBeDefined());
		await act(async () => {
			await client.invalidateQueries({ queryKey: ["threads"] });
		});
		expect(conversationsOf("resume-1")).toHaveLength(1);
		expect(replyBox()).toHaveValue("Keep my first message");
		expect(screen.getByText("posting.txt")).toBeDefined();
	});

	it("keeps a stranded conversation readable with one notice and a disabled reply box", async () => {
		api.threads = [row("old", { aiProviderId: null, providerLabel: "Home Ollama" })];
		render(view());
		expect(await screen.findByRole("button", { name: "Connection: Choose a connection" })).toBeDefined();
		await waitFor(() => expect(screen.getAllByRole("status")).toHaveLength(1));
		expect(screen.getByRole("status").textContent).toContain("Home Ollama is off or was removed");
		expect(replyBox()).toBeDisabled();
		expect(api.starts).not.toHaveBeenCalled();
	});

	it("keeps a handed-off request unsent without competing starter cards", async () => {
		openAssistantFrom({ draft: "Translate this resume into German. Keep names, dates and figures." });
		render(view());
		await waitFor(() =>
			expect(replyBox()).toHaveValue("Translate this resume into German. Keep names, dates and figures."),
		);
		expect(screen.queryByRole("button", { name: /Find weak bullets/ })).toBeNull();
		expect(api.starts).not.toHaveBeenCalled();
		send("Translate this resume into German.");
		await waitFor(() =>
			expect(api.sent).toEqual([{ threadId: "conversation-1", text: "Translate this resume into German." }]),
		);
		expect(replyBox()).toHaveValue("");
		expect(useEditorStore.getState().assistantDraft).toBeNull();
	});

	it("puts a hand-off in the reply box of the resume's conversation when it has one, unsent", async () => {
		api.threads = [row("live")];
		openAssistantFrom({ draft: "Add the fleet migration to my summary." });
		render(view());
		await waitFor(() => expect(replyBox()).toHaveValue("Add the fleet migration to my summary."));
		expect(api.sent).toEqual([]);
		send("Add the fleet migration to my summary.");
		expect(api.sent).toEqual([{ threadId: "live", text: "Add the fleet migration to my summary." }]);
		expect(useEditorStore.getState().assistantDraft).toBeNull();
	});

	it("sends Job match's question into the resume's conversation, and a second one after it", async () => {
		api.threads = [row("live")];
		useEditorStore.setState({ assistantPrompt: "Work in Kubernetes" });
		render(view());
		await waitFor(() => expect(api.sent).toEqual([{ threadId: "live", text: "Work in Kubernetes" }]));
		act(() => useEditorStore.setState({ assistantPrompt: "Work in Terraform" }));
		await waitFor(() => expect(api.sent.at(-1)).toEqual({ threadId: "live", text: "Work in Terraform" }));
		expect(api.starts).not.toHaveBeenCalled();
	});

	it("holds Job match's question while a reply is still coming, then sends it", async () => {
		api.threads = [row("live")];
		api.status = "streaming";
		useEditorStore.setState({ assistantPrompt: "Work in Terraform" });
		const { rerender } = render(view());
		await screen.findByRole("textbox", { name: "Message Dorel" });
		expect(api.sent).toEqual([]);
		expect(useEditorStore.getState().assistantPrompt).toBeNull();
		api.status = "ready";
		rerender(view());
		await waitFor(() => expect(api.sent).toEqual([{ threadId: "live", text: "Work in Terraform" }]));
	});

	it("keeps the files in the reply box when a draft arrives, replacing only its text", async () => {
		api.threads = [row("live")];
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		fireEvent.change(replyBox(), { target: { value: "My own words" } });
		const input = container.querySelector('input[type="file"]');
		if (!input) throw new Error("No file picker");
		fireEvent.change(input, { target: { files: [new File(["foo"], "posting.txt", { type: "text/plain" })] } });
		await waitFor(() => expect(screen.getByText("posting.txt")).toBeDefined());
		act(() => {
			openAssistantFrom({ draft: "Add the fleet migration to my summary." });
		});
		expect(replyBox()).toHaveValue("Add the fleet migration to my summary.");
		expect(screen.getByText("posting.txt")).toBeDefined();
	});
});

describe("Conversations", () => {
	const open = () => userEvent.click(tab("Conversations"));
	// The tab opens on the conversation you were last in (a chat); these start from its list.
	beforeEach(() => useDorelPanel.setState({ conversation: "list" }));

	it("opens on the chat you were last in, as beside any other page", async () => {
		api.threads = [row("live"), row("chat", { scope: "career", workingResumeId: null, sourceResumeId: null })];
		useDorelPanel.setState({ conversation: null });
		render(view());
		await open();
		expect(await screen.findByTestId("chat")).toHaveAttribute("data-thread", "chat");
	});

	it("lists every conversation, with no New conversation button or Other documents group", async () => {
		api.threads = [row("live"), row("chat", { scope: "career", workingResumeId: null, sourceResumeId: null })];
		render(view());
		await open();
		const list = await screen.findByRole("navigation", { name: "Conversations" });
		expect(within(list).getByText("Conversation chat")).toBeDefined();
		expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();
		expect(screen.queryByText(/Other documents/)).toBeNull();
	});

	it("opens this resume's live conversation on This resume, and a chat in the panel", async () => {
		api.threads = [row("live"), row("chat", { scope: "career", workingResumeId: null, sourceResumeId: null })];
		render(view());
		await open();
		fireEvent.click(await screen.findByRole("button", { name: /^Conversation live/ }));
		expect(tab("This resume")).toHaveAttribute("aria-selected", "true");
		await open();
		fireEvent.click(await screen.findByRole("button", { name: /^Conversation chat/ }));
		expect(screen.getByTestId("chat")).toHaveAttribute("data-thread", "chat");
		expect(useDorelPanel.getState().conversation).toBe("chat");
		expect(api.navigate).not.toHaveBeenCalled();
	});

	it("sends another document's conversation to its own editor, never into This resume", async () => {
		api.threads = [row("other", { workingResumeId: "resume-2", sourceResumeId: "resume-2" })];
		render(view());
		await open();
		fireEvent.click(await screen.findByRole("button", { name: /^Conversation other/ }));
		expect(api.navigate).toHaveBeenCalledWith({ to: "/agent/$threadId", params: { threadId: "other" } });
		expect(tab("Conversations")).toHaveAttribute("aria-selected", "true");
	});

	it("restores only the selected Prepare reply, its sharing and unsent files after a stale list", async () => {
		api.threads = [row("review", { review: true }), row("other", { review: true })];
		api.files.set("review", [{ id: "file", filename: "review.txt", mediaType: "text/plain", messageId: null }]);
		const mount = (conversation: string) => {
			useEditorStore.setState({ assistantTab: "conversations" });
			useDorelPanel.setState({ conversation });
			return render(view({ ...document, posting: { id: "application-2", company: "Demo", role: "Engineer" } }));
		};
		const first = mount("review");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		fireEvent.change(replyBox(), { target: { value: "My unsent review" } });
		for (const name of ["Knowledge", "Don't send Posting", "Don't send This resume"])
			fireEvent.click(screen.getByRole("button", { name }));
		first.unmount();
		const other = mount("other");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("");
		expect(screen.queryByText("review.txt")).toBeNull();
		other.unmount();
		client.setQueryDefaults(["threads"], { staleTime: Infinity });
		client.setQueryData(["threads", "list", ""], []);
		const restored = mount("review");
		await waitFor(() => expect(replyBox()).toHaveValue("My unsent review"));
		expect(screen.getByRole("button", { name: "Knowledge" })).toHaveAttribute("aria-pressed", "true");
		for (const name of ["Send Posting again", "Send This resume again", "Remove review.txt"])
			expect(screen.getByRole("button", { name })).toBeVisible();
		expect(api.sent).toEqual([]);
		restored.unmount();
		api.remote = true;
		api.threads = [row("review", { review: true, aiProviderId: "provider-2" })];
		client.clear();
		const switched = mount("review");
		await waitFor(() => expect(replyBox()).toBeDisabled());
		fireEvent.click(await screen.findByRole("button", { name: "Keep draft here" }));
		fireEvent.click(screen.getByRole("button", { name: "Send" }));
		switched.unmount();
		api.files.clear();
		mount("review");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("");
		expect(api.sent).toEqual([{ threadId: "review", text: "My unsent review" }]);
	});

	it("opens an archived conversation of this resume here, read-only, and back on This resume once unarchived", async () => {
		api.threads = [row("earlier", { archivedAt: new Date("2026-12-16T18:00:00Z") })];
		api.messages.set("earlier", proposalReply(null));
		useDorelPanel.setState({ conversation: "earlier" });
		useEditorStore.setState({ assistantTab: "conversations" });
		render(view());
		expect(await screen.findByText("Archived. Unarchive it to continue.")).toBeDefined();
		await waitFor(() => expect(replyBox()).toBeDisabled());
		expect(screen.queryByRole("button", { name: "Accept" })?.matches(":enabled")).toBeFalsy();
		fireEvent.click(screen.getByRole("button", { name: "Unarchive" }));
		await waitFor(() => expect(tab("This resume")).toHaveAttribute("aria-selected", "true"));
	});

	it("never shows another document's conversation kept from elsewhere: the list shows instead", async () => {
		api.threads = [row("other", { workingResumeId: "resume-2", sourceResumeId: "resume-2" })];
		useDorelPanel.setState({ conversation: "other" });
		useEditorStore.setState({ assistantTab: "conversations" });
		render(view());
		expect(await screen.findByRole("navigation", { name: "Conversations" })).toBeDefined();
		expect(screen.queryByRole("textbox", { name: "Message Dorel" })).toBeNull();
	});
});

describe("the panel", () => {
	it("moves focus in when opened from the button, and Esc inside closes it", async () => {
		useEditorStore.setState({ assistantFocus: true });
		const onClose = vi.fn();
		render(view(document, onClose));
		const region = screen.getByRole("region", { name: "Dorel" });
		expect(region).toHaveFocus();
		expect(useEditorStore.getState().assistantFocus).toBe(false);
		fireEvent.keyDown(region, { key: "Escape" });
		expect(onClose).toHaveBeenCalledOnce();
		expect(screen.getByRole("button", { name: "Close" })).toBeDefined();
	});
});

it("refreshes a cached live selection contradicted by archived detail and opens the replacement", async () => {
	client.setDefaultOptions({ queries: { staleTime: 60_000 } });
	client.setQueryData(["threads", "list", ""], [row("old")]);
	api.threads = [row("old", { archivedAt: new Date() }), row("replacement")];
	api.messages.set("old", [{ id: "old", role: "assistant", parts: [{ type: "text", text: "Archived words" }] }]);
	api.messages.set("replacement", [{ id: "new", role: "assistant", parts: [{ type: "text", text: "Latest words" }] }]);
	render(view());
	await screen.findByText("Latest words");
	expect(screen.queryByText("Archived words")).toBeNull();
	expect(replyBox()).toBeEnabled();
});

it.each([false, true])("keeps an edited handoff and attachment across tab changes (existing %s)", async (existing) => {
	if (existing) api.threads = [row("live")];
	openAssistantFrom({ draft: "Original words" });
	const { container } = render(view());
	await screen.findByDisplayValue("Original words");
	fireEvent.change(replyBox(), { target: { value: "Revised words" } });
	const picker = container.querySelector("input[type=file]");
	if (!picker) throw new Error("Missing picker");
	fireEvent.change(picker, { target: { files: [new File(["foo"], "posting.txt", { type: "text/plain" })] } });
	await screen.findByText("posting.txt");
	await userEvent.click(tab("Conversations"));
	await userEvent.click(tab("This resume"));
	await waitFor(() => expect(replyBox()).toHaveValue("Revised words"));
	expect(screen.getByText("posting.txt")).toBeVisible();
	expect(api.sent).toEqual([]);
});

it("delivers a delayed first send once even when the user switches tabs during start", async () => {
	let release = () => {};
	api.hold = new Promise((resolve) => {
		release = resolve;
	});
	render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	send("Keep this");
	await userEvent.click(tab("Conversations"));
	await act(async () => {
		release();
		await api.hold;
	});
	await userEvent.click(tab("This resume"));
	await waitFor(() => expect(api.sent).toEqual([{ threadId: "conversation-1", text: "Keep this" }]));
	expect(api.starts).toHaveBeenCalledOnce();
});

it("does not redirect a delayed send to a replacement conversation", async () => {
	let release = () => {};
	api.hold = new Promise((resolve) => {
		release = resolve;
	});
	render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	send("For first only");
	await act(async () => {
		release();
		await api.hold;
		await Promise.resolve();
		const first = api.threads[0];
		if (!first) throw new Error("First conversation missing");
		first.archivedAt = new Date();
		api.threads.push(row("replacement"));
	});
	await waitFor(() => expect(replyBox()).toBeEnabled());
	expect(api.sent).toEqual([]);
});

it("finds a conversation started elsewhere while the empty panel was closed", async () => {
	client.setDefaultOptions({ queries: { staleTime: 60_000 } });
	const panel = render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	panel.unmount();
	api.threads = [row("elsewhere")];
	api.messages.set("elsewhere", [
		{ id: "new", role: "assistant", parts: [{ type: "text", text: "Started in the other tab" }] },
	]);
	render(view());
	await screen.findByText("Started in the other tab");
	expect(api.starts).not.toHaveBeenCalled();
});

it("checks a cached empty list before sending a Job match question once", async () => {
	client.setDefaultOptions({ queries: { staleTime: 60_000 } });
	client.setQueryData(["threads", "list", ""], []);
	api.threads = [row("elsewhere")];
	useEditorStore.setState({ assistantPrompt: "What fits?" });
	render(view());
	await waitFor(() => expect(api.sent).toEqual([{ threadId: "elsewhere", text: "What fits?" }]));
	expect(api.starts).not.toHaveBeenCalled();
});

it.each(["archive", "move"])("finds a replacement after a %s while the document tab was hidden", async (action) => {
	client.setDefaultOptions({ queries: { staleTime: 60_000 } });
	api.threads = [row("first")];
	render(view());
	await waitFor(() => expect(replyBox()).toBeEnabled());
	await userEvent.click(tab("Conversations"));
	api.threads = [
		row("first", action === "move" ? { workingResumeId: "copy-1" } : { archivedAt: new Date() }),
		row("next"),
	];
	api.messages.set("next", [
		{ id: "next", role: "assistant", parts: [{ type: "text", text: "Replacement after switching" }] },
	]);
	await userEvent.click(tab("This resume"));
	await screen.findByText("Replacement after switching");
	expect(api.sent).toEqual([]);
});

it("keeps the edited draft if starting the first send fails", async () => {
	openAssistantFrom({ draft: "Draft" });
	render(view());
	await screen.findByDisplayValue("Draft");
	api.hold = Promise.reject(new Error("offline"));
	send("Edited before sending");
	await waitFor(() => expect(replyBox()).toHaveValue("Edited before sending"));
	expect(api.sent).toEqual([]);
});

it.each(["Edited handoff", ""])(
	"keeps the latest unsent text (%s) when another tab starts this conversation",
	async (text) => {
		client.setDefaultOptions({ queries: { staleTime: 60_000 } });
		openAssistantFrom({ draft: "Original handoff" });
		render(view());
		await screen.findByDisplayValue("Original handoff");
		fireEvent.change(replyBox(), { target: { value: text } });
		await userEvent.click(tab("Conversations"));
		api.threads = [row("other-tab")];
		api.messages.set("other-tab", [
			{ id: "new", role: "assistant", parts: [{ type: "text", text: "From another tab" }] },
		]);
		await userEvent.click(tab("This resume"));
		await screen.findByText("From another tab");
		expect(replyBox()).toHaveValue(text);
		expect(api.sent).toEqual([]);
	},
);

it("uses the started conversation's fresh detail once when list refresh fails", async () => {
	render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	api.listOffline = true;
	send("Just once");
	await waitFor(() => expect(api.sent).toEqual([{ threadId: "conversation-1", text: "Just once" }]));
	api.listOffline = false;
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["threads", "list"] });
	});
	expect(api.sent).toHaveLength(1);
});

it.each([true, false])("retires a deleted start and permits a new send (listed %s)", async (listed) => {
	render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	api.listOffline = !listed;
	send("Old");
	await waitFor(() => expect(client.getQueryData(["thread", "conversation-1"])).toBeDefined());
	if (listed) await waitFor(() => expect(api.sent).toHaveLength(1));
	await userEvent.click(tab("Conversations"));
	api.threads = [row("unrelated", { workingResumeId: "another" })];
	api.listOffline = false;
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["threads", "list"] });
	});
	await userEvent.click(tab("This resume"));
	await screen.findByRole("button", { name: /Draft a summary/ });
	expect(replyBox()).toHaveValue("");
	send("New");
	await waitFor(() => expect(api.sent.at(-1)).toEqual({ threadId: "conversation-2", text: "New" }));
	expect(api.starts).toHaveBeenCalledTimes(2);
});

it("leaves the message visible for explicit retry when start finds a different connection", async () => {
	render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	api.threads = [row("existing", { aiProviderId: "another", providerLabel: "Another connection" })];
	api.listOffline = true;
	send("Keep here");
	await screen.findByText(/Another connection is off or was removed/);
	expect(replyBox()).toHaveValue("Keep here");
	api.listOffline = false;
	api.threads = [row("existing")];
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["threads", "list"] });
	});
	await waitFor(() => expect(replyBox()).toBeEnabled());
	expect(api.sent).toEqual([]);
	expect(replyBox()).toHaveValue("Keep here");
	fireEvent.click(screen.getByRole("button", { name: "Send" }));
	expect(api.sent).toEqual([{ threadId: "existing", text: "Keep here" }]);
});

it("drops a deleted attachment thread and its text before starting again", async () => {
	openAssistantFrom({ draft: "Original" });
	const { container } = render(view());
	await screen.findByDisplayValue("Original");
	fireEvent.change(replyBox(), { target: { value: "First only" } });
	const input = container.querySelector("input[type=file]");
	if (!input) throw new Error("No file picker");
	fireEvent.change(input, { target: { files: [new File(["sample"], "posting.txt", { type: "text/plain" })] } });
	await screen.findByText("posting.txt");
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["threads", "list"] });
	});
	await userEvent.click(tab("Conversations"));
	api.threads = [row("different", { workingResumeId: "another" })];
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["threads", "list"] });
	});
	await userEvent.click(tab("This resume"));
	await waitFor(() => expect(replyBox()).toHaveValue(""));
	expect(screen.queryByText("posting.txt")).toBeNull();
	send("Second only");
	await waitFor(() => expect(api.sent).toEqual([{ threadId: "conversation-2", text: "Second only" }]));
});

it("does not carry a typed draft across accounts", async () => {
	const panel = render(view());
	await screen.findByRole("button", { name: /Draft a summary/ });
	fireEvent.change(replyBox(), { target: { value: "Private text" } });
	setAccountScope("another");
	panel.rerender(view());
	expect(replyBox()).toHaveValue("");
	expect(api.sent).toEqual([]);
});

describe("returning to the browser tab within a minute", () => {
	beforeEach(() => client.setDefaultOptions({ queries: { staleTime: 60_000, retry: false } }));
	function visible() {
		fireEvent(globalThis.document, new Event("visibilitychange"));
	}
	it("finds a new conversation while the empty composer stays open", async () => {
		render(view());
		await screen.findByRole("button", { name: /Draft a summary/ });
		fireEvent.change(replyBox(), { target: { value: "Not sent" } });
		api.threads = [row("new")];
		api.messages.set("new", [{ id: "answer", role: "assistant", parts: [{ type: "text", text: "New answer" }] }]);
		visible();
		await screen.findByText("New answer");
		expect(replyBox()).toHaveValue("Not sent");
		expect(api.sent).toEqual([]);
	});
	it("does not send a Job match question waiting for a stream to a new conversation", async () => {
		api.threads = [row("old")];
		api.status = "streaming";
		useEditorStore.setState({ assistantPrompt: "For the original thread only" });
		render(view());
		await screen.findByRole("textbox", { name: "Message Dorel" });
		api.threads = [row("old", { workingResumeId: "copy" }), row("new")];
		api.messages.set("new", [{ id: "new", role: "assistant", parts: [{ type: "text", text: "Replacement" }] }]);
		api.status = "ready";
		visible();
		await screen.findByText("Replacement");
		expect(api.sent).toEqual([]);
		expect(useEditorStore.getState().assistantPrompt).toBeNull();
		expect(screen.getByText("For the original thread only")).toBeDefined();
	});
	it("keeps an ordinary background refresh from interrupting the composer", async () => {
		api.threads = [row("old")];
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		fireEvent.change(replyBox(), { target: { value: "Keep editing" } });
		let release = () => {};
		const check = new Promise<void>((resolve) => {
			release = resolve;
		});
		api.onList.mockReturnValueOnce(check);
		api.onDetail.mockReturnValueOnce(check);
		const refresh = client.invalidateQueries();
		await waitFor(() => expect(api.onDetail).toHaveBeenCalledTimes(2));
		expect(replyBox()).toBeEnabled();
		expect(replyBox()).toHaveValue("Keep editing");
		await act(async () => {
			release();
			await refresh;
		});
		expect(api.sent).toEqual([]);
	});
	it.each(["list", "detail", "both"])(
		"keeps the composer but blocks a stale send until the %s returns",
		async (slow) => {
			api.threads = [row("old")];
			const { container } = render(view());
			await waitFor(() => expect(replyBox()).toBeEnabled());
			fireEvent.change(replyBox(), { target: { value: "Old reply" } });
			const picker = container.querySelector("input[type=file]");
			if (!picker) throw new Error("No picker");
			fireEvent.change(picker, { target: { files: [new File(["resume"], "posting.txt", { type: "text/plain" })] } });
			await screen.findByText("posting.txt");
			let release = () => {};
			const check = new Promise<void>((resolve) => {
				release = resolve;
			});
			if (slow !== "detail") api.onList.mockReturnValueOnce(check);
			if (slow !== "list") api.onDetail.mockReturnValueOnce(check);
			visible();
			expect(replyBox()).toBeDisabled();
			fireEvent.keyDown(replyBox(), { key: "Enter" });
			fireEvent.click(screen.getByRole("button", { name: "Send" }));
			expect(api.sent).toEqual([]);
			await act(async () => release());
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue("Old reply");
			expect(screen.getByText("posting.txt")).toBeVisible();
			expect(api.sent).toEqual([]);
			expect(api.onList).toHaveBeenCalledTimes(2);
			expect(api.onDetail).toHaveBeenCalledTimes(2);
		},
	);
	it("does not transfer a reply or attachment to a moved conversation's replacement", async () => {
		api.threads = [row("old")];
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		fireEvent.change(replyBox(), { target: { value: "Old reply" } });
		const picker = container.querySelector("input[type=file]");
		if (!picker) throw new Error("No picker");
		fireEvent.change(picker, { target: { files: [new File(["resume"], "posting.txt", { type: "text/plain" })] } });
		await screen.findByText("posting.txt");
		api.threads = [row("old", { workingResumeId: "copy" }), row("new")];
		api.messages.set("new", [
			{ id: "answer", role: "assistant", parts: [{ type: "text", text: "Correct conversation" }] },
		]);
		visible();
		await screen.findByText("Correct conversation");
		expect(replyBox()).toHaveValue("");
		expect(screen.queryByText("posting.txt")).toBeNull();
		expect(screen.getByText("Old reply")).toBeDefined();
		expect(api.sent).toEqual([]);
		send("New reply");
		expect(api.sent).toEqual([{ threadId: "new", text: "New reply" }]);
	});
	it.each(["list", "detail", "both"])("keeps the reply through failure and retry (%s)", async (failed) => {
		api.threads = [row("old")];
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		fireEvent.change(replyBox(), { target: { value: "Retry this" } });
		api.listOffline = failed !== "detail";
		api.detailOffline = failed !== "list";
		visible();
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(replyBox()).toBeDisabled();
		expect(replyBox()).toHaveValue("Retry this");
		api.listOffline = false;
		api.detailOffline = false;
		fireEvent.click(retry);
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Retry this");
		expect(api.sent).toEqual([]);
	});
});

describe("returning with the SDK chat and a one-minute cache", () => {
	function deferred() {
		let resolve = () => {};
		const promise = new Promise<void>((release) => {
			resolve = release;
		});
		return { promise, resolve };
	}
	const file = { id: "file-1", filename: "posting.txt", mediaType: "text/plain", messageId: null };
	const answer = (text: string) => ({ id: text, role: "assistant", parts: [{ type: "text", text }] });
	const visible = () => fireEvent(globalThis.document, new Event("visibilitychange"));
	const type = (text: string) => fireEvent.change(replyBox(), { target: { value: text } });
	const attach = (container: HTMLElement) => {
		const input = container.querySelector("input[type=file]");
		if (!input) throw new Error("No file picker");
		fireEvent.change(input, { target: { files: [new File(["a"], file.filename, { type: file.mediaType })] } });
	};
	beforeEach(() => {
		api.realChat = true;
		client.setDefaultOptions({ queries: { retry: false, staleTime: 60_000 } });
		api.stream.mockImplementation(async function* () {
			yield 'data: {"type":"start","messageId":"reply"}\n\n';
			yield 'data: {"type":"finish","finishReason":"stop"}\n\n';
		});
	});
	it.each([true, false])("puts a fresh handoff on the confirmed replacement (mounted %s)", async (mounted) => {
		api.threads = [row("old")];
		client.setQueryData(["threads", "list", ""], api.threads);
		if (mounted) {
			render(view());
			await waitFor(() => expect(replyBox()).toBeEnabled());
			type("Keep with old");
		}
		api.threads = [row("old", { archivedAt: new Date() }), row("next")];
		api.messages.set("next", [answer("Next thread")]);
		act(() => {
			openAssistantFrom({ draft: "Add the migration" });
		});
		if (!mounted) render(view());
		await screen.findByText("Next thread");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Add the migration");
		if (mounted) expect(screen.getByText("Keep with old")).toBeDefined();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("refreshes the transcript and unsent files on the same thread, retaining local text", async () => {
		api.threads = [row("live")];
		api.files.set("live", [file]);
		render(view());
		await screen.findByText(file.filename);
		type("Still typing");
		api.files.set("live", [
			{ ...file, messageId: "sent" },
			{ ...file, id: "two", filename: "second.txt" },
		]);
		api.messages.set("live", [answer("Other tab replied")]);
		visible();
		await screen.findByText("Other tab replied");
		expect(replyBox()).toHaveValue("Still typing");
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(screen.getByText("second.txt")).toBeVisible();
		expect(api.stream).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Send" }));
		await waitFor(() =>
			expect(api.stream).toHaveBeenCalledWith(
				expect.objectContaining({ threadId: "live", attachmentIds: ["two"] }),
				expect.anything(),
			),
		);
	});
	it("forgets a deleted provisional thread only after a successful return check", async () => {
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		type("First draft");
		attach(container);
		await screen.findByText(file.filename);
		api.threads = [row("unrelated", { workingResumeId: "elsewhere" })];
		api.listOffline = true;
		visible();
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(replyBox()).toBeDisabled();
		expect(screen.getByText(file.filename)).toBeVisible();
		api.listOffline = false;
		fireEvent.click(retry);
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(screen.getByText("First draft")).toBeDefined();
		expect(replyBox()).toHaveValue("");
		send("New question");
		await waitFor(() =>
			expect(api.stream).toHaveBeenCalledWith(
				expect.objectContaining({ threadId: "conversation-2", attachmentIds: [] }),
				expect.anything(),
			),
		);
		expect(api.stream).toHaveBeenCalledOnce();
	});
	it("picks up a message sent elsewhere on the provisional conversation", async () => {
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		type("Still mine");
		attach(container);
		await screen.findByText(file.filename);
		api.files.set("conversation-1", [{ ...file, messageId: "sent" }]);
		api.messages.set("conversation-1", [answer("Now live")]);
		visible();
		await screen.findByText("Now live");
		expect(replyBox()).toHaveValue("Still mine");
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("keeps an upload that finishes during a return and ignores a routine invalidation", async () => {
		api.threads = [row("live")];
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		const upload = deferred();
		api.attach.mockImplementationOnce(async () => {
			await upload.promise;
			api.files.set("live", [file]);
			return file;
		});
		type("Before upload");
		attach(container);
		await waitFor(() => expect(api.attach).toHaveBeenCalledOnce());
		visible();
		await waitFor(() => expect(api.onDetail).toHaveBeenCalledTimes(2));
		await act(async () => upload.resolve());
		await screen.findByText(file.filename);
		await waitFor(() => expect(replyBox()).toBeEnabled());
		type("After upload");
		api.files.clear();
		api.messages.set("live", [answer("Routine response")]);
		await act(async () => {
			await client.invalidateQueries();
		});
		expect(screen.queryByText("Routine response")).toBeNull();
		expect(screen.getByText(file.filename)).toBeVisible();
		expect(replyBox()).toHaveValue("After upload");
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("does not erase or replay a local stream when returning", async () => {
		api.threads = [row("live")];
		const finish = deferred();
		api.stream.mockImplementationOnce(async function* () {
			yield 'data: {"type":"start","messageId":"active"}\n\n';
			yield 'data: {"type":"text-start","id":"p"}\n\n';
			yield 'data: {"type":"text-delta","id":"p","delta":"My live reply"}\n\n';
			await finish.promise;
			yield 'data: {"type":"text-end","id":"p"}\n\n';
			yield 'data: {"type":"finish","finishReason":"stop"}\n\n';
		});
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Live request");
		await screen.findByText("My live reply");
		visible();
		await waitFor(() => expect(api.onDetail).toHaveBeenCalledTimes(2));
		await act(async () => finish.resolve());
		await screen.findByRole("button", { name: "Send" });
		expect(screen.getByText("My live reply")).toBeDefined();
		expect(api.stream).toHaveBeenCalledOnce();
	});
	it("retains a first upload when a prior empty list resolves after creation", async () => {
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		const creation = deferred();
		api.hold = creation.promise;
		type("Unsent");
		attach(container);
		await waitFor(() => expect(api.starts).toHaveBeenCalledOnce());
		const delayed = deferred();
		api.onList.mockReturnValueOnce(delayed.promise);
		visible();
		await act(async () => creation.resolve());
		await screen.findByText(file.filename);
		const rows = api.threads;
		api.threads = [];
		await act(async () => delayed.resolve());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		api.threads = rows;
		expect(screen.getByText(file.filename)).toBeVisible();
		expect(replyBox()).toHaveValue("Unsent");
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("holds a handoff through a failed read and a delayed retry without sending", async () => {
		api.threads = [row("old")];
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		type("Earlier");
		api.threads = [row("old", { workingResumeId: "copy" }), row("replacement")];
		api.listOffline = true;
		api.detailOffline = true;
		act(() => {
			openAssistantFrom({ draft: "Review only" });
		});
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(replyBox()).toBeDisabled();
		api.listOffline = false;
		api.detailOffline = false;
		const delayed = deferred();
		api.onList.mockReturnValueOnce(delayed.promise);
		fireEvent.click(retry);
		fireEvent.keyDown(replyBox(), { key: "Enter" });
		await act(async () => delayed.resolve());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Review only");
		expect(screen.getByText("Earlier")).toBeDefined();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("waits for the superseding read when an invalidation cancels the return check", async () => {
		const { container } = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		type("Before the return");
		attach(container);
		await screen.findByText(file.filename);
		const older = deferred();
		const newer = deferred();
		api.onList.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
		visible();
		await waitFor(() => expect(api.onList).toHaveBeenCalledTimes(2));
		const refresh = client.invalidateQueries({ queryKey: ["threads", "list"] });
		await waitFor(() => expect(api.onList).toHaveBeenCalledTimes(3));
		await act(async () => older.resolve());
		expect(screen.getByText(file.filename)).toBeVisible();
		expect(replyBox()).toBeDisabled();
		await act(async () => {
			newer.resolve();
			await refresh;
		});
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Before the return");
		expect(screen.getByText(file.filename)).toBeVisible();
		expect(api.onList).toHaveBeenCalledTimes(3);
		expect(api.stream).not.toHaveBeenCalled();
	});
	const hand = (draft: string) =>
		act(() => {
			openAssistantFrom({ draft });
		});
	it.each(["moved", "archived", "deleted", "empty"])(
		"keeps a new handoff on the document when late detail shows the first thread was %s",
		async (action) => {
			api.threads = [row("old")];
			api.files.set("old", [file]);
			render(view());
			await waitFor(() => expect(replyBox()).toBeEnabled());
			type("My old reply");
			const detail = deferred();
			api.onDetail.mockReturnValueOnce(detail.promise);
			hand("Handed over");
			await waitFor(() => expect(api.onList).toHaveBeenCalledTimes(2));
			await waitFor(() => expect(api.onDetail).toHaveBeenCalledTimes(2));
			expect(replyBox()).toBeDisabled();
			api.threads =
				action === "empty"
					? []
					: action === "deleted"
						? [row("next")]
						: [row("old", action === "moved" ? { workingResumeId: "copy" } : { archivedAt: new Date() }), row("next")];
			api.messages.set("next", [answer("Next thread")]);
			await act(async () => detail.resolve());
			if (action !== "empty") await screen.findByText("Next thread");
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue("Handed over");
			expect(screen.getByText("My old reply")).toBeDefined();
			expect(screen.queryByText(file.filename)).toBeNull();
			expect(api.stream).not.toHaveBeenCalled();
			if (action === "moved") {
				fireEvent.click(screen.getByRole("button", { name: "Send" }));
				await waitFor(() =>
					expect(api.stream).toHaveBeenCalledWith(
						expect.objectContaining({ threadId: "next", attachmentIds: [] }),
						expect.anything(),
					),
				);
				expect(api.stream).toHaveBeenCalledOnce();
			}
		},
	);
	it.each(["same", "moved", "archived", "none"])(
		"delivers the same answer again only on explicit request (%s)",
		async (action) => {
			api.threads = action === "none" ? [] : [row("old")];
			render(view());
			await waitFor(() => expect(replyBox()).toBeEnabled());
			hand("Identical answer");
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue("Identical answer");
			type("");
			visible();
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue("");
			await userEvent.click(tab("Conversations"));
			if (action === "moved" || action === "archived") {
				api.threads = [
					row("old", action === "moved" ? { workingResumeId: "copy" } : { archivedAt: new Date() }),
					row("next"),
				];
				api.messages.set("next", [answer("New owner")]);
			}
			hand("Identical answer");
			if (api.threads.length === 2) await screen.findByText("New owner");
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue("Identical answer");
			expect(api.stream).not.toHaveBeenCalled();
		},
	);
	it("keeps the newest handoff when an older detail finishes late", async () => {
		api.threads = [row("old")];
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		const first = deferred();
		api.onDetail.mockReturnValueOnce(first.promise);
		hand("First");
		await waitFor(() => expect(api.onDetail).toHaveBeenCalledTimes(2));
		hand("Latest");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Latest");
		type("Edited latest");
		await act(async () => first.resolve());
		visible();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Edited latest");
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("keeps the draft when detail arrives before a replacement list", async () => {
		api.threads = [row("old")];
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		const list = deferred();
		api.onList.mockReturnValueOnce(list.promise);
		hand("For the new owner");
		await waitFor(() => expect(api.onDetail).toHaveBeenCalledTimes(2));
		api.threads = [row("next")];
		api.messages.set("next", [answer("New owner")]);
		await act(async () => list.resolve());
		await screen.findByText("New owner");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("For the new owner");
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("does not lose a handoff that arrives during a user's first send", async () => {
		const pendingStart = deferred();
		api.hold = pendingStart.promise;
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Send this first");
		await waitFor(() => expect(api.starts).toHaveBeenCalledOnce());
		hand("Next draft");
		await act(async () => pendingStart.resolve());
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		expect(JSON.stringify(api.stream.mock.calls)).not.toContain("Next draft");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Next draft");
		expect(api.stream).toHaveBeenCalledOnce();
	});
	it("only releases a pending handoff after a failed detail is retried", async () => {
		api.threads = [row("old")];
		api.files.set("old", [file]);
		render(view());
		await screen.findByText(file.filename);
		type("For old only");
		api.detailOffline = true;
		hand("Try after failure");
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(replyBox()).toBeDisabled();
		expect(screen.getByText(file.filename)).toBeVisible();
		api.detailOffline = false;
		api.threads = [row("old", { archivedAt: new Date() }), row("next")];
		api.messages.set("next", [answer("Confirmed owner")]);
		fireEvent.click(retry);
		await screen.findByText("Confirmed owner");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Try after failure");
		expect(screen.getByText("For old only")).toBeDefined();
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("consumes a handoff once even if the cleared composer is unmounted and reopened", async () => {
		api.threads = [row("live")];
		const panel = render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		hand("Use once");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Use once");
		type("");
		panel.unmount();
		render(view());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("");
		expect(api.stream).not.toHaveBeenCalled();
	});
	const frame = (place: "dock" | "replace" | "screen", doc = document) => (
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<Tabs value="write">
					<EditorFrame
						editorLayout={{
							layout: place === "screen" ? "mobile" : "desktop",
							pinnable: false,
							pinned: false,
							assistantPlace: place,
						}}
						bar={
							<button type="button" data-assistant-toggle="">
								Open Dorel
							</button>
						}
						mode="write"
						panelLabel="Content"
						panel={null}
						page={null}
						assistant={<AssistantPanel document={doc} onClose={closeAssistant} />}
						mobile={<p>Phone editor</p>}
					>
						{null}
					</EditorFrame>
				</Tabs>
			</QueryClientProvider>
		</I18nProvider>
	);
	const toggle = () => act(() => toggleAssistant(true));
	const button = (name: string) => screen.getByRole("button", { name });
	const ready = () => waitFor(() => expect(replyBox()).toBeEnabled());
	const askFromCheck = (text: string) =>
		act(() => {
			openAssistantFrom({ ask: text });
		});
	const knowledge = () => fireEvent.click(button("Knowledge"));
	const job = { id: "application-2", company: "First", role: "Designer" };

	it.each(["editor", "session"])("never transfers a waiting Job match question to another %s", async (change) => {
		api.threads = [row("live")];
		const editor = render(frame("dock"));
		await ready();
		const detail = deferred();
		api.afterDetail.mockReturnValueOnce(detail.promise);
		toggle();
		askFromCheck("Private question");
		await waitFor(() => expect(api.afterDetail).toHaveBeenCalledTimes(2));
		if (change === "session") {
			invalidateAccountScope();
			setAccountScope("account-1");
			client.clear();
		}
		const next = change === "editor" ? { ...document, id: "another" } : document;
		api.threads = [row("replacement", { workingResumeId: next.id, sourceResumeId: next.id })];
		editor.rerender(frame("replace", next));
		await act(async () => detail.resolve());
		await ready();
		await waitFor(() => expect(client.isFetching()).toBe(0));
		expect(api.stream).not.toHaveBeenCalled();
		expect(screen.queryByText("Private question")).toBeNull();
		expect(replyBox()).toHaveValue("");
	});
	it.each(["delayed", "other tab", "failed", "in flight", "streaming", "sharing"])(
		"holds a changed Job match destination for review (%s)",
		async (scenario) => {
			api.remote = true;
			api.threads = [row("live")];
			const detail = deferred();
			const update = deferred();
			const finish = deferred();
			const editor = render(frame("dock"));
			await ready();
			knowledge();
			if (scenario === "streaming" || scenario === "sharing") {
				api.stream.mockImplementationOnce(async function* () {
					yield 'data: {"type":"start","messageId":"reply"}\n\n';
					await finish.promise;
					yield 'data: {"type":"finish","finishReason":"stop"}\n\n';
				});
				send("First");
				await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
				type("My private draft");
				askFromCheck("Match question");
				if (scenario === "sharing") knowledge();
				else {
					await userEvent.click(screen.getByRole("button", { name: /Connection: Local/ }));
					await userEvent.click(await screen.findByRole("menuitem", { name: /Remote/ }));
					await screen.findByRole("button", { name: /Connection: Remote/ });
				}
				await act(async () => finish.resolve());
			} else {
				type("My private draft");
				attach(editor.container);
				await screen.findByText(file.filename);
				toggle();
				if (scenario === "other tab") api.threads = [row("live", { aiProviderId: "provider-2" })];
				else api.afterDetail.mockReturnValueOnce(detail.promise);
				askFromCheck("Match question");
				await waitFor(() => expect(api.afterDetail.mock.calls.length).toBeGreaterThan(1));
				if (scenario !== "other tab") {
					if (scenario !== "delayed")
						api.switchProvider.mockImplementationOnce(async () => {
							await update.promise;
							if (scenario === "failed") throw new Error("offline");
						});
					await userEvent.click(screen.getByRole("button", { name: /Connection: Local/ }));
					await userEvent.click(await screen.findByRole("menuitem", { name: /Remote/ }));
					if (scenario === "delayed") await screen.findByRole("button", { name: /Connection: Remote/ });
				}
				await act(async () => detail.resolve());
				await act(async () => update.resolve());
			}
			await ready();
			toggle();
			toggle();
			await ready();
			expect(api.stream.mock.calls.map(([input]) => input.message.parts[0].text)).not.toContain("Match question");
			expect(replyBox()).toHaveValue("My private draft");
			expect(screen.getAllByText("Match question")).toHaveLength(1);
			expect(useEditorStore.getState().assistantPrompt).toBeNull();
			if (scenario !== "streaming" && scenario !== "sharing") expect(button("Remove posting.txt")).toBeVisible();
		},
	);
	it.each(["resume", "letter"] as const)(
		"sends first, manual and Job match with the pinned editor %s even with sharing off",
		async (kind) => {
			render(frame("dock", { ...document, kind }));
			await ready();
			fireEvent.click(button(kind === "letter" ? "Don't send This letter" : "Don't send This resume"));
			send("Start");
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			await ready();
			send("Manual");
			await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(2));
			await ready();
			askFromCheck("Healthy question");
			await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(3));
			for (const [input] of api.stream.mock.calls)
				expect(input).toMatchObject({
					threadId: "conversation-1",
					expectedProviderId: "provider-1",
					expectedDocument: { kind, id: document.id },
					context: { document: false },
				});
		},
	);
	it("recovers a moved document conflict in the original editor without retrying or carrying files", async () => {
		api.threads = [row("live")];
		api.stream.mockImplementationOnce(async () => {
			api.threads = [row("live", { workingResumeId: "copy" }), row("replacement")];
			throw new ORPCError("CONFLICT", { data: { reason: "document-changed" } });
		});
		const editor = render(frame("dock"));
		await ready();
		attach(editor.container);
		await screen.findByText(file.filename);
		send("Keep this private");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		await screen.findByText("Draft");
		await ready();
		toggle();
		toggle();
		await ready();
		expect(screen.getAllByText("Keep this private")).toHaveLength(1);
		expect(replyBox()).toHaveValue("");
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(api.stream).toHaveBeenCalledOnce();
	});

	it.each(["resume", "letter"] as const)(
		"requires explicit review after switching the %s connection during a delayed first detail",
		async (kind) => {
			api.remote = true;
			const gate = deferred();
			api.afterDetail.mockReturnValueOnce(gate.promise);
			const editor = render(frame("dock", { ...document, kind }));
			await ready();
			attach(editor.container);
			await screen.findByText(file.filename);
			send("Local only");
			await waitFor(() => expect(api.afterDetail).toHaveBeenCalled());
			await userEvent.click(screen.getByRole("button", { name: /Connection: Local/ }));
			await userEvent.click(await screen.findByRole("menuitem", { name: /Remote/ }));
			await screen.findByRole("button", { name: /Connection: Remote/ });
			await act(async () => gate.resolve());
			await ready();
			expect(api.stream).not.toHaveBeenCalled();
			expect(replyBox()).toHaveValue("Local only");
			expect(button("Remove posting.txt")).toBeVisible();
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0]).toMatchObject({
				expectedProviderId: "provider-2",
				attachmentIds: [file.id],
			});
		},
	);
	it.each(["failure", "in flight", "another tab"])(
		"holds the queued request when a switch occurs during detail (%s)",
		async (scenario) => {
			api.remote = true;
			const change = deferred();
			const gate = deferred();
			api.afterDetail.mockReturnValueOnce(gate.promise);
			render(frame("dock"));
			await ready();
			send("Private");
			await waitFor(() => expect(api.afterDetail).toHaveBeenCalled());
			if (scenario === "another tab") {
				api.threads = [row("conversation-1", { aiProviderId: "provider-2" })];
				await act(async () => {
					await client.invalidateQueries({ queryKey: ["threads", "list"] });
				});
				await screen.findByRole("button", { name: /Connection: Remote/ });
			} else {
				api.switchProvider.mockImplementationOnce(async () => {
					await change.promise;
					if (scenario === "failure") throw new Error("offline");
				});
				await userEvent.click(screen.getByRole("button", { name: /Connection: Local/ }));
				await userEvent.click(await screen.findByRole("menuitem", { name: /Remote/ }));
				await waitFor(() => expect(api.switchProvider).toHaveBeenCalled());
			}
			await act(async () => gate.resolve());
			await waitFor(() => expect(client.isFetching()).toBe(0));
			expect(api.stream).not.toHaveBeenCalled();
			await act(async () => change.resolve());
			await ready();
			toggle();
			toggle();
			await ready();
			expect(replyBox()).toHaveValue("Private");
			expect(api.stream).not.toHaveBeenCalled();
			expect(api.afterDetail.mock.calls.length).toBeLessThan(9);
		},
	);
	it("stops fetching when a provider conflict replaces a loader checking a changed connection", async () => {
		api.remote = true;
		const response = deferred();
		const detail = deferred();
		api.stream.mockImplementationOnce(async () => {
			await response.promise;
			throw new ORPCError("CONFLICT", { data: { reason: "provider-changed" } });
		});
		render(frame("dock"));
		await ready();
		send("Review once");
		// Yield between reads so an abandoned observer cannot starve the test runner.
		api.onDetail.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 1)));
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		api.afterDetail.mockReturnValueOnce(detail.promise);
		await userEvent.click(screen.getByRole("button", { name: /Connection: Local/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Remote/ }));
		await waitFor(() => expect(api.afterDetail).toHaveBeenCalledTimes(2));
		await act(async () => response.resolve());
		await act(async () => detail.resolve());
		await ready();
		expect(replyBox()).toHaveValue("Review once");
		await waitFor(() => expect(client.isFetching()).toBe(0));
		expect(api.stream).toHaveBeenCalledOnce();
		expect(api.afterDetail.mock.calls.length).toBeLessThan(6);
	});

	it("recovers a provider conflict at dispatch without resending the draft or its file", async () => {
		api.remote = true;
		api.stream.mockImplementationOnce(async () => {
			api.threads = [row("conversation-1", { aiProviderId: "provider-2" })];
			throw new ORPCError("CONFLICT", { data: { reason: "provider-changed" } });
		});
		const editor = render(frame("dock"));
		await ready();
		attach(editor.container);
		await screen.findByText(file.filename);
		send("Review this");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		expect(api.stream.mock.calls[0]?.[0]).toMatchObject({ expectedProviderId: "provider-1", attachmentIds: [file.id] });
		await screen.findByRole("button", { name: /Connection: Remote/ });
		await ready();
		expect(replyBox()).toHaveValue("Review this");
		toggle();
		toggle();
		await ready();
		expect(button("Remove posting.txt")).toBeVisible();
		expect(api.stream).toHaveBeenCalledOnce();
		fireEvent.click(submit());
		await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(2));
		expect(api.stream.mock.calls[1]?.[0]).toMatchObject({ expectedProviderId: "provider-2", attachmentIds: [file.id] });
	});

	it.each(
		["move", "archive"].flatMap((action) =>
			[true, false].flatMap((replace) => [true, false].map((upload) => ({ action, replace, upload }))),
		),
	)(
		"keeps displaced text and a stale question separate ($action, replacement $replace, file $upload)",
		async ({ action, replace, upload }) => {
			const editor = render(frame("dock"));
			await ready();
			knowledge();
			send("First");
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			await ready();
			knowledge();
			type("Private words");
			if (upload) {
				attach(editor.container);
				await screen.findByText(file.filename);
			}
			toggle();
			api.threads = [
				row("conversation-1", action === "move" ? { workingResumeId: "other" } : { archivedAt: new Date() }),
				...(replace ? [row("next")] : []),
			];
			askFromCheck("Work in Kubernetes");
			await waitFor(() => expect(screen.getByText("Work in Kubernetes")).toBeDefined());
			await ready();
			expect(screen.getAllByText("Private words")).toHaveLength(1);
			expect(screen.getAllByText("Draft")).toHaveLength(1);
			expect(screen.queryByText(file.filename)).toBeNull();
			expect(replyBox()).toHaveValue("");
			expect(api.stream).toHaveBeenCalledOnce();
			type("Second private note");
			toggle();
			toggle();
			await ready();
			expect(screen.getAllByText("Private words")).toHaveLength(1);
			expect(screen.getAllByText("Work in Kubernetes")).toHaveLength(1);
			expect(replyBox()).toHaveValue("Second private note");
			expect(api.stream).toHaveBeenCalledOnce();
		},
	);
	it.each(["archive", "move", "archive while enabled"])(
		"starts Job match without the previous thread's Knowledge after %s",
		async (change) => {
			render(frame("dock"));
			await ready();
			knowledge();
			send("Use Knowledge");
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0].context.memory).toBe(true);
			await ready();
			if (change !== "archive while enabled") {
				knowledge();
				expect(button("Knowledge")).toHaveAttribute("aria-pressed", "false");
			}
			toggle();
			api.threads = [
				row("conversation-1", change === "move" ? { workingResumeId: "copy" } : { archivedAt: new Date() }),
			];
			toggle();
			await screen.findByRole("button", { name: /Find weak bullets/ });
			await ready();
			toggle();
			askFromCheck("A fresh question");
			await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(2));
			const request = api.stream.mock.calls[1]?.[0];
			expect(request).toMatchObject({ threadId: "conversation-2", message: { parts: [{ text: "A fresh question" }] } });
			expect(request.context.memory).not.toBe(true);
			expect(button("Knowledge")).toHaveAttribute("aria-pressed", "false");
		},
	);

	it.each(["resume", "letter"] as const)(
		"cancels a delayed %s send with Stop or Escape and allows explicit retry",
		async (kind) => {
			const gate = deferred();
			api.hold = gate.promise;
			render(frame("dock", { ...document, kind }));
			await ready();
			send("Cancel this");
			if (kind === "resume") fireEvent.click(button("Stop"));
			else fireEvent.keyDown(replyBox(), { key: "Escape" });
			toggle();
			await act(async () => gate.resolve());
			toggle();
			await ready();
			await waitFor(() => expect(client.isFetching()).toBe(0));
			expect(api.stream).not.toHaveBeenCalled();
			expect(replyBox()).toHaveValue("Cancel this");
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0].message.parts).toEqual([{ type: "text", text: "Cancel this" }]);
			toggle();
			toggle();
			await ready();
			expect(api.stream).toHaveBeenCalledOnce();
		},
	);

	it.each(["success", "failure"])("ignores a late %s after Stop and a fast restart", async (outcome) => {
		const gate = deferred();
		api.hold = gate.promise.then(() => {
			if (outcome === "failure") throw new Error("late failure");
		});
		render(frame("dock"));
		await ready();
		send("Old request");
		fireEvent.click(button("Stop"));
		api.hold = null;
		send("New request");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		await ready();
		type("Another draft");
		await act(async () => gate.resolve());
		toggle();
		toggle();
		await ready();
		expect(replyBox()).toHaveValue("Another draft");
		expect(api.stream).toHaveBeenCalledOnce();
		expect(api.stream.mock.calls[0]?.[0].message.parts[0].text).toBe("New request");
	});

	it.each(["resume", "letter"] as const)(
		"holds a %s first send for review when its sharing choices change",
		async (kind) => {
			const gate = deferred();
			api.hold = gate.promise;
			render(frame("dock", { ...document, kind, posting: job }));
			await ready();
			fireEvent.click(button("Don't send This " + kind));
			knowledge();
			send("Review my context");
			fireEvent.click(button("Send This " + kind + " again"));
			knowledge();
			toggle();
			await act(async () => gate.resolve());
			toggle();
			await ready();
			expect(api.stream).not.toHaveBeenCalled();
			expect(replyBox()).toHaveValue("Review my context");
			fireEvent.click(button("Don't send Posting"));
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0].context).toEqual({ document: true, posting: false, memory: false });
		},
	);

	it.each(["resume", "letter"] as const)(
		"retains the submitted %s consent on reopen and lets the next message choose again",
		async (kind) => {
			const gate = deferred();
			api.hold = gate.promise;
			render(frame("dock", { ...document, kind, posting: job }));
			await ready();
			fireEvent.click(button("Don't send This " + kind));
			fireEvent.click(button("Don't send Posting"));
			knowledge();
			send("Limited");
			type("Next words");
			toggle();
			await act(async () => gate.resolve());
			toggle();
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0].context).toEqual({ document: false, posting: false, memory: true });
			await ready();
			expect(replyBox()).toHaveValue("Next words");
			fireEvent.click(button("Send Posting again"));
			knowledge();
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(2));
			expect(api.stream.mock.calls[1]?.[0]).toMatchObject({
				context: { document: false, posting: true, memory: false, applicationId: job.id },
				message: { parts: [{ text: "Next words" }] },
			});
		},
	);

	it.each(["empty", "archived", "upload", "typing"])(
		"keeps an unrelated draft separate from Job match (%s)",
		async (scenario) => {
			if (scenario === "archived") api.threads = [row("past", { archivedAt: new Date() })];
			const editor = render(frame("dock"));
			await ready();
			type("Unsent note");
			if (scenario === "upload") {
				attach(editor.container);
				await screen.findByText(file.filename);
			}
			const gate = deferred();
			api.hold = gate.promise;
			toggle();
			askFromCheck("Job match only");
			if (scenario !== "upload") await waitFor(() => expect(api.starts).toHaveBeenCalledOnce());
			if (scenario === "typing") type("Updated while waiting");
			await act(async () => gate.resolve());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0]).toMatchObject({
				message: { parts: [{ text: "Job match only" }] },
				attachmentIds: [],
			});
			await ready();
			const text = scenario === "typing" ? "Updated while waiting" : "Unsent note";
			expect(replyBox()).toHaveValue(text);
			if (scenario === "upload") expect(button("Remove posting.txt")).toBeVisible();
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(2));
			expect(api.stream.mock.calls[1]?.[0]).toMatchObject({ attachmentIds: scenario === "upload" ? [file.id] : [] });
			expect(api.stream.mock.calls[1]?.[0].message.parts).toContainEqual({ type: "text", text });
		},
	);
	it("cancels an automatic start without consuming the draft or suppressing the same later question", async () => {
		const gate = deferred();
		api.hold = gate.promise;
		render(frame("dock"));
		await ready();
		type("Not the question");
		askFromCheck("Repeat me");
		await screen.findByRole("button", { name: "Stop" });
		fireEvent.keyDown(replyBox(), { key: "Escape" });
		toggle();
		toggle();
		await ready();
		expect(api.stream).not.toHaveBeenCalled();
		expect(replyBox()).toHaveValue("Not the question");
		api.hold = null;
		askFromCheck("Repeat me");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		await act(async () => gate.resolve());
		await ready();
		expect(replyBox()).toHaveValue("Not the question");
		expect(api.stream).toHaveBeenCalledOnce();
		expect(api.stream.mock.calls[0]?.[0].message.parts[0].text).toBe("Repeat me");
	});

	it("keeps the queued first send, a newer draft and a later question when their thread moves", async () => {
		const start = deferred();
		const detail = deferred();
		api.hold = start.promise;
		api.afterDetail.mockReturnValueOnce(detail.promise);
		render(frame("dock"));
		await ready();
		send("First note");
		type("A newer note");
		await act(async () => start.resolve());
		await waitFor(() => expect(api.afterDetail).toHaveBeenCalled());
		askFromCheck("A question");
		api.threads = [row("conversation-1", { workingResumeId: "other" }), row("replacement")];
		await act(async () => {
			await client.invalidateQueries({ queryKey: ["threads", "list"] });
		});
		await act(async () => detail.resolve());
		await ready();
		type("Replacement draft");
		toggle();
		toggle();
		await ready();
		for (const text of ["First note", "A newer note", "A question", "Draft"])
			expect(screen.getAllByText(text)).toHaveLength(1);
		expect(replyBox()).toHaveValue("Replacement draft");
		expect(api.stream).not.toHaveBeenCalled();
	});

	it("keeps a later Job match question separate while a manual first send is starting", async () => {
		const gate = deferred();
		api.hold = gate.promise;
		render(frame("dock"));
		await ready();
		send("Manual");
		askFromCheck("Later question");
		await act(async () => gate.resolve());
		await waitFor(() => expect(api.stream).toHaveBeenCalledTimes(2));
		expect(api.stream.mock.calls.map(([input]) => input.message.parts[0].text)).toEqual(["Manual", "Later question"]);
	});

	it.each(["Knowledge", "Don't send Posting", "Don't send This resume"])(
		"respects revocation of %s alone during start",
		async (name) => {
			const gate = deferred();
			api.hold = gate.promise;
			render(frame("dock", { ...document, posting: job }));
			await ready();
			knowledge();
			send("Private");
			fireEvent.click(button(name));
			type("Keep my edit");
			await act(async () => gate.resolve());
			toggle();
			toggle();
			await ready();
			expect(api.stream).not.toHaveBeenCalled();
			expect(replyBox()).toHaveValue("Keep my edit");
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			const payload = api.stream.mock.calls[0]?.[0];
			expect(payload.context.document).toBe(name !== "Don't send This resume");
			expect(payload.context.memory).toBe(name !== "Knowledge");
			expect(payload.context.posting).toBe(name !== "Don't send Posting");
			expect(payload.context.applicationId).toBe(name === "Don't send Posting" ? undefined : job.id);
			expect(payload.message.parts[0].text).toBe("Keep my edit");
		},
	);
	it.each(["before", "after"])("sends once when the editor reopens %s start resolves", async (when) => {
		const start = deferred();
		api.hold = start.promise;
		const editor = render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Send from this editor");
		expect(api.starts).toHaveBeenCalledOnce();
		toggle();
		expect(screen.queryByRole("textbox", { name: "Message Dorel" })).toBeNull();
		if (when === "before") toggle();
		await act(async () => start.resolve());
		if (when === "after") toggle();
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		editor.rerender(frame("replace"));
		toggle();
		toggle();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(api.stream).toHaveBeenCalledOnce();
		expect(api.stream.mock.calls[0]?.[0]).toMatchObject({
			threadId: "conversation-1",
			message: { parts: [{ text: "Send from this editor" }] },
		});
		expect(api.starts).toHaveBeenCalledOnce();
	});
	it.each(["resume", "letter"] as const)(
		"keeps a focused, unsent %s handoff across dock, panel and phone",
		async (kind) => {
			const doc = { ...document, kind };
			if (kind === "letter") api.threads = [row("letter", { coverLetterId: doc.id, workingResumeId: null })];
			openAssistantFrom({ draft: "Add this answer" });
			const editor = render(frame("dock", doc));
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue("Add this answer");
			await waitFor(() => expect(useEditorStore.getState().assistantDraft).toBeNull());
			replyBox().focus();
			for (const place of ["replace", "screen", "dock"] as const) {
				editor.rerender(frame(place, doc));
				await waitFor(() => expect(replyBox()).toBeEnabled());
				expect(replyBox()).toHaveValue(place === "replace" ? "Add this answer" : "My edit");
				expect(replyBox()).toHaveFocus();
				if (place === "replace") type("My edit");
				if (place === "screen") expect(screen.getByText("Phone editor").closest("[inert]")).not.toBeNull();
			}
			expect(api.starts).not.toHaveBeenCalled();
			expect(api.stream).not.toHaveBeenCalled();
		},
	);
	it("checks the transcript and files on reopen while retaining the current edit", async () => {
		api.threads = [row("live")];
		api.files.set("live", [file]);
		render(frame("dock"));
		await screen.findByText(file.filename);
		type("Keep editing");
		toggle();
		api.messages.set("live", [answer("Elsewhere while closed")]);
		api.files.clear();
		toggle();
		await screen.findByText("Elsewhere while closed");
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(replyBox()).toHaveValue("Keep editing");
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("keeps a failed first lookup as a draft and never sends it after reconnecting", async () => {
		api.detailOffline = true;
		render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Check before retry");
		await screen.findByRole("button", { name: "Retry" });
		expect(screen.getByText("Check before retry")).toBeDefined();
		toggle();
		api.detailOffline = false;
		toggle();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(api.stream).not.toHaveBeenCalled();
		expect(replyBox()).toHaveValue("Check before retry");
		send("Explicit retry");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
	});
	it("holds a first upload through delayed detail, close and a resize without replay", async () => {
		const detail = deferred();
		api.onDetail.mockImplementation(() => detail.promise);
		const editor = render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		attach(editor.container);
		await screen.findByText(file.filename);
		send("Check my file");
		await waitFor(() => expect(api.onDetail).toHaveBeenCalled());
		toggle();
		editor.rerender(frame("replace"));
		toggle();
		editor.rerender(frame("screen"));
		expect(api.stream).not.toHaveBeenCalled();
		await act(async () => detail.resolve());
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		expect(api.stream.mock.calls[0]?.[0]).toMatchObject({ threadId: "conversation-1", attachmentIds: [file.id] });
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(screen.queryByRole("button", { name: "Remove posting.txt" })).toBeNull();
		expect(api.starts).toHaveBeenCalledOnce();
	});
	it("keeps an unsent message separate when a conversation moved while closed", async () => {
		const start = deferred();
		api.hold = start.promise;
		render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("For the first conversation only");
		toggle();
		await act(async () => start.resolve());
		api.threads = [row("conversation-1", { workingResumeId: "copy" }), row("next")];
		api.messages.set("next", [answer("New conversation")]);
		toggle();
		await screen.findByText("New conversation");
		expect(replyBox()).toHaveValue("");
		expect(screen.getByText("For the first conversation only")).toBeDefined();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it.each(["session", "document"])("discards pending editor input when the %s changes while closed", async (change) => {
		const start = deferred();
		api.hold = start.promise;
		const editor = render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Private message");
		toggle();
		await act(async () => start.resolve());
		if (change === "session") {
			invalidateAccountScope();
			setAccountScope("account-1");
			api.threads = [];
			client.clear();
		}
		editor.rerender(frame("replace", change === "session" ? document : { ...document, id: "another" }));
		toggle();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("");
		expect(screen.queryByText("Private message")).toBeNull();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("keeps Send disabled when reopening finds the conversation before start returns", async () => {
		const start = deferred();
		api.hold = start.promise;
		render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("One time only");
		toggle();
		api.threads = [row("created")];
		toggle();
		await waitFor(() => expect(client.getQueryData(["threads", "list", ""])).toEqual(api.threads));
		await waitFor(() => expect(client.isFetching()).toBe(0));
		expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
		await act(async () => start.resolve());
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("");
	});
	it("restores the draft when start fails while closed, including after a fast reopen", async () => {
		const start = deferred();
		api.hold = start.promise.then(() => {
			throw new Error("Offline");
		});
		render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Keep on failure");
		toggle();
		await act(async () => start.resolve());
		toggle();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Keep on failure");
		expect(api.stream).not.toHaveBeenCalled();
		api.hold = null;
		send("Retry once");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
	});
	it("requires review if a file was used elsewhere while the first detail was delayed", async () => {
		const detail = deferred();
		api.onDetail.mockImplementation(() => detail.promise);
		const editor = render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		attach(editor.container);
		await screen.findByText(file.filename);
		send("Review my attachment");
		await waitFor(() => expect(api.onDetail).toHaveBeenCalled());
		toggle();
		api.files.set("conversation-1", [{ ...file, messageId: "other" }]);
		await act(async () => detail.resolve());
		toggle();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Review my attachment");
		expect(screen.queryByText(file.filename)).toBeNull();
		expect(api.stream).not.toHaveBeenCalled();
	});
	it("does not auto-send to a connection switched while closed after a delayed detail", async () => {
		const first = deferred();
		const fresh = deferred();
		api.onDetail.mockImplementationOnce(() => first.promise).mockImplementation(() => fresh.promise);
		render(frame("dock"));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("Keep my provider");
		await waitFor(() => expect(api.onDetail).toHaveBeenCalledOnce());
		toggle();
		await act(async () => first.resolve());
		api.threads = [row("conversation-1", { aiProviderId: "other", providerLabel: "Changed" })];
		toggle();
		await waitFor(() => expect(api.onDetail.mock.calls.length).toBeGreaterThan(1));
		expect(api.stream).not.toHaveBeenCalled();
		await act(async () => fresh.resolve());
		await screen.findByText(/Changed is off or was removed/);
		expect(replyBox()).toHaveValue("Keep my provider");
		expect(api.stream).not.toHaveBeenCalled();
	});
	const removeFile = () => screen.getByRole("button", { name: "Remove posting.txt" });
	const submit = () => screen.getByRole("button", { name: "Send" });
	it.each(["before", "after"].flatMap((when) => [true, false].map((success) => ({ when, success }))))(
		"settles a pending deletion when reopening $when completion (success $success)",
		async ({ when, success }) => {
			const pending = deferred();
			api.threads = [row("live")];
			api.files.set("live", [file]);
			api.remove.mockImplementationOnce(async () => {
				await pending.promise;
				if (!success) throw new Error("Offline");
				api.files.clear();
			});
			const editor = render(frame("dock"));
			await screen.findByText(file.filename);
			type("Keep my draft");
			fireEvent.click(removeFile());
			expect(submit()).toBeDisabled();
			toggle();
			if (when === "before") {
				toggle();
				expect(removeFile()).toBeDisabled();
				expect(submit()).toBeDisabled();
			}
			await act(async () => pending.resolve());
			if (when === "after") toggle();
			editor.rerender(frame("replace"));
			await waitFor(() => expect(submit()).toBeEnabled());
			expect(api.remove).toHaveBeenCalledOnce();
			if (!success) {
				expect(removeFile()).toBeEnabled();
				fireEvent.click(removeFile());
				await waitFor(() => expect(api.remove).toHaveBeenCalledTimes(2));
			}
			await waitFor(() => expect(screen.queryByText(file.filename)).toBeNull());
			expect(replyBox()).toHaveValue("Keep my draft");
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0]).toMatchObject({ attachmentIds: [] });
		},
	);
	it.each(["job-b", "none", "disabled"])("sends the handoff with the current posting context (%s)", async (next) => {
		const a = { id: "job-a", company: "First", role: "Engineer" };
		const b = { id: "job-b", company: "Second", role: "Designer" };
		api.threads = [row("live")];
		api.selected = a.id;
		const editor = render(frame("dock", { ...document, posting: a, madeFor: a.id }));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		if (next === "disabled") fireEvent.click(screen.getByRole("button", { name: "Don't send Posting" }));
		await userEvent.click(tab("Conversations"));
		const posting = next === "none" ? null : b;
		api.selected = undefined;
		editor.rerender(frame("dock", { ...document, posting, madeFor: posting?.id ?? null }));
		hand("Use this answer");
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("Use this answer");
		if (posting) expect(screen.getByText(/copy made for Second/)).toBeDefined();
		else expect(screen.queryByText("Posting")).toBeNull();
		fireEvent.click(submit());
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		const sent = api.stream.mock.calls[0]?.[0].context;
		expect(sent.applicationId).toBe(next === "job-b" ? b.id : undefined);
		expect(sent.posting).toBe(next === "job-b");
	});
	it.each(["unchanged", "edited", "cleared", "failed"])(
		"retains the converted paste across a provisional thread return (%s)",
		async (mode) => {
			const upload = deferred();
			api.attach.mockImplementationOnce(async ({ threadId }: { threadId: string }) => {
				await upload.promise;
				if (mode === "failed") throw new Error("Offline");
				const attachment = { ...file, filename: "message.txt" };
				api.files.set(threadId, [attachment]);
				return attachment;
			});
			render(frame("dock"));
			await waitFor(() => expect(replyBox()).toBeEnabled());
			const pasted = "Text".repeat(1000);
			type(pasted);
			fireEvent.click(screen.getByRole("button", { name: "Attach a file instead" }));
			await waitFor(() => expect(api.attach).toHaveBeenCalledOnce());
			if (mode === "edited") type("Keep editing");
			if (mode === "cleared") type("");
			await act(async () => upload.resolve());
			const expected =
				mode === "edited"
					? "Keep editing"
					: mode === "cleared"
						? ""
						: mode === "failed"
							? pasted
							: "Read the attachment";
			await waitFor(() => expect(replyBox()).toHaveValue(expected));
			await userEvent.click(tab("Conversations"));
			await userEvent.click(tab("This resume"));
			await waitFor(() => expect(api.onDetail).toHaveBeenCalled());
			await waitFor(() => expect(replyBox()).toBeEnabled());
			expect(replyBox()).toHaveValue(expected);
			expect(api.stream).not.toHaveBeenCalled();
			if (mode === "failed") return;
			expect(screen.getAllByText("message.txt")).toHaveLength(1);
			if (!expected) type("Retry");
			fireEvent.click(submit());
			await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
			expect(api.stream.mock.calls[0]?.[0]).toMatchObject({ attachmentIds: [file.id] });
			expect(JSON.stringify(api.stream.mock.calls)).not.toContain(pasted);
			expect(replyBox()).toHaveValue("");
		},
	);
	it.each(["before", "after"].flatMap((when) => [true, false].map((success) => ({ when, success }))))(
		"resumes file activity when reopening $when upload completion (success $success)",
		async ({ when, success }) => {
			const pending = deferred();
			api.threads = [row("live")];
			api.attach.mockImplementationOnce(async () => {
				await pending.promise;
				if (!success) throw new Error("Offline");
				api.files.set("live", [file]);
				return file;
			});
			const editor = render(frame("dock"));
			await waitFor(() => expect(replyBox()).toBeEnabled());
			type("Finish this later");
			attach(editor.container);
			await waitFor(() => expect(api.attach).toHaveBeenCalledOnce());
			toggle();
			if (when === "before") {
				toggle();
				expect(submit()).toBeDisabled();
			}
			await act(async () => pending.resolve());
			if (when === "after") toggle();
			await waitFor(() => expect(submit()).toBeEnabled());
			expect(replyBox()).toHaveValue("Finish this later");
			if (!success) {
				expect(screen.queryByText(file.filename)).toBeNull();
				attach(editor.container);
			}
			await screen.findByText(file.filename);
			expect(screen.getAllByText(file.filename)).toHaveLength(1);
			expect(api.stream).not.toHaveBeenCalled();
		},
	);
	it.each(["use", "omit", "replace"])("scopes a newly saved posting to its own route (%s)", async (action) => {
		const saved = { id: "saved", company: "Fictional", role: "Designer" };
		const posting = { id: "another", company: "Other", role: "Writer" };
		api.threads = [row("live")];
		api.messages.set("live", [
			{
				id: "source",
				role: "assistant",
				parts: [
					{
						type: "tool-read_page",
						toolCallId: "read",
						state: "output-available",
						input: {},
						output: {
							requestedUrl: "https://jobs.example/engineer",
							content: "Fictional opening",
							format: "text",
							retrievedAt: "2026-11-03T00:00:00Z",
							method: "builtin",
							truncated: false,
							completeness: "unknown",
						},
					},
				],
			},
		]);
		vi.spyOn(postingActions, "SavePosting").mockImplementation(({ onSaved }) => (
			<button
				type="button"
				onClick={() => {
					api.selected = saved.id;
					onSaved(saved);
				}}
			>
				Link job
			</button>
		));
		const editor = render(frame("dock", { ...document, posting }));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		if (action === "omit") fireEvent.click(screen.getByRole("button", { name: "Don't send Posting" }));
		fireEvent.click(await screen.findByRole("button", { name: "Link job" }));
		editor.rerender(frame("dock"));
		if (action === "replace") {
			api.selected = posting.id;
			editor.rerender(frame("dock", { ...document, posting }));
		}
		expect(
			screen.getByRole("button", { name: action === "omit" ? "Send Posting again" : "Don't send Posting" }),
		).toBeVisible();
		send("Follow up");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		const context = api.stream.mock.calls[0]?.[0].context;
		expect(context.posting).toBe(action !== "omit");
		expect(context.applicationId).toBe(action === "omit" ? undefined : action === "use" ? saved.id : posting.id);
	});
	it("leaves a delayed first message for review if the posting changes before dispatch", async () => {
		const start = deferred();
		api.hold = start.promise;
		const first = { id: "job-a", company: "First", role: "Designer" };
		const next = { id: "job-b", company: "Second", role: "Writer" };
		const editor = render(frame("dock", { ...document, posting: first }));
		await waitFor(() => expect(replyBox()).toBeEnabled());
		send("For the first job");
		toggle();
		editor.rerender(frame("dock", { ...document, posting: next }));
		await act(async () => start.resolve());
		toggle();
		await waitFor(() => expect(replyBox()).toBeEnabled());
		expect(replyBox()).toHaveValue("For the first job");
		expect(api.stream).not.toHaveBeenCalled();
		send("For the second job");
		await waitFor(() => expect(api.stream).toHaveBeenCalledOnce());
		expect(api.stream.mock.calls[0]?.[0].context.applicationId).toBe(next.id);
	});
});

describe("document drafts across windows", () => {
	const subject = { document, applicationId: null, tab: undefined, onDorelPage: false };
	it("keeps an editor draft when another tab opens the window, but prefers newer mirrored text", async () => {
		const panel = render(view());
		fireEvent.change(await screen.findByRole("textbox", { name: "Message Dorel" }), { target: { value: "This tab" } });
		panel.unmount();
		const restored = render(view());
		await screen.findByDisplayValue("This tab");
		restored.unmount();
		sessionStorage.setItem(
			"career-window:account-1:input:resume:resume-1",
			JSON.stringify({
				owner: null,
				providerId: "provider-1",
				context: { document: true },
				text: "Newer",
				posting: null,
			}),
		);
		render(view());
		await screen.findByDisplayValue("Newer");
		expect(api.sent).toEqual([]);
	});
	it("waits for the popup attachment's thread despite a cached empty list", async () => {
		client.setQueryData(["threads", "list", ""], []);
		let release!: () => void;
		api.onList.mockReturnValue(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		api.threads = [row("attached")];
		sessionStorage.setItem(
			"career-window:account-1:input:resume:resume-1",
			JSON.stringify({
				owner: "attached",
				providerId: "provider-1",
				context: { document: true },
				text: "With file",
				posting: null,
			}),
		);
		const panel = render(view());
		await waitFor(() => expect(api.onList).toHaveBeenCalled());
		expect(screen.queryByText("Draft")).toBeNull();
		release();
		await screen.findByDisplayValue("With file");
		panel.unmount();
		render(view());
		await screen.findByDisplayValue("With file");
		expect(api.sent).toEqual([]);
	});
	it("cannot queue Job match for automatic delivery on dock or replace an earlier edit", async () => {
		const panel = render(view());
		fireEvent.change(await screen.findByRole("textbox", { name: "Message Dorel" }), { target: { value: "Keep mine" } });
		panel.unmount();
		useWindowStatus.setState({ away: true, subject });
		useEditorStore.getState().setAssistantOpen(false);
		try {
			openAssistantFrom({ ask: "Work in Rust" });
			expect(useEditorStore.getState().assistantPrompt).toBeNull();
			expect(useEditorStore.getState().assistantOpen).toBe(false);
		} finally {
			useWindowStatus.setState({ away: false, subject: null });
		}
		useEditorStore.getState().setAssistantOpen(true);
		const docked = render(view());
		await screen.findByText("Work in Rust");
		expect(replyBox()).toHaveValue("Keep mine");
		docked.unmount();
		render(view());
		await screen.findByText("Work in Rust");
		await screen.findByDisplayValue("Keep mine");
		expect(api.starts).not.toHaveBeenCalled();
		expect(api.sent).toEqual([]);
	});
	it("delivers a window handoff to its resume once, unsent", async () => {
		leaveRequest("account-1", document, "Translate this");
		const other = render(view({ ...document, id: "other" }));
		await screen.findByRole("textbox", { name: "Message Dorel" });
		expect(replyBox()).toHaveValue("");
		other.unmount();
		const panel = render(view());
		await screen.findByDisplayValue("Translate this");
		fireEvent.change(replyBox(), { target: { value: "" } });
		panel.unmount();
		render(view());
		await screen.findByRole("textbox", { name: "Message Dorel" });
		expect(replyBox()).toHaveValue("");
		expect(api.sent).toEqual([]);
	});

	it("holds a Job match request outside a replacement conversation even after a newer mirror", async () => {
		const key = "career-window:account-1:input:resume:resume-1";
		const input = { owner: "old", providerId: "provider-1", context: { document: true }, text: "", posting: null };
		sessionStorage.setItem(key, JSON.stringify(input));
		leaveRequest("account-1", document, "Original question", true);
		sessionStorage.setItem(key, JSON.stringify({ ...input, owner: "replacement" }));
		api.threads = [row("replacement")];
		render(view());
		await screen.findByText("Original question");
		expect(await screen.findByRole("textbox", { name: "Message Dorel" })).toHaveValue("");
		expect(api.sent).toEqual([]);
	});
});
