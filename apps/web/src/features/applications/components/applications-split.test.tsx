// @vitest-environment happy-dom
import type { ApplicationSummary } from "../types";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useState } from "react";
import { ApplicationsSplit } from "./applications-split";
import { providers, summary } from "./split-test-setup";
import { useDorelPanel } from "@/features/dorel/store";

const mocks = vi.hoisted(() => ({ width: 1200, characterShortcuts: true, account: "account-1" as string | null }));
vi.mock("@/libs/auth/account-scope", () => ({ getAccountId: () => mocks.account }));
// The window as wide as the frame: a phone below 640px.
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({
	useBreakpoint: () => (mocks.width < 640 ? "mobile" : mocks.width < 1024 ? "tablet" : "desktop"),
}));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { timezone: "UTC" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		applications: {
			lanes: {
				get: {
					queryOptions: () => ({ queryKey: ["lanes"], queryFn: () => new Promise(() => {}) }),
					queryKey: () => ["lanes"],
				},
			},
		},
		career: { savedItems: { queryOptions: () => ({ queryKey: ["offers"], queryFn: async () => [] }) } },
	},
}));
vi.mock("../use-application-actions", () => ({
	useInvalidateApplications: () => vi.fn(),
	useMoveWithUndo: () => vi.fn(),
	useTrashWithUndo: () => vi.fn(),
	useApplicationActions: () => ({ logFollowUp: { isPending: false, mutate: vi.fn() } }),
}));
vi.mock("@/features/keyboard-shortcuts/settings", () => ({
	useShortcutSettings: (select: (state: { characterShortcuts: boolean }) => boolean) =>
		select({ characterShortcuts: mocks.characterShortcuts }),
}));
// The details themselves are the sheet's (tested there); here, a stand-in that shows whose they are, its sections and a field.
vi.mock("./application-detail-sheet", () => ({
	DETAIL_SECTIONS: ["activity", "documents", "notes"],
	ApplicationDetailPanel: ({
		application,
		shown,
		section,
		onSectionChange,
	}: {
		application: ApplicationSummary;
		shown?: boolean;
		section?: string;
		onSectionChange?: (section: "activity" | "documents" | "notes") => void;
	}) => (
		<div data-shown={String(shown)} data-section={section}>
			<h2 tabIndex={-1} data-detail-heading>
				{application.company}
			</h2>
			<p>Stage {application.status}</p>
			<button type="button" onClick={() => onSectionChange?.("documents")}>
				Documents tab
			</button>
			<button type="button" onClick={() => onSectionChange?.("notes")}>
				Notes tab
			</button>
			<label>
				Notes
				<textarea />
			</label>
		</div>
	),
}));

beforeEach(() => {
	mocks.width = 1200;
	mocks.characterShortcuts = true;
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
});

const A = summary({ id: "a", company: "Arcwell", role: "AI Engineering Manager", status: "applied" });
const B = summary({ id: "b", company: "Bloom", role: "Solutions Architect", status: "screening" });
const C = summary({ id: "c", company: "Cairn", role: "Agent Systems Engineer", status: "interview" });
const ALL = [A, B, C];
// Sorted by role, A to Z: Cairn's Agent… then Arcwell's AI… then Bloom's Solutions….
const SORT = { sort: "role", dir: "asc" } as const;

function mount(props: Partial<Parameters<typeof ApplicationsSplit>[0]> = {}) {
	const wrapper = providers();
	const element = (more: Partial<Parameters<typeof ApplicationsSplit>[0]> = {}) => (
		<ApplicationsSplit
			accountId="account-1"
			applications={ALL}
			all={ALL}
			sort={SORT}
			noMatches={<p>No matching applications</p>}
			request={null}
			onEditDetails={vi.fn()}
			{...props}
			{...more}
		/>
	);
	const view = render(element(), { wrapper });
	return { ...view, update: (more: Partial<Parameters<typeof ApplicationsSplit>[0]>) => view.rerender(element(more)) };
}
const row = (company: string) => screen.getByRole("button", { name: new RegExp(`^${company}`) });
const listPane = () => document.querySelector<HTMLElement>('section[aria-label="Applications"]') as HTMLElement;
const detailPane = () => document.querySelectorAll<HTMLElement>("[data-design=split] > section")[1] as HTMLElement;
const shownSection = () =>
	[...document.querySelectorAll<HTMLElement>("[data-split-detail]")]
		.filter((panel) => !panel.hidden)
		.map((panel) => panel.querySelector<HTMLElement>("[data-section]")?.dataset.section);
const kept = (account = "account-1") => JSON.parse(sessionStorage.getItem(`applications-split:${account}`) ?? "null");
const shownDetail = () =>
	[...document.querySelectorAll<HTMLElement>("[data-split-detail]")]
		.filter((panel) => !panel.hidden)
		.map((panel) => panel.querySelector("h2")?.textContent);

it("selects the first match on wide screens, and the details follow each role chosen, with no overlay", () => {
	mount();
	expect(row("Cairn").getAttribute("aria-current")).toBe("true");
	expect(shownDetail()).toEqual(["Cairn"]);
	fireEvent.click(row("Bloom"));
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(screen.getByRole("region", { name: "Bloom · Solutions Architect" }).textContent).toContain("Stage screening");
	fireEvent.click(row("Arcwell"));
	expect(shownDetail()).toEqual(["Arcwell"]);
	expect(screen.getByRole("region", { name: "Arcwell · AI Engineering Manager" }).textContent).toContain(
		"Stage applied",
	);
	expect(row("Arcwell").getAttribute("aria-current")).toBe("true");
	expect(row("Bloom").getAttribute("aria-current")).toBeNull();
	expect(screen.queryByRole("dialog")).toBeNull();
	// Clicking selects without moving focus into the details.
	expect(document.activeElement?.closest("[data-split-detail]")).toBeNull();
});

it("clears the details when filters leave nothing, and selects again once they're cleared", () => {
	const { update } = mount();
	fireEvent.click(row("Bloom"));
	update({ applications: [] });
	expect(screen.getByText("No matching applications")).toBeTruthy();
	expect(shownDetail()).toEqual([]);
	expect(screen.getByText("Select an application")).toBeTruthy();
	update({ applications: ALL });
	expect(shownDetail()).toEqual(["Cairn"]);
	fireEvent.click(row("Arcwell"));
	expect(shownDetail()).toEqual(["Arcwell"]);
});

it("keeps the selection through a reorder, and moves to the next row, else the previous, when it goes", () => {
	const { update } = mount();
	fireEvent.click(row("Arcwell"));
	update({ sort: { sort: "role", dir: "desc" } });
	expect(shownDetail()).toEqual(["Arcwell"]);
	update({ sort: SORT });
	update({ applications: [C, B], all: [C, B] });
	expect(shownDetail()).toEqual(["Bloom"]);
	update({ applications: [C], all: [C] });
	expect(shownDetail()).toEqual(["Cairn"]);
});

it("steps with J while a row has focus, and typing j in Notes changes nothing", () => {
	mount();
	row("Cairn").focus();
	fireEvent.keyDown(row("Cairn"), { key: "j", code: "KeyJ" });
	expect(shownDetail()).toEqual(["Arcwell"]);
	expect(document.activeElement).toBe(row("Arcwell"));
	const notes = screen.getAllByLabelText("Notes").find((field) => !field.closest("[hidden]")) as HTMLTextAreaElement;
	notes.focus();
	fireEvent.keyDown(notes, { key: "j", code: "KeyJ" });
	fireEvent.keyDown(notes, { key: "ArrowDown" });
	expect(shownDetail()).toEqual(["Arcwell"]);
});

it("keeps typed details when another row is chosen, and shows them again on return", () => {
	mount();
	const notes = () => screen.getAllByLabelText("Notes") as HTMLTextAreaElement[];
	fireEvent.input(notes()[0] as HTMLTextAreaElement, { target: { value: "Ask about on-call" } });
	fireEvent.click(row("Bloom"));
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(notes().map((field) => field.value)).toContain("Ask about on-call");
	fireEvent.click(row("Cairn"));
	expect(shownDetail()).toEqual(["Cairn"]);
	expect(notes().find((field) => !field.closest("[hidden]"))?.value).toBe("Ask about on-call");
	// Only the pane on screen counts as shown, so a pane coming back opens on Activity.
	const shown = [...document.querySelectorAll<HTMLElement>("[data-shown]")].map((pane) => [
		pane.querySelector("h2")?.textContent,
		pane.dataset.shown,
	]);
	expect(shown).toEqual([["Cairn", "true"]]);
	fireEvent.click(row("Bloom"));
	expect(
		[...document.querySelectorAll<HTMLElement>("[data-shown]")].map((pane) => [
			pane.querySelector("h2")?.textContent,
			pane.dataset.shown,
		]),
	).toEqual([
		["Cairn", "false"],
		["Bloom", "true"],
	]);
});

it("moves focus into the details only on Enter, and Esc brings it back to the row", () => {
	mount();
	row("Bloom").focus();
	fireEvent.keyDown(row("Bloom"), { key: "Enter" });
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(document.activeElement?.textContent).toBe("Bloom");
	expect(document.activeElement?.tagName).toBe("H2");
	fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
	expect(document.activeElement).toBe(row("Bloom"));
});

it("opens the details with Enter on the row already shown beside them", () => {
	mount();
	expect(shownDetail()).toEqual(["Cairn"]);
	row("Cairn").focus();
	fireEvent.keyDown(row("Cairn"), { key: "Enter" });
	expect(document.activeElement?.tagName).toBe("H2");
	expect(document.activeElement?.textContent).toBe("Cairn");
	fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
	expect(document.activeElement).toBe(row("Cairn"));
	// Again, after a click has only selected it.
	fireEvent.click(row("Bloom"));
	row("Bloom").focus();
	fireEvent.keyDown(row("Bloom"), { key: "Enter" });
	expect(document.activeElement?.textContent).toBe("Bloom");
});

it("starts each role's details at the top, whatever the last one was scrolled to", () => {
	mount();
	detailPane().scrollTop = 480;
	fireEvent.click(row("Bloom"));
	expect(detailPane().scrollTop).toBe(0);
	detailPane().scrollTop = 300;
	row("Bloom").focus();
	fireEvent.keyDown(row("Bloom"), { key: "ArrowUp" });
	expect(shownDetail()).toEqual(["Arcwell"]);
	expect(detailPane().scrollTop).toBe(0);
	// The same role chosen again keeps its place.
	detailPane().scrollTop = 200;
	fireEvent.click(row("Arcwell"));
	expect(detailPane().scrollTop).toBe(200);
});

it("opens an explicitly requested role over the one remembered for the tab", () => {
	sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: false }));
	const { update } = mount();
	expect(shownDetail()).toEqual(["Bloom"]);
	update({ request: { id: "a" } });
	expect(shownDetail()).toEqual(["Arcwell"]);
	expect(kept()).toMatchObject({ id: "a", open: true, top: 0, section: "activity", listTop: 0 });
	cleanup();
	// Another account in the same tab starts fresh.
	mount({ accountId: "account-2" });
	expect(shownDetail()).toEqual(["Cairn"]);
});

it("on narrow screens opens a role only when tapped, with Back to the list and the row it came from", () => {
	mocks.width = 600;
	mount();
	expect(screen.queryByRole("button", { name: "Back to applications" })).toBeNull();
	expect(listPane().hidden).toBe(false);
	expect(row("Cairn").getAttribute("aria-current")).toBeNull();
	expect(shownDetail()).toEqual([]);

	fireEvent.click(row("Bloom"));
	expect(listPane().hidden).toBe(true);
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(document.activeElement?.textContent).toBe("Bloom");

	fireEvent.click(screen.getByRole("button", { name: "Back to applications" }));
	expect(listPane().hidden).toBe(false);
	expect(document.activeElement).toBe(row("Bloom"));
	expect(row("Bloom").getAttribute("aria-current")).toBe("true");

	fireEvent.click(row("Arcwell"));
	expect(shownDetail()).toEqual(["Arcwell"]);
	// Esc goes back too.
	fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
	expect(listPane().hidden).toBe(false);
	expect(document.activeElement).toBe(row("Arcwell"));
});

it("stays usable when the tab's storage is blocked", async () => {
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new DOMException("blocked", "SecurityError");
	});
	mount({ accountId: "account-blocked" });
	fireEvent.click(row("Bloom"));
	await waitFor(() => expect(shownDetail()).toEqual(["Bloom"]));
	act(() => row("Arcwell").click());
	expect(shownDetail()).toEqual(["Arcwell"]);
});

it("comes back from a workspace in the same tab to the list where it was, the role open and its row in view", () => {
	mocks.width = 600;
	sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: true, top: 620 }));
	const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
	const intoView = vi.fn();
	HTMLElement.prototype.scrollIntoView = intoView;
	mount();
	expect(shownDetail()).toEqual(["Bloom"]);
	fireEvent.click(screen.getByRole("button", { name: "Back to applications" }));
	expect(scrollTo).toHaveBeenLastCalledWith(0, 620);
	expect(document.activeElement).toBe(row("Bloom"));
	expect(intoView.mock.contexts.at(-1)).toBe(row("Bloom"));
	// Opening another role remembers the list's place for the next return.
	Object.defineProperty(window, "scrollY", { value: 480, configurable: true });
	fireEvent.click(row("Cairn"));
	expect(kept()).toMatchObject({ id: "c", open: true, top: 480, section: "activity", listTop: 0 });
});

it("on a phone goes back to the list when the open role is deleted, with the next one selected but not opened", async () => {
	mocks.width = 600;
	const { update } = mount();
	fireEvent.click(row("Bloom"));
	expect(shownDetail()).toEqual(["Bloom"]);
	update({ applications: [A, C], all: [A, C] });
	expect(listPane().hidden).toBe(false);
	expect(detailPane().hidden).toBe(true);
	expect(row("Arcwell").getAttribute("aria-current")).toBe("true");
	// Once the page shows its controls again, a frame later.
	await waitFor(() => expect(document.activeElement).toBe(row("Arcwell")));
});

it("on a phone keeps the list when the remembered role is filtered out, and a step doesn't open one", () => {
	mocks.width = 600;
	sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: true, top: 0 }));
	mount({ applications: [A, C] });
	expect(listPane().hidden).toBe(false);
	row("Cairn").focus();
	fireEvent.keyDown(row("Cairn"), { key: "ArrowDown" });
	expect(row("Arcwell").getAttribute("aria-current")).toBe("true");
	expect(listPane().hidden).toBe(false);
	expect(detailPane().hidden).toBe(true);
});

it("comes back from a workspace or editor in the same tab to the same role, its section and the list pane's scroll", () => {
	const first = mount();
	fireEvent.click(row("Bloom"));
	fireEvent.click(screen.getByRole("button", { name: "Notes tab" }));
	expect(shownSection()).toEqual(["notes"]);
	listPane().scrollTop = 340;
	fireEvent.scroll(listPane());
	// Off to the workspace: the page goes.
	first.unmount();
	expect(kept()).toMatchObject({ id: "b", section: "notes", listTop: 340 });

	mount();
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(shownSection()).toEqual(["notes"]);
	expect(listPane().scrollTop).toBe(340);
	expect(row("Bloom").getAttribute("aria-current")).toBe("true");
});

it("opens another role on Activity, and the role left on Notes on Activity again when chosen after it", () => {
	mount();
	fireEvent.click(row("Bloom"));
	fireEvent.click(screen.getByRole("button", { name: "Documents tab" }));
	expect(shownSection()).toEqual(["documents"]);
	fireEvent.click(row("Arcwell"));
	expect(shownSection()).toEqual(["activity"]);
	expect(kept()).toMatchObject({ id: "a", section: "activity" });
	fireEvent.click(row("Bloom"));
	expect(shownSection()).toEqual(["activity"]);
});

it("a link to a role opens it on Activity and at the top of the list, over the place kept for the tab", () => {
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "b", open: false, top: 0, section: "notes", listTop: 340 }),
	);
	mount({ request: { id: "b" } });
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(shownSection()).toEqual(["activity"]);
	expect(listPane().scrollTop).toBe(0);
});

it("a role removed while away isn't reopened: the next surviving row shows, else the previous, on Activity", () => {
	// Sorted by role: Cairn, Arcwell, Bloom. Arcwell went while away: Bloom, the next row, is selected.
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "a", open: false, top: 0, section: "notes", listTop: 0, order: ["c", "a", "b"] }),
	);
	const next = mount({ applications: [B, C], all: [B, C] });
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(shownSection()).toEqual(["activity"]);
	next.unmount();

	// Bloom, the last row, went: Arcwell, the previous one, is selected.
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "b", open: false, top: 0, section: "notes", listTop: 0, order: ["c", "a", "b"] }),
	);
	mount({ applications: [A, C], all: [A, C] });
	expect(shownDetail()).toEqual(["Arcwell"]);
});

it("Back to an older list comes back to that list's own role and section, not the tab's newer ones", () => {
	window.history.replaceState({ __TSR_key: "older" }, "", "/dashboard/applications");
	const older = mount();
	fireEvent.click(row("Bloom"));
	fireEvent.click(screen.getByRole("button", { name: "Notes tab" }));
	older.unmount();
	window.history.replaceState({ __TSR_key: "newer" }, "", "/dashboard/applications");
	const newer = mount();
	fireEvent.click(row("Arcwell"));
	newer.unmount();

	// A plain return (a new entry) finds the tab's latest list.
	window.history.replaceState({ __TSR_key: "plain" }, "", "/dashboard/applications");
	const plain = mount();
	expect(shownDetail()).toEqual(["Arcwell"]);
	plain.unmount();

	window.history.replaceState({ __TSR_key: "older" }, "", "/dashboard/applications");
	mount();
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(shownSection()).toEqual(["notes"]);
});

it("coming back puts the keyboard focus on the remembered role's row, once the list has been read again", () => {
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "b", open: false, top: 0, section: "notes", listTop: 0, order: ["c", "a", "b"] }),
	);
	const page = mount({ settled: false });
	expect(document.activeElement).not.toBe(row("Bloom"));
	page.update({ settled: true });
	expect(document.activeElement).toBe(row("Bloom"));
});

it("a scroll, key or click before the list was read again keeps Split where the user is: no jump, no focus", () => {
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "b", open: false, top: 0, section: "notes", listTop: 340, order: ["c", "a", "b"] }),
	);
	const page = mount({ settled: false });
	listPane().scrollTop = 25;
	page.update({ settled: true, restore: false });
	expect(listPane().scrollTop).toBe(25);
	expect(document.activeElement).not.toBe(row("Bloom"));
});

it("keeps sections apart per account, and ignores a malformed record", () => {
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "b", open: false, top: 0, section: "notes", listTop: 340 }),
	);
	mount({ accountId: "account-2" });
	expect(shownDetail()).toEqual(["Cairn"]);
	expect(shownSection()).toEqual(["activity"]);
	cleanup();
	sessionStorage.setItem(
		"applications-split:account-1",
		JSON.stringify({ id: "b", open: false, top: "x", section: "<script>", listTop: -5 }),
	);
	mount();
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(shownSection()).toEqual(["activity"]);
	expect(listPane().scrollTop).toBe(0);
});

it("writes nothing when the page goes because the account signed out", () => {
	const view = mount();
	fireEvent.click(row("Bloom"));
	sessionStorage.clear();
	mocks.account = null;
	listPane().scrollTop = 120;
	fireEvent.scroll(listPane());
	view.unmount();
	expect(kept()).toBeNull();
});

it("keeps the list pane's scroll when the page is reloaded", () => {
	mount();
	listPane().scrollTop = 220;
	fireEvent.scroll(listPane());
	window.dispatchEvent(new Event("pagehide"));
	expect(kept()).toMatchObject({ listTop: 220 });
});

/** The page around Split, as Applications has it: controls above that hide, mounted, while a phone shows one role. */
function mountPage(props: Partial<Parameters<typeof ApplicationsSplit>[0]> = {}) {
	function Page(more: Partial<Parameters<typeof ApplicationsSplit>[0]>) {
		const [detailShown, setDetailShown] = useState(false);
		return (
			<>
				<div data-testid="controls" hidden={detailShown}>
					<input aria-label="Filter applications" />
				</div>
				<ApplicationsSplit
					accountId="account-1"
					applications={ALL}
					all={ALL}
					sort={SORT}
					noMatches={<p>No matching applications</p>}
					request={null}
					onEditDetails={vi.fn()}
					onDetailShownChange={setDetailShown}
					{...props}
					{...more}
				/>
			</>
		);
	}
	const view = render(<Page />, { wrapper: providers() });
	return {
		...view,
		update: (more: Partial<Parameters<typeof ApplicationsSplit>[0]>) => view.rerender(<Page {...more} />),
	};
}
const controls = () => screen.getByTestId("controls");

it("on a phone hides the page's controls while a role is open, from its top, and Back shows them as they were", () => {
	mocks.width = 390;
	const scrolls: { to: number; controlsHidden: boolean }[] = [];
	vi.spyOn(window, "scrollTo").mockImplementation(((_x: number, y: number) => {
		scrolls.push({ to: y, controlsHidden: controls().hidden === true });
	}) as typeof window.scrollTo);
	HTMLElement.prototype.scrollIntoView = vi.fn();
	mountPage();
	expect(controls().hidden).toBe(false);
	fireEvent.change(screen.getByLabelText("Filter applications"), { target: { value: "bloom" } });
	Object.defineProperty(window, "scrollY", { value: 540, configurable: true });

	fireEvent.click(row("Bloom"));
	expect(controls().hidden).toBe(true);
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(scrolls.at(-1)?.to).toBe(0);

	fireEvent.click(screen.getByRole("button", { name: "Back to applications" }));
	expect(controls().hidden).toBe(false);
	expect((screen.getByLabelText("Filter applications") as HTMLInputElement).value).toBe("bloom");
	// The list's place comes back with the controls already showing, so the row is where it was.
	expect(scrolls.at(-1)).toEqual({ to: 540, controlsHidden: false });
	expect(document.activeElement).toBe(row("Bloom"));

	// Esc goes back the same way.
	fireEvent.click(row("Arcwell"));
	expect(controls().hidden).toBe(true);
	fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
	expect(controls().hidden).toBe(false);
});

it("on a phone arriving on an open role (a link, or back from its workspace) shows the reduced page at once", () => {
	mocks.width = 390;
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
	const link = mountPage({ request: { id: "c" } });
	expect(shownDetail()).toEqual(["Cairn"]);
	expect(controls().hidden).toBe(true);
	// Off to its workspace, and back: the page comes back to the open role.
	link.unmount();
	mountPage();
	expect(shownDetail()).toEqual(["Cairn"]);
	expect(controls().hidden).toBe(true);
});

it("keeps the page's controls with both panes showing, and on a phone while the list shows", () => {
	mocks.width = 1200;
	const wide = mountPage({ request: { id: "b" } });
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(controls().hidden).toBe(false);
	wide.unmount();

	mocks.width = 390;
	sessionStorage.clear();
	sessionStorage.setItem("applications-split:account-1", JSON.stringify({ id: "b", open: false, top: 0 }));
	mountPage();
	expect(listPane().hidden).toBe(false);
	expect(controls().hidden).toBe(false);
});

it("tells the page the details are gone when Split goes, so another tab keeps its controls", () => {
	mocks.width = 390;
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
	const told = vi.fn();
	const view = mount({ request: { id: "b" }, onDetailShownChange: told });
	expect(told).toHaveBeenLastCalledWith(true);
	view.unmount();
	expect(told).toHaveBeenLastCalledWith(false);
});

it("on a phone, a role that leaves the list brings the controls back before the list's place", async () => {
	mocks.width = 390;
	const scrolls: { to: number; controlsHidden: boolean }[] = [];
	vi.spyOn(window, "scrollTo").mockImplementation(((_x: number, y: number) => {
		scrolls.push({ to: y, controlsHidden: controls().hidden === true });
	}) as typeof window.scrollTo);
	HTMLElement.prototype.scrollIntoView = vi.fn();
	Object.defineProperty(window, "scrollY", { value: 540, configurable: true });
	const { update } = mountPage();
	fireEvent.click(row("Bloom"));
	expect(controls().hidden).toBe(true);
	// Moved to another stage, out of the filtered list.
	update({ applications: [A, C] });
	expect(controls().hidden).toBe(false);
	await waitFor(() => expect(scrolls.at(-1)).toEqual({ to: 540, controlsHidden: false }));
	expect(document.activeElement).toBe(row("Arcwell"));
});

it("below 880px but wider than a phone, opening a role leaves the page's scroll alone, and a role leaving the list returns at once", () => {
	mocks.width = 700;
	const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
	const { update } = mount();
	fireEvent.click(row("Bloom"));
	expect(shownDetail()).toEqual(["Bloom"]);
	expect(scrollTo).not.toHaveBeenCalled();
	expect(document.activeElement?.textContent).toBe("Bloom");
	// The page never hides its controls from 640px, so the list's place comes back in the same render, as before.
	update({ applications: [A, C], all: [A, C] });
	expect(document.activeElement).toBe(row("Arcwell"));
});

it("tells Dorel's panel which role's details show, on a wide screen and on a phone, and none once it goes", () => {
	const { unmount } = mount();
	expect(useDorelPanel.getState().selected).toBe("c");
	fireEvent.click(row("Bloom"));
	expect(useDorelPanel.getState().selected).toBe("b");
	unmount();
	expect(useDorelPanel.getState().selected).toBeNull();

	mocks.width = 600;
	sessionStorage.clear();
	mount();
	// A phone's list: no role's details show yet.
	expect(useDorelPanel.getState().selected).toBeNull();
	fireEvent.click(row("Arcwell"));
	expect(useDorelPanel.getState().selected).toBe("a");
});

it("keeps the same role when docking narrows the wide split, until explicit Back", () => {
	mount();
	fireEvent.click(row("Bloom"));
	expect(useDorelPanel.getState().selected).toBe("b");
	act(() => {
		useDorelPanel.setState({ open: true, tab: "application" });
		mocks.width = 760;
		window.dispatchEvent(new Event("resize"));
	});
	try {
		expect(useDorelPanel.getState().selected).toBe("b");
		expect(shownDetail()).toEqual(["Bloom"]);
		fireEvent.click(screen.getByRole("button", { name: "Back to applications" }));
		act(() => window.dispatchEvent(new Event("resize")));
		expect(useDorelPanel.getState().selected).toBeNull();
		expect(row("Bloom")).toBeVisible();
	} finally {
		useDorelPanel.setState({ open: false, tab: "conversations" });
	}
});
