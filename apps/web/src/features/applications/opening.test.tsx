// @vitest-environment happy-dom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { openingOf, readApplicationsLayout } from "@reactive-resume/schema/applications/layout";
import {
	fromNavigationState,
	isFromNavigation,
	listLayoutKey,
	openFromNavigation,
	resolveTab,
	useListLayout,
} from "./opening";

const auth = vi.hoisted(() => ({ updateUser: vi.fn() }));
vi.mock("@/libs/auth/client", () => ({ authClient: { updateUser: auth.updateUser } }));

const click = (init: Partial<MouseEvent> = {}) =>
	({
		defaultPrevented: false,
		button: 0,
		metaKey: false,
		ctrlKey: false,
		shiftKey: false,
		altKey: false,
		...init,
	}) as never;

beforeEach(() => {
	sessionStorage.clear();
	localStorage.clear();
	vi.clearAllMocks();
	window.history.replaceState(null, "", "/dashboard/documents");
});

describe("where Applications opens", () => {
	it("opens List in Split for an account that never chose", () => {
		const opening = openingOf(readApplicationsLayout(null));
		expect(resolveTab(undefined, opening.opensWith, false)).toBe("list");
		const { result } = renderHook(() => useListLayout("alice", opening.listLayout));
		expect(result.current[0]).toBe("split");
	});

	it("opens the setting's tab when the address names none", () => {
		expect(resolveTab(undefined, "board", false)).toBe("board");
		expect(resolveTab(undefined, "insights", false)).toBe("insights");
	});

	it("opens the tab an address names, whatever the setting", () => {
		expect(resolveTab("calendar", "board", false)).toBe("calendar");
		expect(resolveTab("board", "list", false)).toBe("board");
	});

	it("shows List in place of Board on a phone", () => {
		expect(resolveTab(undefined, "board", true)).toBe("list");
		expect(resolveTab("board", "calendar", true)).toBe("list");
		expect(resolveTab(undefined, "calendar", true)).toBe("calendar");
	});
});

describe("Table or Split", () => {
	it("starts from the setting's List layout", () => {
		const { result } = renderHook(() => useListLayout("alice", "table"));
		expect(result.current[0]).toBe("table");
	});

	it("picking Table lasts for the browser tab and leaves the setting alone", () => {
		const { result, rerender } = renderHook(({ setting }) => useListLayout("alice", setting), {
			initialProps: { setting: "split" as "split" | "table" },
		});
		act(() => result.current[1]("table"));
		expect(result.current[0]).toBe("table");
		expect(sessionStorage.getItem(listLayoutKey("alice"))).toBe("table");
		// Nothing is saved on the account or kept on the device.
		expect(auth.updateUser).not.toHaveBeenCalled();
		expect(localStorage.length).toBe(0);
		// The setting is still Split, and a new browser tab (fresh session storage) starts from it.
		rerender({ setting: "split" });
		expect(result.current[0]).toBe("table");
		sessionStorage.clear();
		const fresh = renderHook(() => useListLayout("alice", "split"));
		expect(fresh.result.current[0]).toBe("split");
	});

	it("keeps each account's pick apart", () => {
		const alice = renderHook(() => useListLayout("alice", "split"));
		act(() => alice.result.current[1]("table"));
		expect(renderHook(() => useListLayout("bob", "split")).result.current[0]).toBe("split");
	});

	it("no longer reads the old per-device choice", () => {
		localStorage.setItem("applications-layout:alice", "table");
		expect(renderHook(() => useListLayout("alice", "split")).result.current[0]).toBe("split");
	});

	it("choosing Applications in the navigation goes back to the setting", () => {
		const { result } = renderHook(() => useListLayout("alice", "split"));
		act(() => result.current[1]("table"));
		act(() => openFromNavigation("alice", click()));
		expect(result.current[0]).toBe("split");
		expect(sessionStorage.getItem(listLayoutKey("alice"))).toBeNull();
	});
});

describe("openFromNavigation", () => {
	it("the command palette, with no click, drops the tab's pick too", () => {
		sessionStorage.setItem(listLayoutKey("alice"), "table");
		openFromNavigation("alice");
		expect(sessionStorage.getItem(listLayoutKey("alice"))).toBeNull();
	});

	it("ignores a click that opens the link in another browser tab", () => {
		sessionStorage.setItem(listLayoutKey("alice"), "table");
		for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
			openFromNavigation("alice", click(init));
		}
		expect(sessionStorage.getItem(listLayoutKey("alice"))).toBe("table");
	});
});

describe("the navigation's history state", () => {
	it("marks the visit, so the last list's tab doesn't come back over the setting's", () => {
		expect(isFromNavigation(fromNavigationState)).toBe(true);
		expect(isFromNavigation({ ...fromNavigationState, __TSR_key: "k", __TSR_index: 3 })).toBe(true);
	});

	it("leaves any other visit unmarked: a link, Back, or a navigation a blocker stopped", () => {
		for (const state of [
			undefined,
			null,
			{},
			{ __TSR_key: "k", __TSR_index: 1 },
			{ applicationsFromNavigation: "yes" },
		])
			expect(isFromNavigation(state)).toBe(false);
	});
});
