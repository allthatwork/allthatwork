// @vitest-environment happy-dom

import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_APPLICATION_VIEW_FILTERS } from "@reactive-resume/schema/applications/views";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

// `layout` is what the page loaded with; `server` is what the account holds now.
const auth = vi.hoisted(() => ({ updateUser: vi.fn(), layout: undefined as unknown, server: undefined as unknown }));
const toast = vi.hoisted(() => ({ add: vi.fn() }));
// The saved views on the "server": the list request reads them, the update request changes them as the API does.
const server = vi.hoisted(() => ({
	views: [] as ApplicationView[],
	beforeUpdate: vi.fn(async () => {}),
	update: vi.fn(async (input: { id: string; isDefault?: boolean }) => {
		await server.beforeUpdate();
		server.views = server.views.map((view) =>
			view.id === input.id
				? { ...view, isDefault: input.isDefault ?? view.isDefault }
				: input.isDefault
					? { ...view, isDefault: false }
					: view,
		);
		const updated = server.views.find((view) => view.id === input.id);
		if (!updated) throw new Error("not found");
		return updated;
	}),
}));

vi.mock("@/libs/auth/client", () => ({
	authClient: {
		updateUser: auth.updateUser,
		getSession: async () => ({ data: { user: { id: "alice", applicationsLayout: auth.server } }, error: null }),
	},
}));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { id: "alice", applicationsLayout: auth.layout } } }),
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: toast.add, close: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => {
	const listKey = ["applications", "views", "list"];
	const mutation = (mutationFn?: (input: never) => Promise<unknown>) => ({
		mutationOptions: (options: object) => ({ ...options, mutationFn: mutationFn ?? (async () => undefined) }),
	});
	return {
		orpc: {
			applications: {
				views: {
					key: () => ["applications", "views"],
					list: {
						queryKey: () => listKey,
						queryOptions: () => ({ queryKey: listKey, queryFn: async () => structuredClone(server.views) }),
					},
					create: mutation(),
					update: mutation(server.update as never),
					delete: mutation(),
					reorder: mutation(),
				},
			},
		},
	};
});

const { ApplicationsSection } = await import("./applications");
const { ManageViewsSheet } = await import("@/features/applications/components/views/manage-views-sheet");
const { useSavedViews } = await import("@/features/applications/use-saved-views");
const { sessionQueryKey } = await import("@/libs/root-context");

beforeAll(() => i18n.loadAndActivate({ locale: "en", messages: {} }));
afterEach(() => {
	cleanup();
	invalidateAccountScope();
});

const view = (id: string, name: string, isDefault = false): ApplicationView => ({
	id,
	name,
	filters: DEFAULT_APPLICATION_VIEW_FILTERS,
	layout: { sort: { sort: "updated", dir: "desc" }, listColumns: [] },
	isDefault,
	position: 0,
	createdAt: new Date(),
	updatedAt: new Date(),
});

/** Manage views as the Applications screen wires it: the star updates the same saved views. */
function StarSheet({ open }: { open: boolean }) {
	const savedViews = useSavedViews();
	return (
		<ManageViewsSheet
			open={open}
			onOpenChange={() => {}}
			phone={false}
			views={savedViews.views ?? []}
			countOf={() => 0}
			onReorder={() => {}}
			onRename={() => Promise.resolve(true)}
			onToggleDefault={(item) => void savedViews.update({ id: item.id, isDefault: !item.isDefault })}
			onDelete={() => {}}
			pinned={[]}
			pinsUnsaved={false}
			onTogglePin={() => {}}
		/>
	);
}

let queryClient: QueryClient;

/** What the last update request asked for. */
const lastUpdate = () => server.update.mock.calls.at(-1)?.[0];

function renderSection() {
	auth.server ??= auth.layout;
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(sessionQueryKey, { user: { id: "alice", applicationsLayout: auth.layout } });
	const page = (sheet: boolean) => (
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={queryClient}>
				<ApplicationsSection />
				<StarSheet open={sheet} />
			</QueryClientProvider>
		</I18nProvider>
	);
	const rendered = render(page(false));
	// Manage views is a modal sheet: while it's open the page behind it is out of reach, as on screen.
	return { setSheet: (open: boolean) => rendered.rerender(page(open)) };
}

const picker = (name: string) => screen.getByRole("combobox", { name });
const choose = async (name: string, option: string) => {
	fireEvent.click(picker(name));
	fireEvent.click(await screen.findByRole("option", { name: option }));
};

beforeEach(() => {
	vi.clearAllMocks();
	auth.layout = undefined;
	auth.server = undefined;
	auth.updateUser.mockImplementation(async (body: { applicationsLayout: unknown }) => {
		auth.server = body.applicationsLayout;
		return { error: null };
	});
	server.views = [];
});

describe("Settings, Preferences, Applications", () => {
	it("shows List and Split for an account that never chose", () => {
		renderSection();
		expect(picker("Open with").textContent).toContain("List");
		expect(picker("List layout").textContent).toContain("Split");
		expect(screen.getByText("Where Applications opens when you choose it in the navigation.")).toBeTruthy();
		expect(screen.getByText("A link to a tab or a view still opens what it names.")).toBeTruthy();
	});

	it("saves a tab at once, keeps the rest of the layout, and shows List layout only for List", async () => {
		auth.layout = { sort: { sort: "added", dir: "desc" }, listColumns: [{ id: "next" }] };
		renderSection();
		await choose("Open with", "Board");

		await waitFor(() =>
			expect(auth.updateUser).toHaveBeenCalledExactlyOnceWith({
				applicationsLayout: { sort: { sort: "added", dir: "desc" }, listColumns: [{ id: "next" }], opensWith: "board" },
			}),
		);
		expect(screen.queryByRole("combobox", { name: "List layout" })).toBeNull();
		await waitFor(() =>
			expect(queryClient.getQueryData<{ user: { applicationsLayout: unknown } }>(sessionQueryKey)?.user).toMatchObject({
				applicationsLayout: { opensWith: "board" },
			}),
		);

		await choose("Open with", "List");
		expect(picker("List layout").textContent).toContain("Split");
		await choose("List layout", "Table");
		await waitFor(() =>
			expect(auth.updateUser).toHaveBeenLastCalledWith({
				applicationsLayout: expect.objectContaining({ opensWith: "list", listLayout: "table" }),
			}),
		);
	});

	it("keeps a layout change made on another device since the page opened", async () => {
		renderSection();
		auth.server = { listColumns: [{ id: "fit" }] };
		await choose("Open with", "Calendar");
		await waitFor(() =>
			expect(auth.updateUser).toHaveBeenCalledWith({
				applicationsLayout: { listColumns: [{ id: "fit" }], opensWith: "calendar" },
			}),
		);
	});

	it("shows the saved choice after a reload", () => {
		auth.layout = { opensWith: "calendar", listLayout: "table" };
		renderSection();
		expect(picker("Open with").textContent).toContain("Calendar");
		expect(screen.queryByRole("combobox", { name: "List layout" })).toBeNull();
	});

	it("goes back to the last saved choice when saving fails", async () => {
		auth.layout = { opensWith: "insights" };
		auth.updateUser.mockImplementation(async () => ({ error: { status: 500, message: "down" } }));
		renderSection();
		await choose("Open with", "Board");

		await waitFor(() => expect(picker("Open with").textContent).toContain("Insights"));
		expect(toast.add).toHaveBeenCalledWith({
			type: "error",
			description: "Couldn't save the layout, so it's back to how it was.",
		});
	});
});

describe("the View picker and the star in Manage views", () => {
	it("holds only No view when there are no saved views", async () => {
		renderSection();
		await waitFor(() => expect(picker("View").hasAttribute("disabled")).toBe(false));
		fireEvent.click(picker("View"));
		const options = await screen.findAllByRole("option");
		expect(options.map((option) => option.textContent)).toEqual(["No view"]);
	});

	it("shows the starred view, and starring another changes it", async () => {
		server.views = [view("open", "Open roles", true), view("follow", "Needs a follow-up")];
		const { setSheet } = renderSection();
		await waitFor(() => expect(picker("View").textContent).toContain("Open roles"));

		setSheet(true);
		fireEvent.click(await screen.findByRole("button", { name: "Open Applications with this view" }));
		await waitFor(() =>
			expect(screen.getAllByRole("button", { name: "A new tab opens with this view. Click to clear." })).toHaveLength(
				1,
			),
		);
		setSheet(false);
		await waitFor(() => expect(picker("View").textContent).toContain("Needs a follow-up"));
		expect(lastUpdate()).toMatchObject({ id: "follow", isDefault: true });
	});

	it("choosing a view in the picker moves the star, and No view clears it", async () => {
		server.views = [view("open", "Open roles", true), view("follow", "Needs a follow-up")];
		const { setSheet } = renderSection();
		await waitFor(() => expect(picker("View").textContent).toContain("Open roles"));
		const star = (pressed: boolean) =>
			screen.getAllByRole("button", {
				name: pressed ? "A new tab opens with this view. Click to clear." : "Open Applications with this view",
			});

		await choose("View", "Needs a follow-up");
		await waitFor(() => expect(picker("View").textContent).toContain("Needs a follow-up"));
		expect(lastUpdate()).toMatchObject({ id: "follow", isDefault: true });
		setSheet(true);
		const starred = await waitFor(() => star(true));
		expect(starred).toHaveLength(1);
		expect(starred[0]?.parentElement?.textContent).toContain("Needs a follow-up");
		setSheet(false);

		await choose("View", "No view");
		await waitFor(() => expect(picker("View").textContent).toContain("No view"));
		expect(lastUpdate()).toMatchObject({ id: "follow", isDefault: false });
		setSheet(true);
		await waitFor(() => expect(star(false)).toHaveLength(2));
	});

	it.each([false, true])("clears the last saved star after a slow change (first save fails: %s)", async (fails) => {
		server.views = [view("open", "Open roles", fails), view("follow", "Needs a follow-up")];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		server.beforeUpdate.mockImplementationOnce(async () => {
			await gate;
			if (fails) throw new Error("offline");
		});
		const { setSheet } = renderSection();
		await waitFor(() => expect(picker("View").hasAttribute("disabled")).toBe(false));
		await choose("View", "Needs a follow-up");
		await waitFor(() => expect(server.update).toHaveBeenCalledTimes(1));
		await choose("View", "No view");
		expect(picker("View").textContent).toContain("No view");
		expect(server.update).toHaveBeenCalledTimes(1);
		release();
		await waitFor(() => expect(lastUpdate()).toEqual({ id: fails ? "open" : "follow", isDefault: false }));
		await waitFor(() => expect(server.views.some((item) => item.isDefault)).toBe(false));
		expect(picker("View").textContent).toContain("No view");
		setSheet(true);
		await waitFor(() =>
			expect(screen.getAllByRole("button", { name: "Open Applications with this view" })).toHaveLength(2),
		);
	});

	it.each([
		{ queued: true, fails: true },
		{ queued: true, fails: false },
		{ queued: false, fails: true },
	])(
		"leaves the next account alone after sign-out (queued clear: $queued, failed save: $fails)",
		async ({ queued, fails }) => {
			setAccountScope("alice");
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			server.views = [view("open", "Open roles")];
			server.update.mockImplementationOnce(async () => {
				await gate;
				if (fails) throw new Error("offline");
				return view("open", "Open roles", true);
			});
			renderSection();
			await waitFor(() => expect(picker("View").hasAttribute("disabled")).toBe(false));
			await choose("View", "Open roles");
			await waitFor(() => expect(server.update).toHaveBeenCalledTimes(1));
			if (queued) await choose("View", "No view");

			// Same-tab sign-out unmounts Preferences and clears the shared client, but the first RPC is still pending.
			cleanup();
			invalidateAccountScope();
			queryClient.clear();
			setAccountScope("bob");
			server.views = [view("later", "Later", true)];
			const key = ["applications", "views", "list"];
			queryClient.setQueryData(key, structuredClone(server.views));
			await act(async () => release());
			expect(server.update).toHaveBeenCalledTimes(1);
			expect(queryClient.getQueryData(key)).toEqual([expect.objectContaining({ id: "later", isDefault: true })]);
			expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
			expect(toast.add).not.toHaveBeenCalled();
		},
	);

	it("restores the newly saved choice if the queued clear fails", async () => {
		server.views = [view("open", "Open roles")];
		let release!: () => void;
		server.beforeUpdate
			.mockReturnValueOnce(
				new Promise<void>((resolve) => {
					release = resolve;
				}),
			)
			.mockRejectedValueOnce(new Error("offline"));
		const { setSheet } = renderSection();
		await waitFor(() => expect(picker("View").hasAttribute("disabled")).toBe(false));
		await choose("View", "Open roles");
		await choose("View", "No view");
		release();
		await waitFor(() => expect(toast.add).toHaveBeenCalledTimes(1));
		expect(picker("View").textContent).toContain("Open roles");
		setSheet(true);
		expect(await screen.findByRole("button", { name: "A new tab opens with this view. Click to clear." })).toBeTruthy();
	});

	it("goes back to No view when the chosen view is deleted", async () => {
		server.views = [view("open", "Open roles", true)];
		renderSection();
		await waitFor(() => expect(picker("View").textContent).toContain("Open roles"));
		server.views = [];
		await queryClient.invalidateQueries();
		await waitFor(() => expect(picker("View").textContent).toContain("No view"));
	});

	it("says so and keeps the star where it was when saving the view fails", async () => {
		server.views = [view("open", "Open roles", true), view("follow", "Needs a follow-up")];
		server.update.mockRejectedValueOnce(new Error("offline"));
		renderSection();
		await waitFor(() => expect(picker("View").textContent).toContain("Open roles"));
		await choose("View", "Needs a follow-up");
		await waitFor(() =>
			expect(toast.add).toHaveBeenCalledWith({
				type: "error",
				description: "Couldn't save the layout, so it's back to how it was.",
			}),
		);
		expect(picker("View").textContent).toContain("Open roles");
	});
});
