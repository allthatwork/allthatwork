import type { DocumentSummary } from "./filter";
// @vitest-environment happy-dom
import type { ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";
import { DocumentsSplit } from "./documents-split";
import { useNewDocumentsStore } from "./new-documents";
import { noteDocumentOpened, readDocumentsSplit, rememberedDocumentsSearch } from "./split-memory";

const mocks = vi.hoisted(() => ({
	width: 1200,
	account: "account-1" as string | null,
	retry: vi.fn(),
	rename: vi.fn(),
}));
vi.mock("@/libs/auth/account-scope", () => ({ getAccountId: () => mocks.account }));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to, params, ...props }: ComponentProps<"a"> & { to: string; params: Record<string, string> }) => (
		<a href={to.replace(/\$(\w+)/, (_, name: string) => params[name] ?? "")} {...props}>
			{children}
		</a>
	),
	useNavigate: () => vi.fn(),
	useRouteContext: () => ({ session: { user: { timezone: "UTC" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		coverLetters: {
			getById: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ["letter", input.id],
					queryFn: async () => ({ greeting: null, content: "" }),
				}),
			},
		},
	},
}));
// The options menu as it is while open: its items, inside role="menu".
vi.mock("./document-actions", () => ({
	DocumentMenuContent: ({ onRename }: { onRename: () => void }) => (
		<div role="menu">
			<button type="button" onClick={onRename}>
				Rename
			</button>
		</div>
	),
	useDocumentActions: () => ({ rename: mocks.rename }),
}));
vi.mock("@/libs/error-message", () => ({ toastError: vi.fn() }));
vi.mock("./document-status", () => ({ DocumentStatusBadge: () => null, useDocumentSentAt: () => null }));
// The page itself is the thumbnail renderer's (tested beside it): here, whose page it is.
vi.mock("./resume-thumbnail", () => ({
	ResumeThumbnail: ({
		resume,
		unavailable,
	}: {
		resume: { id: string };
		unavailable?: (retry: () => void) => React.ReactNode;
	}) => (resume.id === "broken" ? unavailable?.(mocks.retry) : <div data-page={resume.id} />),
}));

beforeEach(() => {
	mocks.width = 1200;
	mocks.account = "account-1";
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split" ? mocks.width : 0;
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	sessionStorage.clear();
	localStorage.clear();
});

const doc = (type: "resume" | "letter", id: string, name: string, company?: string): DocumentSummary =>
	({
		type,
		id,
		name,
		tags: [],
		isLocked: false,
		isPublic: false,
		hasPassword: false,
		slug: null,
		trashedAt: null,
		archivedAt: null,
		createdAt: new Date("2026-12-01T00:00:00.000Z"),
		updatedAt: new Date("2026-12-01T00:00:00.000Z"),
		editedAt: new Date("2026-12-01T00:00:00.000Z"),
		recipient: null,
		application: company ? { id: `app-${id}`, company, status: "applied" } : null,
	}) as DocumentSummary;

const NORTHSTAR = doc("resume", "r1", "Northstar resume", "Northstar");
const BLOOM = doc("letter", "l1", "Bloom letter", "Bloom");
const PLATFORM = doc("resume", "r2", "Platform resume");
// A letter sharing a resume's id: selection goes by type and id.
const TWIN = doc("letter", "r1", "Twin letter");
const ALL = [NORTHSTAR, BLOOM, PLATFORM];
const FILTERS = '["all","",[],false,"edited"]';

function mount(props: Partial<ComponentProps<typeof DocumentsSplit>> = {}) {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const containerRef = createRef<HTMLDivElement>();
	const element = (more: Partial<ComponentProps<typeof DocumentsSplit>> = {}) => (
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<DocumentsSplit
					accountId="account-1"
					documents={ALL}
					current
					filterKey={FILTERS}
					offset={0}
					total={ALL.length}
					onOffsetChange={vi.fn()}
					filtered={false}
					onClearFilters={vi.fn()}
					containerRef={containerRef}
					onTags={vi.fn()}
					onLink={vi.fn()}
					{...props}
					{...more}
				/>
			</I18nProvider>
		</QueryClientProvider>
	);
	const view = render(element());
	return { ...view, update: (more: Partial<ComponentProps<typeof DocumentsSplit>>) => view.rerender(element(more)) };
}

const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
/** What the preview shows: its title, the page it draws and where Open editor goes. */
const preview = () => ({
	title: document.querySelector("[data-split-detail]:not([hidden]) [data-detail-heading]")?.textContent ?? null,
	page: document.querySelector<HTMLElement>("[data-split-detail]:not([hidden]) [data-page]")?.dataset.page ?? null,
	editor: screen.queryByRole("link", { name: "Open editor" })?.getAttribute("href") ?? null,
	loading: document.querySelector("[aria-busy='true'] [data-slot='skeleton']") !== null,
	options: screen.queryByRole("button", { name: /^Options for/ }) !== null,
});
const listPane = () => document.querySelector<HTMLElement>('section[aria-label="Documents"]') as HTMLElement;
const kept = () => JSON.parse(sessionStorage.getItem("documents-split:account-1") ?? "null");

it("selects the first document on wide screens, and the title, page and editor follow each switch", () => {
	mount();
	expect(row("Northstar resume").getAttribute("aria-current")).toBe("true");
	expect(preview()).toMatchObject({ title: "Northstar resume", page: "r1", editor: "/builder/r1" });

	// Rapid switches between a resume and a letter: the preview is always the last one chosen.
	fireEvent.click(row("Bloom letter"));
	fireEvent.click(row("Platform resume"));
	fireEvent.click(row("Bloom letter"));
	expect(preview()).toMatchObject({ title: "Bloom letter", page: "l1", editor: "/builder/letter/l1" });
	expect(row("Bloom letter").getAttribute("aria-current")).toBe("true");
	expect(row("Northstar resume").getAttribute("aria-current")).toBeNull();
	expect(document.querySelectorAll("[data-page]")).toHaveLength(1);
});

it("tells a letter from a resume with the same id", () => {
	mount({ documents: [NORTHSTAR, TWIN] });
	fireEvent.click(row("Twin letter"));
	expect(row("Twin letter").getAttribute("aria-current")).toBe("true");
	expect(row("Northstar resume").getAttribute("aria-current")).toBeNull();
	expect(preview()).toMatchObject({ title: "Twin letter", editor: "/builder/letter/r1" });
});

it("shows each row's type, job when linked, and when it was edited, in the library's order", () => {
	mount();
	const names = screen.getAllByRole("button").map((button) => button.textContent);
	expect(names[0]).toMatch(/^Northstar resumeResume · NorthstarEdited /);
	expect(names[1]).toMatch(/^Bloom letterCover letter · BloomEdited /);
	expect(names[2]).toMatch(/^Platform resumeResumeEdited /);
});

it("steps with the arrow keys in the list, and Enter goes into the preview", () => {
	mount();
	row("Northstar resume").focus();
	fireEvent.keyDown(row("Northstar resume"), { key: "ArrowDown" });
	expect(preview().title).toBe("Bloom letter");
	expect(document.activeElement).toBe(row("Bloom letter"));
	fireEvent.keyDown(row("Bloom letter"), { key: "Enter" });
	expect(document.activeElement?.hasAttribute("data-detail-heading")).toBe(true);
	// Esc goes back to the row; arrows in the preview never move the list.
	fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
	expect(preview().title).toBe("Bloom letter");
	fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
	expect(document.activeElement).toBe(row("Bloom letter"));
});

it("moves to the next row when the selected one goes, else the previous, and starts empty while rows load", () => {
	const { update } = mount();
	fireEvent.click(row("Bloom letter"));
	update({ documents: [NORTHSTAR, PLATFORM] });
	expect(preview().title).toBe("Platform resume");
	update({ documents: [NORTHSTAR] });
	expect(preview().title).toBe("Northstar resume");

	// While the next answer loads, nothing of the old document shows: no name, page, Open editor or options.
	update({ documents: [NORTHSTAR], current: false });
	expect(preview()).toMatchObject({ title: null, page: null, editor: null, options: false, loading: true });
});

it("on a phone, opens a preview only when tapped, and Back returns to the list with focus on its row", () => {
	mocks.width = 390;
	mount();
	expect(preview().title).toBeNull();
	fireEvent.click(row("Bloom letter"));
	expect(preview()).toMatchObject({ title: "Bloom letter", page: "l1" });
	expect(listPane().hidden).toBe(true);

	fireEvent.click(screen.getByRole("button", { name: "Back to documents" }));
	expect(listPane().hidden).toBe(false);
	expect(document.activeElement).toBe(row("Bloom letter"));

	// Esc from the preview does the same.
	fireEvent.click(row("Platform resume"));
	fireEvent.keyDown(document.querySelector("[data-detail-heading]") as HTMLElement, { key: "Escape" });
	expect(listPane().hidden).toBe(false);
	expect(document.activeElement).toBe(row("Platform resume"));
});

it("keeps the selection, the open preview and the page of results for this tab and account", () => {
	const first = mount({ offset: 100 });
	fireEvent.click(row("Platform resume"));
	first.unmount();
	expect(kept()).toMatchObject({ key: "resume:r2", filterKey: FILTERS, offset: 100 });
	expect(readDocumentsSplit("account-1", FILTERS)?.offset).toBe(100);
	// Other filters or another account start fresh.
	expect(readDocumentsSplit("account-1", '["resume","",[],false,"edited"]')).toBeNull();
	expect(readDocumentsSplit("account-2", FILTERS)).toBeNull();

	// Back from the editor: the same document is selected and its row has focus.
	mount();
	expect(preview().title).toBe("Platform resume");
	expect(document.activeElement).toBe(row("Platform resume"));
});

it("comes back to a phone's open preview, and to the list on the next row when that document has gone", () => {
	mocks.width = 390;
	const first = mount();
	fireEvent.click(row("Bloom letter"));
	first.unmount();
	const second = mount();
	expect(preview().title).toBe("Bloom letter");
	expect(listPane().hidden).toBe(true);
	second.unmount();

	// Trashed from the editor: back on the list, the row after it selected and focused.
	mount({ documents: [NORTHSTAR, PLATFORM] });
	expect(listPane().hidden).toBe(false);
	expect(row("Platform resume").getAttribute("aria-current")).toBe("true");
	expect(document.activeElement).toBe(row("Platform resume"));
});

it("on wide screens, selects the row after a document trashed from its editor, not the first", () => {
	const first = mount();
	fireEvent.click(row("Bloom letter"));
	first.unmount();
	mount({ documents: [NORTHSTAR, PLATFORM] });
	expect(preview().title).toBe("Platform resume");
});

it("writes nothing for an account that has signed out", () => {
	const view = mount();
	fireEvent.click(row("Platform resume"));
	sessionStorage.clear();
	mocks.account = null;
	view.unmount();
	expect(kept()).toBeNull();
});

it("selects the document just opened in the editor on return, an explicit destination over the row selected before", () => {
	mocks.width = 390;
	const first = mount();
	fireEvent.click(row("Northstar resume"));
	first.unmount();
	// A letter made from New document, or found by search, opened in its editor in this tab.
	noteDocumentOpened("account-1", "l1");
	mount();
	expect(row("Bloom letter").getAttribute("aria-current")).toBe("true");
	// Another document than the one previewed: back on the list, its row focused.
	expect(listPane().hidden).toBe(false);
	expect(document.activeElement).toBe(row("Bloom letter"));
});

it("keeps a phone's preview open when the editor was opened from it", () => {
	mocks.width = 390;
	const first = mount();
	fireEvent.click(row("Bloom letter"));
	first.unmount();
	noteDocumentOpened("account-1", "l1");
	mount();
	expect(preview().title).toBe("Bloom letter");
	expect(listPane().hidden).toBe(true);
});

it("notes nothing for a tab that never showed Split", () => {
	noteDocumentOpened("account-1", "l1");
	expect(kept()).toBeNull();
});

it("offers Try again when a page can't be drawn, with Open editor still there", () => {
	mount({ documents: [doc("resume", "broken", "Broken resume"), BLOOM] });
	expect(screen.getByText("Preview unavailable")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	expect(mocks.retry).toHaveBeenCalledOnce();
	expect(preview()).toMatchObject({ title: "Broken resume", page: null, editor: "/builder/broken" });
	// Switching away leaves the failure behind.
	fireEvent.click(row("Bloom letter"));
	expect(screen.queryByText("Preview unavailable")).toBeNull();
	expect(preview().page).toBe("l1");
});

it.each<[string, string | null, "split" | undefined]>([
	["nothing saved (a phone's or a narrow window's default isn't Split)", null, "split"],
	["Grid saved", "grid", "split"],
	["Rows saved", "list", "split"],
	["Split saved (the device opens Split anyway)", "split", undefined],
])(
	"brings an address without a view back to Split and its filters with %s, leaving the saved choice as it was",
	(_, saved, view) => {
		const left = mount({ filterKey: '["resume","North",["lead"],true,"name"]' });
		left.unmount();
		if (saved) localStorage.setItem("documents-view", saved);
		expect(rememberedDocumentsSearch("account-1")).toEqual({
			type: "resume",
			q: "North",
			tags: ["lead"],
			public: true,
			sort: "name",
			view,
		});
		expect(localStorage.getItem("documents-view")).toBe(saved);
		// Another account, or a tab that hasn't shown Split, has nothing to come back to.
		expect(rememberedDocumentsSearch("account-2")).toBeNull();
	},
);

it("on a phone, Esc on the options button whose menu just closed goes back to the list; Esc inside the menu doesn't", () => {
	mocks.width = 390;
	mount();
	fireEvent.click(row("Bloom letter"));
	// Inside the open menu, Esc is the menu's.
	fireEvent.keyDown(screen.getByRole("button", { name: "Rename" }), { key: "Escape" });
	expect(listPane().hidden).toBe(true);
	// On the button while its menu is open, Esc is the menu's too.
	const options = screen.getByRole("button", { name: "Options for Bloom letter" });
	options.setAttribute("aria-expanded", "true");
	fireEvent.keyDown(options, { key: "Escape" });
	expect(listPane().hidden).toBe(true);
	// Back on its button once the menu has closed, Esc leaves the preview, even when the button's tooltip keeps the key
	// to itself (as Base UI's does).
	options.setAttribute("aria-expanded", "false");
	options.addEventListener("keydown", (event) => {
		event.preventDefault();
		event.stopPropagation();
	});
	fireEvent.keyDown(options, { key: "Escape" });
	expect(listPane().hidden).toBe(false);
	expect(document.activeElement).toBe(row("Bloom letter"));
});

it("keeps a typed name the server refused when another row is chosen, and shows it on the way back", async () => {
	mocks.rename.mockRejectedValue(new Error("That name is taken"));
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Rename" }));
	const field = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
	fireEvent.input(field, { target: { value: "Northstar staff resume" } });
	// Choosing another row moves focus first: the rename is tried, and refused.
	fireEvent.blur(field);
	await waitFor(() => expect(mocks.rename).toHaveBeenCalledOnce());
	fireEvent.click(row("Bloom letter"));
	expect(preview().title).toBe("Bloom letter");
	fireEvent.click(row("Northstar resume"));
	const back = screen
		.getAllByRole("textbox", { name: "Name" })
		.find((input) => !input.closest("[hidden]")) as HTMLInputElement;
	expect(back.value).toBe("Northstar staff resume");
});

it("on a phone, opens a copy's preview with its name field when Duplicate's Rename asks for it", async () => {
	mocks.width = 390;
	const { update } = mount();
	fireEvent.click(row("Bloom letter"));
	// Rename on the toast: the copy's name is asked for, and the list narrows to the copy.
	act(() => useNewDocumentsStore.getState().requestRename("r2"));
	update({ documents: [PLATFORM] });
	expect(listPane().hidden).toBe(true);
	expect(screen.getByRole("button", { name: /^Platform resume/, hidden: true }).getAttribute("aria-current")).toBe(
		"true",
	);
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Platform resume");
	act(() => useNewDocumentsStore.getState().requestRename(null));
});

describe("the document just opened in its editor, on return", () => {
	const RESUMES = '["resume","",[],false,"edited"]';
	it("clears the filters that hide it (a letter just made from a Resumes tab), then selects it", () => {
		const left = mount({ filterKey: RESUMES, documents: [NORTHSTAR, PLATFORM], total: 2, filtered: true });
		left.unmount();
		noteDocumentOpened("account-1", "l1");
		const onClearFilters = vi.fn();
		const back = mount({
			filterKey: RESUMES,
			documents: [NORTHSTAR, PLATFORM],
			total: 2,
			filtered: true,
			onClearFilters,
		});
		expect(onClearFilters).toHaveBeenCalled();
		back.update({ filterKey: FILTERS, documents: ALL, total: 3, filtered: false });
		expect(preview().title).toBe("Bloom letter");
	});

	it("keeps the filters and selects the next row when it was trashed (one fewer document)", () => {
		const left = mount({ filtered: true });
		fireEvent.click(row("Bloom letter"));
		left.unmount();
		noteDocumentOpened("account-1", "l1");
		const onClearFilters = vi.fn();
		mount({ documents: [NORTHSTAR, PLATFORM], total: 2, filtered: true, onClearFilters });
		expect(onClearFilters).not.toHaveBeenCalled();
		expect(preview().title).toBe("Platform resume");
	});

	it("stays on its page under another sort, where an edit doesn't move it to the top", () => {
		const NAME = '["all","",[],false,"name"]';
		const left = mount({ filterKey: NAME, offset: 100 });
		fireEvent.click(row("Bloom letter"));
		left.unmount();
		noteDocumentOpened("account-1", "l1");
		const onOffsetChange = vi.fn();
		mount({ filterKey: NAME, offset: 100, documents: [NORTHSTAR, PLATFORM], total: 3, onOffsetChange });
		expect(onOffsetChange).not.toHaveBeenCalled();
		expect(preview().title).toBe("Platform resume");
	});
});
