import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { QueryClient } from "@tanstack/react-query";

const auth = vi.hoisted(() => ({ updateUser: vi.fn(), server: undefined as unknown, sessionFails: false }));
const toast = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock("@/libs/auth/client", () => ({
	authClient: {
		updateUser: auth.updateUser,
		getSession: async () =>
			auth.sessionFails
				? { data: null, error: { status: 503, message: "down" } }
				: { data: { user: { id: "alice", applicationsLayout: auth.server } }, error: null },
	},
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: toast.add, close: vi.fn() } }));

i18n.loadAndActivate({ locale: "en", messages: {} });

const { changeLayout, resizeColumnChange, saveLayoutChanges } = await import("./use-applications-layout");
const { sessionQueryKey } = await import("@/libs/root-context");

describe("resizeColumnChange", () => {
	it("sets the width in the account's list when it shows the column", () => {
		const layout = { listColumns: [{ id: "next" as const }, { id: "fit" as const, width: 60 }] };
		expect(changeLayout(layout, resizeColumnChange(layout, "next", 240))).toEqual({
			listColumns: [
				{ id: "next", width: 240 },
				{ id: "fit", width: 60 },
			],
		});
		expect(changeLayout(layout, resizeColumnChange(layout, "fit", null))).toEqual({
			listColumns: [{ id: "next" }, { id: "fit" }],
		});
	});

	it("uses the default list when the account hasn't picked columns", () => {
		expect(changeLayout({}, resizeColumnChange({}, "stage", 120)).listColumns).toContainEqual({
			id: "stage",
			width: 120,
		});
	});

	it("keeps the width beside the list for a column only a view shows", () => {
		const layout = { listColumns: [{ id: "next" as const }] };
		const wider = changeLayout(layout, resizeColumnChange(layout, "lane", 300));
		expect(wider).toEqual({ listColumns: [{ id: "next" }], columnWidths: { lane: 300 } });
		expect(changeLayout(wider, resizeColumnChange(wider, "lane", null))).toEqual({ listColumns: [{ id: "next" }] });
	});

	it("drops a kept width once the list sets its own", () => {
		const layout = { listColumns: [{ id: "lane" as const }], columnWidths: { lane: 300 } };
		expect(changeLayout(layout, resizeColumnChange(layout, "lane", 250))).toEqual({
			listColumns: [{ id: "lane", width: 250 }],
		});
	});
});

describe("changeLayout and where Applications opens", () => {
	it("sets the tab and the List layout", () => {
		expect(changeLayout({}, { opensWith: "board" })).toEqual({ opensWith: "board" });
		expect(changeLayout({ opensWith: "board" }, { opensWith: "list", listLayout: "table" })).toEqual({
			opensWith: "list",
			listLayout: "table",
		});
	});

	it("keeps them through sort and column changes made on the Applications screen", () => {
		const layout = { opensWith: "calendar" as const, listLayout: "table" as const };
		expect(changeLayout(layout, { sort: { sort: "added", dir: "desc" } })).toEqual({
			...layout,
			sort: { sort: "added", dir: "desc" },
		});
		expect(changeLayout(layout, { listColumns: [{ id: "next" }] })).toEqual({
			...layout,
			listColumns: [{ id: "next" }],
		});
		expect(changeLayout(layout, resizeColumnChange(layout, "lane", 300))).toMatchObject(layout);
	});
});

describe("saveLayoutChanges", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		auth.sessionFails = false;
		auth.updateUser.mockResolvedValue({ error: null });
	});

	it("applies the changes to the account's layout read just now, so a setting made elsewhere stays", async () => {
		// Open with was set to Board on another device after this tab loaded the account.
		auth.server = { opensWith: "board", listLayout: "table", listColumns: [{ id: "next" }] };
		const queryClient = new QueryClient();
		queryClient.setQueryData(sessionQueryKey, { user: { id: "alice", applicationsLayout: {} } });

		const saved = await saveLayoutChanges(queryClient, [{ sort: { sort: "added", dir: "desc" } }, { listColumns: [] }]);

		const expected = { opensWith: "board", listLayout: "table", listColumns: [], sort: { sort: "added", dir: "desc" } };
		expect(saved).toEqual(expected);
		expect(auth.updateUser).toHaveBeenCalledExactlyOnceWith({ applicationsLayout: expected });
		expect(queryClient.getQueryData<{ user: { applicationsLayout: unknown } }>(sessionQueryKey)?.user).toMatchObject({
			applicationsLayout: expected,
		});
	});

	it("says so and saves nothing when the account can't be read", async () => {
		auth.sessionFails = true;
		expect(await saveLayoutChanges(new QueryClient(), [{ opensWith: "list" }])).toBeNull();
		expect(auth.updateUser).not.toHaveBeenCalled();
		expect(toast.add).toHaveBeenCalledWith({
			type: "error",
			description: "Couldn't save the layout, so it's back to how it was.",
		});
	});

	it("says so when the write fails", async () => {
		auth.server = {};
		auth.updateUser.mockResolvedValue({ error: { status: 500, message: "down" } });
		expect(await saveLayoutChanges(new QueryClient(), [{ opensWith: "list" }])).toBeNull();
		expect(toast.add).toHaveBeenCalledOnce();
	});
});
