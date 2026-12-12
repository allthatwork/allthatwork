// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { readPreference, usePreference, writePreference } from "./device-preference";

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
	sessionStorage.clear();
});

it("keeps a choice for the session when the browser refuses storage", () => {
	const blocked = () => {
		throw new DOMException("blocked", "SecurityError");
	};
	const spies = [
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked),
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked),
	];
	expect(readPreference("blocked:a")).toBeNull();
	writePreference("blocked:a", "collapsed");
	expect(readPreference("blocked:a")).toBe("collapsed");
	for (const spy of spies) spy.mockRestore();
});

it("stores per key and kind, and re-renders every reader of the key on a change", () => {
	const { result } = renderHook(() => [usePreference("layout:a"), usePreference("layout:b")]);
	expect(result.current).toEqual([null, null]);
	act(() => writePreference("layout:a", "table"));
	expect(result.current).toEqual(["table", null]);
	expect(localStorage.getItem("layout:a")).toBe("table");
	act(() => writePreference("tab:a", "x", "sessionStorage"));
	expect(sessionStorage.getItem("tab:a")).toBe("x");
	expect(readPreference("tab:a")).toBeNull();
	act(() => writePreference("layout:a", null));
	expect(result.current).toEqual([null, null]);
	expect(localStorage.getItem("layout:a")).toBeNull();
});
