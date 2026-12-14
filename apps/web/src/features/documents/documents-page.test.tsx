import type { DocumentItemProps } from "./document-card";
// @vitest-environment happy-dom
import type { DocumentsSearch, DocumentsView } from "./documents-page";
import type { RouterOutput } from "@/libs/orpc/client";
import { act, fireEvent, render, screen, waitFor, cleanup, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { DocumentsPage } from "./documents-page";
import { DocumentLibraryProvider } from "./library-session";
import { noteDocumentOpened, rememberedDocumentsSearch } from "./split-memory";
import { useDialogStore } from "@/dialogs/store";
import { orpc } from "@/libs/orpc/client";

const requests = vi.hoisted(() => ({
	load: vi.fn(),
	trash: vi.fn(),
	restore: vi.fn(),
	purge: vi.fn(),
	navigate: vi.fn(),
	newLetter: vi.fn(),
	counts: vi.fn(async () => ({ resume: 0, letter: 19500, trash: 19500, archive: 0 })),
}));
vi.mock("@/libs/orpc/client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/libs/orpc/client")>();
	return {
		...actual,
		orpc: {
			documents: {
				page: {
					queryKey: actual.orpc.documents.page.queryKey,
					queryOptions: (options: Parameters<typeof actual.orpc.documents.page.queryKey>[0]) => ({
						queryKey: actual.orpc.documents.page.queryKey(options),
						queryFn: () => requests.load(options?.input),
					}),
				},
				counts: {
					queryOptions: () => ({
						queryKey: ["document-counts"],
						queryFn: () => requests.counts(),
					}),
				},
			},
		},
	};
});

vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children: React.ReactNode }) => <a href="/dashboard">{children}</a>,
	useNavigate: () => requests.navigate,
	useRouter: () => ({ subscribe: () => () => {} }),
}));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("@/components/layout/phone-header-actions", () => ({ PhoneHeaderActions: () => null }));
vi.mock("./use-start-document", () => ({
	IMPORT_ACCEPT: ".pdf,.docx,.json",
	useStartDocument: () => ({ newLetter: requests.newLetter, creating: false }),
}));
vi.mock("./document-actions", () => ({
	TagsDialog: () => null,
	LinkApplicationDialog: () => null,
	useBatchActions: () => ({ trash: requests.trash, restore: requests.restore, purge: requests.purge }),
}));
vi.mock("./document-card", () => ({
	DocumentSplitRow: ({ document, onPick }: { document: { name: string }; onPick: (how: "click") => void }) => (
		<li>
			<button type="button" data-split-row onClick={() => onPick("click")}>
				{document.name}
			</button>
		</li>
	),
	DocumentDetail: ({ document }: { document: { id: string; name: string } }) => (
		<div data-page={document.id}>{document.name}</div>
	),
	DocumentRow: ({ document, selected, onSelectedChange, disabled }: DocumentItemProps) => (
		<tr>
			<td>
				<input
					type="checkbox"
					aria-label={`Select ${document.name}`}
					checked={selected}
					disabled={disabled}
					onChange={(event) => onSelectedChange?.(event.target.checked)}
				/>
			</td>
			<td>
				<a href={`/builder/${document.id}`}>{document.name}</a>
			</td>
		</tr>
	),
	DocumentCard: ({ document, selected, onSelectedChange, disabled }: DocumentItemProps) => (
		<article>
			<input
				type="checkbox"
				aria-label={`Select ${document.name}`}
				checked={selected}
				disabled={disabled}
				onChange={(event) => onSelectedChange?.(event.target.checked)}
			/>
			{document.name}
		</article>
	),
}));
vi.mock("@/features/resume/builder/draft", () => ({ isEditableElementFocused: () => false }));
afterEach(cleanup);

type Page = RouterOutput["documents"]["page"];
function page(offset: number, total = 19500): Page {
	return {
		items: Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({
			id: `document-${offset + i}`,
			type: "letter",
			name: `Document ${offset + i}`,
			tags: [],
			isLocked: false,
			isPublic: false,
			hasPassword: false,
			slug: null,
			trashedAt: null,
			archivedAt: null,
			createdAt: new Date(),
			updatedAt: new Date(),
			editedAt: new Date(),
			recipient: null,
			application: null,
		})),
		total,
		counts: { resume: 0, letter: total },
		tags: [],
		hasPublic: false,
	};
}
function setup(
	view: DocumentsView | null = "list",
	cacheNext = true,
	initialQuery = "",
	pages: (offset: number) => Page = page,
) {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const input = {
		trashed: false,
		type: "all" as const,
		q: "",
		tags: [],
		sort: "edited" as const,
		public: false,
		limit: 100,
	};
	for (const offset of cacheNext ? [0, 100] : [0])
		client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, offset } }), pages(offset));
	function Library() {
		const [search, setSearch] = useState<DocumentsSearch>({
			type: "all",
			q: initialQuery,
			tags: [],
			sort: "edited",
			view: view ?? undefined,
		});
		return (
			<DocumentsPage search={search} onSearchChange={(patch) => setSearch((current) => ({ ...current, ...patch }))} />
		);
	}
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<DocumentLibraryProvider>
					<Library />
				</DocumentLibraryProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
	return { client, input };
}

it("bounds 19.5k documents to one page and replaces rows on Next", async () => {
	setup();
	// 100 documents and the header row.
	const role = "row";
	const count = 101;
	expect(screen.getAllByRole(role)).toHaveLength(count);
	expect(within(screen.getByRole("tab", { name: /Letters/ })).getByText("19,500")).toBeVisible();
	expect(screen.getByText("Document 0")).toBeVisible();
	expect(screen.queryByText("Document 100")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Next" }));
	await waitFor(() => expect(screen.getByText("Document 100")).toBeVisible());
	expect(screen.getAllByRole(role)).toHaveLength(count);
	expect(screen.queryByText("Document 0")).toBeNull();
	expect(screen.getByText("101–200 of 19,500")).toBeVisible();
});

it("search starts at page zero, preserves global filtered counts and clears page selection", async () => {
	const { client, input } = setup();
	fireEvent.click(screen.getByRole("button", { name: "Next" }));
	await waitFor(() => expect(screen.getByText("Document 100")).toBeVisible());
	fireEvent.click(screen.getByRole("checkbox", { name: "Select this page" }));
	expect(screen.getByText("100 selected")).toBeVisible();
	client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, q: "needle", offset: 0 } }), {
		...page(0, 1),
		items: page(0, 1).items.map((row) => ({ ...row, name: "needle" })),
	});
	fireEvent.change(screen.getByRole("searchbox", { name: "Filter documents" }), { target: { value: "needle" } });
	await waitFor(() => expect(screen.getByText("needle")).toBeVisible());
	expect(screen.getAllByRole("row")).toHaveLength(2);
	expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
	expect(screen.queryByText("100 selected")).toBeNull();
});

it.each(["list", "grid"] as const)("blocks retained-row callbacks while another page loads (%s)", async (view) => {
	let finish!: (value: Page) => void;
	requests.load.mockReset().mockReturnValue(
		new Promise<Page>((resolve) => {
			finish = resolve;
		}),
	);
	setup(view, false);
	fireEvent.click(screen.getByRole("button", { name: "Next" }));
	await waitFor(() => expect(requests.load).toHaveBeenCalledTimes(1));
	expect(screen.getByText("Document 0")).toBeVisible();
	expect(screen.getByRole("checkbox", { name: "Select Document 0" })).toBeDisabled();
	if (view === "list") fireEvent.click(screen.getByRole("checkbox", { name: "Select this page" }));
	fireEvent.click(screen.getByRole("checkbox", { name: "Select Document 0" }));
	expect(screen.queryByText("100 selected")).toBeNull();
	expect(screen.queryByText("1 selected")).toBeNull();
	await act(async () => {
		finish(page(100));
	});
	const current = await screen.findByRole("checkbox", { name: "Select Document 100" });
	expect(current).not.toBeDisabled();
	fireEvent.click(current);
	expect(screen.getByText("1 selected")).toBeVisible();
});

it("blocks raw-search debounce and failed-fetch actions while retaining controls and last-successful metadata", async () => {
	let fail!: (error: Error) => void;
	requests.load.mockReset().mockReturnValue(
		new Promise<Page>((_resolve, reject) => {
			fail = reject;
		}),
	);
	const { client, input } = setup();
	act(() =>
		client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, offset: 0 } }), {
			...page(0),
			tags: ["design"],
		}),
	);
	fireEvent.click(screen.getByRole("checkbox", { name: "Select Document 0" }));
	expect(screen.getByText("1 selected")).toBeVisible();
	const search = screen.getByRole("searchbox", { name: "Filter documents" });
	fireEvent.change(search, { target: { value: "new query" } });
	expect(screen.getByRole("checkbox", { name: "Select Document 0" })).toBeDisabled();
	fireEvent.click(screen.getByRole("checkbox", { name: "Select this page" }));
	expect(screen.queryByText("100 selected")).toBeNull();
	await waitFor(() => expect(requests.load).toHaveBeenCalledTimes(1));
	await act(async () => {
		fail(new Error("Network unavailable"));
	});
	expect(await screen.findByRole("alert")).toBeVisible();
	expect(search).toBeVisible();
	expect(search).toHaveValue("new query");
	expect(screen.getByRole("button", { name: "#design" })).toBeVisible();
	expect(within(screen.getByRole("tab", { name: /Letters/ })).getByText("19,500")).toBeVisible();
	expect(screen.getByText("Document 0")).toBeVisible();
	expect(screen.getByRole("checkbox", { name: "Select Document 0" })).toBeDisabled();
	requests.load.mockResolvedValue(page(0));
	fireEvent.change(search, { target: { value: "" } });
	await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	expect(screen.getByRole("checkbox", { name: "Select Document 0" })).not.toBeDisabled();
	expect(screen.queryByText("1 selected")).toBeNull();
});

it("bounds a URL search to the server's 500-character limit", async () => {
	requests.load.mockReset().mockResolvedValue(page(0));
	setup("list", true, "x".repeat(501));
	const search = screen.getByRole("searchbox", { name: "Filter documents" });
	expect(search).toHaveValue("x".repeat(500));
	await waitFor(() => expect(requests.load).toHaveBeenCalled());
	expect(requests.load.mock.calls.every(([input]) => input.q.length <= 500)).toBe(true);
});

it("retains rows, counts, tags and keyboard focus while the next page loads", async () => {
	let finish: ((value: Page) => void) | undefined;
	const response = new Promise<Page>((resolve) => {
		finish = resolve;
	});
	requests.load.mockReset().mockReturnValue(response);
	const { client, input } = setup("list", false);
	act(() => {
		client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, offset: 0 } }), {
			...page(0),
			tags: ["design"],
		});
	});
	const next = screen.getByRole("button", { name: "Next" });
	next.focus();
	fireEvent.click(next);
	await waitFor(() => expect(next).toHaveAttribute("aria-disabled", "true"));
	expect(next).toHaveFocus();
	expect(screen.getByText("Document 0")).toBeVisible();
	expect(within(screen.getByRole("tab", { name: /Letters/ })).getByText("19,500")).toBeVisible();
	expect(screen.getByRole("button", { name: "#design" })).toBeVisible();
	fireEvent.click(next);
	expect(requests.load).toHaveBeenCalledTimes(1);
	await act(async () => {
		finish?.(page(100));
	});
	expect(await screen.findByText("Document 100")).toBeVisible();
	expect(screen.queryByText("Document 0")).toBeNull();
	expect(next).toHaveFocus();
});

it("returns to the previous page after its last remaining row is removed", async () => {
	const { client, input } = setup();
	fireEvent.click(screen.getByRole("button", { name: "Next" }));
	await waitFor(() => expect(screen.getByText("Document 100")).toBeVisible());
	act(() => {
		client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, offset: 0 } }), page(0, 100));
		client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, offset: 100 } }), page(100, 100));
	});
	await waitFor(() => expect(screen.getByText("Document 0")).toBeVisible());
	expect(screen.getAllByRole("row")).toHaveLength(101);
	expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
});

it("opens the top match with Enter, even before the typed search returns, then ↓ and Esc work from the field", async () => {
	let finish!: (value: Page) => void;
	requests.navigate.mockReset();
	requests.load.mockReset().mockReturnValue(
		new Promise<Page>((resolve) => {
			finish = resolve;
		}),
	);
	setup();
	const search = screen.getByRole("searchbox", { name: "Filter documents" });
	search.focus();
	fireEvent.change(search, { target: { value: "riot" } });
	// An IME confirming its conversion and modified Enter keep their own meaning.
	fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });
	fireEvent.keyDown(search, { key: "Enter", metaKey: true });
	expect(requests.load).not.toHaveBeenCalled();
	// Enter skips the typing delay and waits for the result instead of opening a stale row.
	fireEvent.keyDown(search, { key: "Enter" });
	await waitFor(() => expect(requests.load).toHaveBeenCalledWith(expect.objectContaining({ q: "riot", offset: 0 })));
	expect(requests.navigate).not.toHaveBeenCalled();
	await act(async () => {
		finish({ ...page(0, 1), items: page(0, 1).items.map((row) => ({ ...row, id: "riot", name: "Riot — Gameplay" })) });
	});
	await waitFor(() =>
		expect(requests.navigate).toHaveBeenCalledWith({
			to: "/builder/letter/$coverLetterId",
			params: { coverLetterId: "riot" },
		}),
	);
	expect(requests.navigate).toHaveBeenCalledOnce();

	fireEvent.keyDown(search, { key: "ArrowDown" });
	expect(screen.getByRole("link", { name: "Riot — Gameplay" })).toHaveFocus();
	search.focus();
	fireEvent.keyDown(search, { key: "Escape" });
	expect(search).toHaveValue("");
	expect(search).toHaveFocus();
	fireEvent.keyDown(search, { key: "Escape" });
	expect(search).not.toHaveFocus();
	expect(requests.navigate).toHaveBeenCalledOnce();
});

it("does not carry queued navigation into a replacement query client", async () => {
	let finish!: (value: Page) => void;
	requests.navigate.mockReset();
	requests.load.mockReset().mockReturnValue(
		new Promise<Page>((resolve) => {
			finish = resolve;
		}),
	);
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const first = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const second = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const tree = (client: QueryClient) => (
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<DocumentLibraryProvider>
					<DocumentsPage
						search={{ type: "all", q: "Shared", tags: [], sort: "edited", view: "list" }}
						onSearchChange={vi.fn()}
					/>
				</DocumentLibraryProvider>
			</QueryClientProvider>
		</I18nProvider>
	);
	const view = render(tree(first));
	await waitFor(() => expect(requests.load).toHaveBeenCalled());
	fireEvent.keyDown(screen.getByRole("searchbox", { name: "Filter documents" }), { key: "Enter" });
	view.rerender(tree(second));
	await act(async () => finish(page(0, 1)));
	await screen.findByText("Document 0");
	expect(requests.navigate).not.toHaveBeenCalled();
	view.unmount();
	first.clear();
	second.clear();
});

it.each(["empty", "error"])(
	"a completed %s request cannot lend its Enter to later same-request data",
	async (completion) => {
		let finish!: (value: Page) => void;
		let fail!: (error: Error) => void;
		requests.navigate.mockReset();
		requests.load.mockReset().mockReturnValue(
			new Promise<Page>((resolve, reject) => {
				finish = resolve;
				fail = reject;
			}),
		);
		const { client, input } = setup("list", false, "Shared");
		await waitFor(() => expect(requests.load).toHaveBeenCalled());
		const search = screen.getByRole("searchbox", { name: "Filter documents" });
		fireEvent.keyDown(search, { key: "Enter" });
		await act(async () => {
			if (completion === "empty") finish(page(0, 0));
			else fail(new Error("Owned search failure"));
		});
		if (completion === "error") {
			await screen.findByRole("alert");
			fireEvent.keyDown(search, { key: "Enter" });
		} else await screen.findByText("Nothing matches “Shared”");
		act(() =>
			client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, q: "Shared", offset: 0 } }), page(0, 1)),
		);
		await screen.findByText("Document 0");
		expect(requests.navigate).not.toHaveBeenCalled();
	},
);
it("an empty Letters tab offers to make one instead of clearing filters", async () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const input = {
		trashed: false,
		type: "letter" as const,
		q: "",
		tags: [],
		sort: "edited" as const,
		public: false,
		limit: 100,
		offset: 0,
	};
	client.setQueryData(orpc.documents.page.queryKey({ input }), {
		items: [],
		total: 0,
		counts: { resume: 3, letter: 0 },
		tags: [],
		hasPublic: false,
	});
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<DocumentLibraryProvider>
					<DocumentsPage
						search={{ type: "letter", q: "", tags: [], sort: "edited", view: "grid" }}
						onSearchChange={vi.fn()}
					/>
				</DocumentLibraryProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);

	expect(await screen.findByRole("heading", { name: "No cover letters yet" })).toBeVisible();
	expect(screen.queryByText("Nothing matches these filters")).toBeNull();
	expect(screen.queryByRole("button", { name: "Clear search and filters" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "New cover letter" }));
	expect(requests.newLetter).toHaveBeenCalledOnce();
});

it("first run's Choose a file opens the file picker, then imports the chosen file", async () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const input = {
		trashed: false,
		type: "all" as const,
		q: "",
		tags: [],
		sort: "edited" as const,
		public: false,
		limit: 100,
		offset: 0,
	};
	const empty = { items: [], total: 0, counts: { resume: 0, letter: 0 }, tags: [], hasPublic: false };
	client.setQueryData(orpc.documents.page.queryKey({ input }), empty);
	client.setQueryData(orpc.documents.counts.queryOptions().queryKey, { resume: 0, letter: 0, trash: 0, archive: 0 });
	const pick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<DocumentLibraryProvider>
					<DocumentsPage
						search={{ type: "all", q: "", tags: [], sort: "edited", view: "grid" }}
						onSearchChange={vi.fn()}
					/>
				</DocumentLibraryProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);

	fireEvent.click(await screen.findByRole("button", { name: "Choose a file" }));
	expect(pick).toHaveBeenCalledOnce();
	expect(useDialogStore.getState().open).toBe(false);

	const file = new File(["{}"], "resume.json", { type: "application/json" });
	fireEvent.change(screen.getByLabelText("Choose a file to import"), { target: { files: [file] } });
	expect(useDialogStore.getState().activeDialog).toEqual({ type: "document.new", data: { file } });
	pick.mockRestore();
	act(() => useDialogStore.getState().closeDialog());
});

it.each([0, 1])("recovers the correct empty state after a failed counts request (trash=%i)", async (trash) => {
	requests.load.mockReset().mockResolvedValue(page(0, 0));
	requests.counts
		.mockRejectedValueOnce(new Error("Counts unavailable"))
		.mockResolvedValueOnce({ resume: 0, letter: 0, trash, archive: 0 });
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const input = {
		trashed: false,
		type: "all" as const,
		q: "",
		tags: [],
		sort: "edited" as const,
		public: false,
		limit: 100,
		offset: 0,
	};
	client.setQueryData(orpc.documents.page.queryKey({ input }), page(0, 0));
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<DocumentLibraryProvider>
					<DocumentsPage
						search={{ type: "all", q: "", tags: [], sort: "edited", view: "grid" }}
						onSearchChange={vi.fn()}
					/>
				</DocumentLibraryProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
	expect(await screen.findByRole("alert")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	if (trash === 0) expect(await screen.findByRole("button", { name: "Choose a file" })).toBeVisible();
	else {
		expect(await screen.findByRole("heading", { name: "No documents" })).toBeVisible();
		expect(await screen.findByText("Trash has 1 document.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Choose a file" })).toBeNull();
	}
});

it.each(["list", "grid"] as const)(
	"lists every document in %s view with no job headings, a closed job's included",
	async (view) => {
		i18n.loadAndActivate({ locale: "en-US", messages: {} });
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
		const input = {
			trashed: false,
			type: "all" as const,
			q: "",
			tags: [],
			sort: "edited" as const,
			public: false,
			limit: 100,
			offset: 0,
		};
		const base = page(0, 1).items[0];
		if (!base) throw new Error("missing document fixture");
		const document = (
			id: string,
			type: "resume" | "letter",
			application: { id: string; company: string; role: string; status: "applied" | "closed" } | null,
		) => ({
			...base,
			id,
			type,
			name: `${application?.company ?? "Loose"} ${type}`,
			application,
		});
		client.setQueryData(orpc.documents.page.queryKey({ input }), {
			...page(0, 4),
			items: [
				document("open-resume", "resume", { id: "open", company: "Open Co", role: "Engineer", status: "applied" }),
				document("closed-resume", "resume", { id: "closed", company: "Closed Co", role: "Designer", status: "closed" }),
				document("loose-letter", "letter", null),
				document("open-letter", "letter", { id: "open", company: "Open Co", role: "Engineer", status: "applied" }),
				document("closed-letter", "letter", { id: "closed", company: "Closed Co", role: "Designer", status: "closed" }),
			],
			total: 5,
		});
		render(
			<I18nProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<DocumentLibraryProvider>
						<DocumentsPage search={{ type: "all", q: "", tags: [], sort: "edited", view }} onSearchChange={vi.fn()} />
					</DocumentLibraryProvider>
				</QueryClientProvider>
			</I18nProvider>,
		);

		// The redesign dropped the job headings: each card and row names its own job, so nothing is folded away.
		for (const name of ["Open Co resume", "Open Co letter", "Closed Co resume", "Closed Co letter", "Loose letter"])
			expect(await screen.findByText(name)).toBeVisible();
		// The job is a filter chip now, not a disclosure.
		expect(screen.getByRole("button", { name: "For Closed Co" })).not.toHaveAttribute("aria-expanded");

		// Selecting everything covers the whole page.
		if (view === "list") fireEvent.click(screen.getByRole("checkbox", { name: "Select this page" }));
		else {
			fireEvent.click(screen.getByRole("checkbox", { name: "Select Open Co resume" }));
			fireEvent.click(screen.getByRole("button", { name: "Select all 5" }));
		}
		for (const name of ["Open Co resume", "Open Co letter", "Closed Co resume", "Closed Co letter", "Loose letter"])
			expect(screen.getByRole("checkbox", { name: `Select ${name}` })).toBeChecked();
		expect(screen.getByText("5 selected")).toBeVisible();
	},
);

describe("Split", () => {
	let room = 1200;
	const shownPage = () => document.querySelector<HTMLElement>("[data-page]")?.dataset.page ?? null;
	const reload = () => {
		cleanup();
		return setup(null);
	};
	beforeEach(() => {
		room = 1200;
		requests.load.mockReset().mockResolvedValue(page(0));
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
			return this.dataset.design === "split" || this.hasAttribute("data-split-room") ? room : 0;
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		localStorage.clear();
		sessionStorage.clear();
	});

	it("is the wide-screen default only while no view is stored on this device", () => {
		setup(null);
		expect(screen.getByRole("radio", { name: "Split" })).toBeChecked();
		expect(shownPage()).toBe("document-0");
		localStorage.setItem("documents-view", "grid");
		reload();
		expect(screen.getByRole("radio", { name: "Grid" })).toBeChecked();
		expect(shownPage()).toBeNull();
	});

	// Every way the page picks its view: each width, with nothing saved, each saved choice, and an address's own view.
	const PHONE = 358;
	const TABLET = 672;
	const DESKTOP = 1200;
	const phone = () =>
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: false,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		}));
	const checkedView = () =>
		(["Grid", "List", "Split"] as const).find(
			(name) => screen.getByRole("radio", { name }).getAttribute("aria-checked") === "true",
		);
	it.each<[string, number, DocumentsView | null, DocumentsView | null, "Grid" | "List" | "Split"]>([
		["a desktop with nothing saved", DESKTOP, null, null, "Split"],
		["a desktop with Grid saved", DESKTOP, "grid", null, "Grid"],
		["a desktop with Rows saved", DESKTOP, "list", null, "List"],
		["a desktop with Split saved", DESKTOP, "split", null, "Split"],
		["a tablet with nothing saved (both panes don't fit)", TABLET, null, null, "Grid"],
		["a tablet with Rows saved", TABLET, "list", null, "List"],
		["a tablet with Split saved", TABLET, "split", null, "Split"],
		["a phone with nothing saved", PHONE, null, null, "List"],
		["a phone with Grid saved", PHONE, "grid", null, "Grid"],
		["a phone with Split saved", PHONE, "split", null, "Split"],
		["an address naming Split over a saved Grid", DESKTOP, "grid", "split", "Split"],
		["an address naming Split on a phone with nothing saved", PHONE, null, "split", "Split"],
		["an address naming Rows over a saved Split", DESKTOP, "split", "list", "List"],
		["an address naming Grid on a tablet", TABLET, null, "grid", "Grid"],
	])("opens %s in the right view", (_, width, saved, address, expected) => {
		room = width;
		if (width === PHONE) phone();
		if (saved) localStorage.setItem("documents-view", saved);
		setup(address);
		expect(checkedView()).toBe(expected);
		// Choosing a view from the address never saves it.
		expect(localStorage.getItem("documents-view")).toBe(saved);
	});

	it("counts the room the rail gives back beside a full sidebar, unless the account keeps navigation expanded", () => {
		// A 1100 px window: 772 px beside the 248 px sidebar, 956 px beside the rail Split brings.
		room = 772;
		// The shell sets --app-sidebar; happy-dom doesn't pass custom properties down, so the page reads it here.
		const real = window.getComputedStyle.bind(window);
		vi.spyOn(window, "getComputedStyle").mockImplementation(
			(element) =>
				new Proxy(real(element), {
					get: (style, property) =>
						property === "getPropertyValue"
							? (name: string) => (name === "--app-sidebar" ? "248px" : style.getPropertyValue(name))
							: Reflect.get(style, property, style),
				}),
		);
		setup(null);
		expect(screen.getByRole("radio", { name: "Split" })).toBeChecked();
		localStorage.setItem("navigation:", "expanded");
		reload();
		// No room for both panes beside the expanded sidebar: the default from before Split.
		expect(screen.getByRole("radio", { name: "Grid" })).toBeChecked();
	});

	it("keeps an explicit Grid or Rows choice after a reload, and an address's view wins", () => {
		setup(null);
		fireEvent.click(screen.getByRole("radio", { name: "List" }));
		reload();
		expect(screen.getByRole("radio", { name: "List" })).toBeChecked();
		expect(screen.getAllByRole("row")).toHaveLength(101);
		fireEvent.click(screen.getByRole("radio", { name: "Grid" }));
		reload();
		expect(screen.getByRole("radio", { name: "Grid" })).toBeChecked();
		fireEvent.click(screen.getByRole("radio", { name: "Split" }));
		reload();
		expect(shownPage()).toBe("document-0");
		cleanup();
		setup("list");
		expect(screen.getByRole("radio", { name: "List" })).toBeChecked();
	});

	it("brings a phone back from the editor to Split, its search and the open preview, with nothing saved", async () => {
		room = PHONE;
		phone();
		// Opened from a link: ?view=split&q=a.
		setup("split", true, "a");
		fireEvent.click(await screen.findByRole("button", { name: "Document 2" }));
		expect(shownPage()).toBe("document-2");
		// Open editor, then the editor's Back to documents, whose address carries nothing.
		cleanup();
		const back = rememberedDocumentsSearch("");
		expect(back).toMatchObject({ q: "a", view: "split" });
		expect(localStorage.getItem("documents-view")).toBeNull();
		setup(back?.view ?? null, true, back?.q ?? "");
		expect(checkedView()).toBe("Split");
		expect(screen.getByRole("searchbox", { name: "Filter documents" })).toHaveValue("a");
		await waitFor(() => expect(shownPage()).toBe("document-2"));
		expect(document.querySelector<HTMLElement>('section[aria-label="Documents"]')?.hidden).toBe(true);
	});

	// Back from the editor to a later page: the document opened was edited (it moved to the top of page 1 under Last
	// edited, the count unchanged) or trashed (the count one fewer).
	const after = (change: "edited" | "trashed") => (offset: number) => {
		const total = change === "trashed" ? 19499 : 19500;
		const all = [...page(0).items, ...page(100).items];
		const opened = all.find((item) => item.id === "document-142");
		const rest = all.filter((item) => item !== opened);
		const order = change === "edited" && opened ? [opened, ...rest] : rest;
		return { ...page(offset), total, counts: { resume: 0, letter: total }, items: order.slice(offset, offset + 100) };
	};
	it.each([
		["edited, it moved to page 1: the first page, with it selected", "edited", "1–100 of 19,500", "document-142"],
		["trashed: the same page, with the row after it selected", "trashed", "101–200 of 19,499", "document-143"],
	] as const)(
		"comes back from the editor to a later page when the document opened was %s",
		async (_, change, range, shown) => {
			setup(null);
			fireEvent.click(screen.getByRole("button", { name: "Next" }));
			await waitFor(() => expect(shownPage()).toBe("document-100"));
			fireEvent.click(screen.getByRole("button", { name: "Document 142" }));
			cleanup();
			noteDocumentOpened("", "document-142");
			setup(null, true, "", after(change));
			await waitFor(() => expect(shownPage()).toBe(shown));
			expect(screen.getByText(range)).toBeVisible();
		},
	);

	it("keeps Rows as a phone's default and offers Split in its view sheet", async () => {
		room = 358;
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: false,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		}));
		setup(null);
		expect(screen.getAllByRole("row")).toHaveLength(101);
		fireEvent.click(screen.getByRole("button", { name: "Sort, view and filters" }));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Split" }));
		await waitFor(() => expect(screen.queryAllByRole("row")).toHaveLength(0));
		expect(screen.getByRole("button", { name: "Document 0" })).toBeVisible();
	});

	it("comes back from the editor on the page of results and the document it left", async () => {
		setup(null);
		fireEvent.click(screen.getByRole("button", { name: "Next" }));
		await waitFor(() => expect(shownPage()).toBe("document-100"));
		fireEvent.click(screen.getByRole("button", { name: "Document 142" }));
		expect(shownPage()).toBe("document-142");
		reload();
		expect(screen.getByText("101–200 of 19,500")).toBeVisible();
		expect(shownPage()).toBe("document-142");
	});

	it("leaves no page in sight when nothing matches or the library is empty", async () => {
		const { client, input } = setup(null);
		expect(shownPage()).toBe("document-0");
		client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, q: "zzz", offset: 0 } }), page(0, 0));
		fireEvent.change(screen.getByRole("searchbox", { name: "Filter documents" }), { target: { value: "zzz" } });
		expect(await screen.findByText("Nothing matches “zzz”")).toBeVisible();
		expect(shownPage()).toBeNull();
		fireEvent.change(screen.getByRole("searchbox", { name: "Filter documents" }), { target: { value: "" } });
		await waitFor(() => expect(shownPage()).toBe("document-0"));
		act(() =>
			client.setQueryData(orpc.documents.page.queryKey({ input: { ...input, offset: 0 } }), {
				...page(0, 0),
				counts: { resume: 0, letter: 0 },
			}),
		);
		expect(await screen.findByText("No documents")).toBeVisible();
		expect(shownPage()).toBeNull();
	});
});

it("forgets Split's place in this tab once another view is chosen", () => {
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split" || this.hasAttribute("data-split-room") ? 1200 : 0;
	});
	setup(null);
	fireEvent.click(screen.getByRole("button", { name: "Document 3" }));
	expect(sessionStorage.getItem("documents-split:")).toContain("letter:document-3");
	fireEvent.click(screen.getByRole("radio", { name: "Grid" }));
	expect(sessionStorage.getItem("documents-split:")).toBeNull();
	vi.restoreAllMocks();
	localStorage.clear();
});

it("marks Documents as a Split screen only while Split shows, so desktop navigation starts as the rail", async () => {
	const { useSplitScreen } = await import("@/components/layout/navigation");
	setup("split");
	expect(useSplitScreen.getState().active).toBe(true);
	fireEvent.click(screen.getByRole("radio", { name: "Grid" }));
	expect(useSplitScreen.getState().active).toBe(false);
	localStorage.clear();
	sessionStorage.clear();
});
