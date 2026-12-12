// @vitest-environment happy-dom

import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_APPLICATION_VIEW_FILTERS } from "@reactive-resume/schema/applications/views";
import { pinnedViewsKey, readPinned, usePinnedViews } from "./use-pinned-views";

const view = (id: string): ApplicationView => ({
	id,
	name: id,
	filters: DEFAULT_APPLICATION_VIEW_FILTERS,
	layout: { sort: { sort: "updated", dir: "desc" }, listColumns: [] },
	isDefault: false,
	position: 0,
	createdAt: new Date(),
	updatedAt: new Date(),
});

afterEach(() => {
	window.localStorage.clear();
	vi.restoreAllMocks();
});

describe("readPinned", () => {
	it("treats missing, broken or wrong-shaped storage as no pins", () => {
		expect(readPinned("none")).toEqual([]);
		window.localStorage.setItem("broken", "{not json");
		expect(readPinned("broken")).toEqual([]);
		window.localStorage.setItem("object", JSON.stringify({ a: 1 }));
		expect(readPinned("object")).toEqual([]);
		window.localStorage.setItem("mixed", JSON.stringify(["a", 2, null, "a", "b"]));
		expect(readPinned("mixed")).toEqual(["a", "b"]);
	});
});

describe("usePinnedViews", () => {
	it("starts with no pins and saves pins per account on this device", () => {
		const { result } = renderHook(() => usePinnedViews("alex", undefined));
		expect(result.current.pinned).toEqual([]);

		act(() => result.current.toggle("v1"));
		act(() => result.current.toggle("v2"));
		expect(window.localStorage.getItem(pinnedViewsKey("alex"))).toBe(JSON.stringify(["v1", "v2"]));
		expect(renderHook(() => usePinnedViews("someone-else", undefined)).result.current.pinned).toEqual([]);

		act(() => result.current.toggle("v1"));
		expect(result.current.pinned).toEqual(["v2"]);
		expect(window.localStorage.getItem(pinnedViewsKey("alex"))).toBe(JSON.stringify(["v2"]));
	});

	it("drops deleted views only once the server's list has loaded, and stops writing after", () => {
		window.localStorage.setItem(pinnedViewsKey("alex"), JSON.stringify(["v1", "gone"]));
		let loaded: ApplicationView[] | undefined;
		const { result, rerender } = renderHook(() => usePinnedViews("alex", loaded));
		expect(result.current.pinned).toEqual(["v1", "gone"]);

		loaded = [view("v1"), view("v2")];
		const setItem = vi.spyOn(window.localStorage, "setItem");
		rerender();
		expect(result.current.pinned).toEqual(["v1"]);
		expect(window.localStorage.getItem(pinnedViewsKey("alex"))).toBe(JSON.stringify(["v1"]));
		rerender();
		expect(setItem).toHaveBeenCalledTimes(1);
	});

	it("keeps a pin another tab saved since this page opened", () => {
		const { result } = renderHook(() => usePinnedViews("alex", undefined));
		window.localStorage.setItem(pinnedViewsKey("alex"), JSON.stringify(["other-tab"]));
		act(() => result.current.toggle("v1"));
		expect(window.localStorage.getItem(pinnedViewsKey("alex"))).toBe(JSON.stringify(["other-tab", "v1"]));
	});

	it("unpins when this tab shows Unpin, even if another tab already unpinned it", () => {
		window.localStorage.setItem(pinnedViewsKey("alex"), JSON.stringify(["v1"]));
		const { result } = renderHook(() => usePinnedViews("alex", undefined));
		window.localStorage.setItem(pinnedViewsKey("alex"), JSON.stringify([]));
		act(() => result.current.toggle("v1"));
		expect(result.current.pinned).toEqual([]);
		expect(window.localStorage.getItem(pinnedViewsKey("alex"))).toBe(JSON.stringify([]));
	});

	it("prunes from what's stored, so a pin another tab removed isn't written back", () => {
		window.localStorage.setItem(pinnedViewsKey("alex"), JSON.stringify(["v1", "v2"]));
		let loaded: ApplicationView[] | undefined;
		const { rerender } = renderHook(() => usePinnedViews("alex", loaded));
		// Another tab unpins v1, then this tab gets a list without v2 (deleted).
		window.localStorage.setItem(pinnedViewsKey("alex"), JSON.stringify(["v2"]));
		loaded = [view("v1")];
		rerender();
		expect(window.localStorage.getItem(pinnedViewsKey("alex"))).toBe(JSON.stringify([]));
	});

	it("keeps pins for this visit and says so when storage can't be written", () => {
		vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
			throw new Error("QuotaExceededError");
		});
		const { result } = renderHook(() => usePinnedViews("alex", undefined));
		act(() => result.current.toggle("v1"));
		expect(result.current.pinned).toEqual(["v1"]);
		expect(result.current.unsaved).toBe(true);
	});
});
