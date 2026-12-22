// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

type Row = {
	id: string;
	scope: "career" | "application" | "document";
	workingResumeId: string | null;
	coverLetterId: string | null;
	applicationId: string | null;
	archivedAt: Date | null;
	review?: boolean;
};

const api = vi.hoisted(() => ({
	threads: [] as Row[],
	/** Conversations past the list's first page. */
	older: [] as Row[],
	navigate: vi.fn(),
	read: vi.fn(),
}));

vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		agent: {
			threads: {
				list: {
					key: () => ["threads", "list"],
					queryOptions: ({ input }: { input?: { id: string } } = {}) => ({
						queryKey: ["threads", "list", ...(input ? [input.id] : [])],
						queryFn: async () => {
							await api.read(input?.id ?? "first");
							const rows = input ? [...api.threads, ...api.older].filter(({ id }) => id === input.id) : api.threads;
							return rows.map((row) => ({ ...row }));
						},
					}),
				},
			},
		},
	},
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => api.navigate }));

const { useAssistantInUrl } = await import("./use-assistant-url");
const { useEditorStore } = await import("@/features/resume/editor/store");
const { useDorelPanel } = await import("@/features/dorel/store");

const row = (id: string, extra: Partial<Row> = {}): Row => ({
	id,
	scope: "document",
	workingResumeId: "resume-1",
	coverLetterId: null,
	applicationId: null,
	archivedAt: null,
	...extra,
});

const resume = { kind: "resume", id: "resume-1" } as const;

let client: QueryClient;
/** The editor's address: what the hook reads, and what it writes back. */
let address: { assistant?: string | undefined; ask?: string | undefined };

/** The editor's address in state, as the router keeps it: the hook reads it and writes patches back. */
function useEditorAddress(initial: typeof address) {
	const [search, setSearch] = useState(initial);
	const patch = useCallback((next: typeof address) => setSearch((current) => ({ ...current, ...next })), []);
	useAssistantInUrl(resume, search, patch);
	useEffect(() => {
		address = search;
	});
}

function mount(initial: typeof address) {
	address = { ...initial };
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return renderHook(() => useEditorAddress(initial), { wrapper });
}

beforeEach(() => {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	api.threads = [row("live"), row("chat", { scope: "career", workingResumeId: null })];
	api.older = [];
	api.navigate.mockClear();
	api.read.mockReset();
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	sessionStorage.clear();
	useEditorStore.getState().reset();
	useDorelPanel.setState({ open: false, tab: "conversations", conversation: null, selected: null, focus: false });
});
afterEach(() => client.clear());

const panel = () => {
	const { assistantOpen, assistantTab } = useEditorStore.getState();
	return { open: assistantOpen, tab: assistantTab };
};

describe("?assistant= in the editor", () => {
	it("opens This resume for new, and names its conversation once it has one", async () => {
		mount({ assistant: "new" });
		expect(panel()).toEqual({ open: true, tab: "document" });
		await waitFor(() => expect(address.assistant).toBe("live"));
	});

	it("opens This resume for the resume's live conversation", async () => {
		mount({ assistant: "live" });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "document" }));
		expect(address.assistant).toBe("live");
	});

	it("opens a chat under Conversations, with that chat open there", async () => {
		mount({ assistant: "chat" });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "conversations" }));
		expect(useDorelPanel.getState().conversation).toBe("chat");
		await waitFor(() => expect(address.assistant).toBe("conversations"));
	});

	it("opens an archived conversation of this resume under Conversations, never on This resume", async () => {
		api.threads.push(row("archived", { archivedAt: new Date("2026-12-16T18:00:00Z") }));
		mount({ assistant: "archived" });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "conversations" }));
		expect(useDorelPanel.getState().conversation).toBe("archived");
	});

	it("sends another document's conversation to its own editor, leaving this one's panel closed", async () => {
		api.threads.push(row("other", { workingResumeId: "resume-2" }));
		mount({ assistant: "other" });
		await waitFor(() =>
			expect(api.navigate).toHaveBeenCalledWith({
				to: "/agent/$threadId",
				params: { threadId: "other" },
				replace: true,
			}),
		);
		expect(panel().open).toBe(false);
		// The list also notifies the editor while the destination loader is still on its way.
		act(() => useEditorStore.setState({ assistantTab: "conversations" }));
		expect(address.assistant).toBe("other");
	});

	it("opens This resume for an id that isn't one of the account's", async () => {
		mount({ assistant: "someone-elses" });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "document" }));
		await waitFor(() => expect(address.assistant).toBe("live"));
	});

	it("opens this resume's conversation however old it is, by its ID", async () => {
		api.older = [row("years-old", { archivedAt: new Date("2024-12-16T18:00:00Z") })];
		mount({ assistant: "years-old" });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "conversations" }));
		expect(useDorelPanel.getState().conversation).toBe("years-old");
		// The open panel then reads its list as usual.
		expect(api.read.mock.calls.slice(0, 2)).toEqual([["first"], ["years-old"]]);
	});

	it("leaves the address and the panel alone when that lookup fails", async () => {
		api.read.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
		mount({ assistant: "years-old" });
		await waitFor(() => expect(client.getQueryState(["threads", "list", "years-old"])?.status).toBe("error"));
		expect(address.assistant).toBe("years-old");
		expect(panel().open).toBe(false);
	});

	it("puts ?ask= in This resume's reply box, unsent, and leaves the address", async () => {
		mount({ ask: "Add Kubernetes" });
		expect(panel()).toEqual({ open: true, tab: "document" });
		expect(useEditorStore.getState().assistantDraft?.text).toBe("Add Kubernetes");
		expect(useEditorStore.getState().assistantPrompt).toBeNull();
		await waitFor(() => expect(address).toEqual({ assistant: "live", ask: undefined }));
	});

	it("opens prepare on This resume with the application's suggestions", () => {
		mount({ assistant: "prepare" });
		expect(panel()).toEqual({ open: true, tab: "document" });
		expect(useEditorStore.getState().assistantSuggestions).toBe("prepare");
	});

	it("keeps the view through a reload: the tab in the address, the open conversation for the browser tab", async () => {
		const first = mount({});
		act(() => {
			useEditorStore.getState().setAssistantOpen(true, false, "conversations");
			useDorelPanel.setState({ conversation: "chat" });
		});
		await waitFor(() => expect(address.assistant).toBe("conversations"));
		first.unmount();

		// The reload: the editor starts over, the browser tab keeps the panel's store.
		useEditorStore.getState().reset();
		client.clear();
		mount({ assistant: address.assistant });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "conversations" }));
		expect(useDorelPanel.getState().conversation).toBe("chat");
	});

	it("keeps This resume through a reload, and leaves the address when the panel closes", async () => {
		const first = mount({});
		act(() => useEditorStore.getState().setAssistantOpen(true));
		await waitFor(() => expect(address.assistant).toBe("live"));
		first.unmount();
		useEditorStore.getState().reset();
		mount({ assistant: address.assistant });
		await waitFor(() => expect(panel()).toEqual({ open: true, tab: "document" }));
		act(() => useEditorStore.getState().setAssistantOpen(false));
		await waitFor(() => expect(address.assistant).toBeUndefined());
	});

	it("says the panel again when a navigation dropped it while open, as a hand-off to this same resume does", async () => {
		mount({});
		act(() => useEditorStore.getState().setAssistantOpen(true));
		await waitFor(() => expect(address.assistant).toBe("live"));
		const { rerender } = mount({});
		rerender();
		await waitFor(() => expect(address.assistant).toBe("live"));
		expect(panel()).toEqual({ open: true, tab: "document" });
	});
});

describe("named links with a fresh-looking cache", () => {
	beforeEach(() => {
		client.setDefaultOptions({ queries: { staleTime: 60_000, retry: false } });
		client.setQueryData(["threads", "list"], [row("old")]);
	});
	it.each([false, true])("follows a move even when the panel was open (%s)", async (open) => {
		if (open) useEditorStore.getState().setAssistantOpen(true);
		api.threads = [row("old", { workingResumeId: "copy" }), row("next")];
		mount({ assistant: "old" });
		await waitFor(() =>
			expect(api.navigate).toHaveBeenCalledWith({ to: "/agent/$threadId", params: { threadId: "old" }, replace: true }),
		);
		expect(address.assistant).toBe("old");
		expect(api.navigate).toHaveBeenCalledTimes(1);
	});
	it("confirms a missing Prepare review once before falling back to This resume", async () => {
		api.read
			.mockResolvedValueOnce(undefined)
			.mockImplementationOnce(() => api.threads.push(row("review", { review: true })));
		mount({ assistant: "review" });
		await waitFor(() => expect(address.assistant).toBe("conversations"));
		expect(useDorelPanel.getState().conversation).toBe("review");
		expect(api.read).toHaveBeenCalledTimes(2);
	});
	it("opens the archived thread instead of the replacement", async () => {
		api.threads = [row("old", { archivedAt: new Date() }), row("next")];
		mount({ assistant: "old" });
		await waitFor(() => expect(address.assistant).toBe("conversations"));
		expect(useDorelPanel.getState().conversation).toBe("old");
		expect(api.read).toHaveBeenCalledTimes(1);
	});
	it("does not overwrite a link while the fresh read is pending or fails", async () => {
		let fail = (_error: Error) => {};
		const check = new Promise<void>((_, reject) => {
			fail = reject;
		});
		api.read.mockReturnValueOnce(check);
		mount({ assistant: "old" });
		await waitFor(() => expect(api.read).toHaveBeenCalledOnce());
		act(() => client.setQueryData(["threads", "list"], [row("new")]));
		await act(async () => fail(new Error("offline")));
		await waitFor(() => expect(client.getQueryState(["threads", "list"])?.status).toBe("error"));
		expect(address.assistant).toBe("old");
		expect(panel().open).toBe(false);
	});
	it("does not route an address the panel wrote itself", async () => {
		mount({});
		act(() => useEditorStore.getState().setAssistantOpen(true));
		await waitFor(() => expect(address.assistant).toBe("old"));
		expect(api.read).not.toHaveBeenCalled();
		act(() => useEditorStore.getState().setAssistantOpen(false));
		await waitFor(() => expect(address.assistant).toBeUndefined());
	});
});
