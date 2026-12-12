// @vitest-environment happy-dom
import type { ApplicationSummary } from "./types";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { useOpenApplication } from "./use-open-application";

const row = (id: string) => ({ id }) as ApplicationSummary;
const A = row("a");
const B = row("b");

type Props = Parameters<typeof useOpenApplication>[0];
const mount = (props: Omit<Props, "openSheet">) => {
	const openSheet = vi.fn();
	const hook = renderHook((current: Omit<Props, "openSheet">) => useOpenApplication({ ...current, openSheet }), {
		initialProps: props,
	});
	return { ...hook, openSheet };
};

it("opens a role the Split list shows beside it, and any other in the sheet without touching the filters", () => {
	const { result, openSheet } = mount({ split: true, visible: [A], applications: [A, B] });
	act(() => result.current.open("a"));
	expect(result.current.request).toEqual({ id: "a" });
	expect(openSheet).not.toHaveBeenCalled();
	act(() => result.current.open("b"));
	expect(openSheet).toHaveBeenCalledWith("b");
	expect(result.current.request).toEqual({ id: "a" });
});

it("uses the sheet on the other views and in Table", () => {
	const { result, openSheet } = mount({ split: false, visible: [A], applications: [A] });
	act(() => result.current.open("a"));
	expect(openSheet).toHaveBeenCalledWith("a");
	expect(result.current.request).toBeNull();
});

it("drops a request when Split goes away, so switching views and back reopens nothing", () => {
	const { result, rerender } = mount({ split: true, visible: [A], applications: [A] });
	act(() => result.current.open("a"));
	rerender({ split: false, visible: [A], applications: [A] });
	expect(result.current.request).toBeNull();
	rerender({ split: true, visible: [A], applications: [A] });
	expect(result.current.request).toBeNull();
});

it("opens a job just saved once the list has it, beside the list when it matches", () => {
	const { result, rerender, openSheet } = mount({ split: true, visible: [A], applications: [A] });
	act(() => result.current.openWhenListed("b"));
	expect(result.current.request).toBeNull();
	expect(openSheet).not.toHaveBeenCalled();
	rerender({ split: true, visible: [A, B], applications: [A, B] });
	expect(result.current.request).toEqual({ id: "b" });
	expect(openSheet).not.toHaveBeenCalled();
	rerender({ split: true, visible: [A, B], applications: [A, B] });
	expect(result.current.request).toEqual({ id: "b" });
});

it("opens a job just saved that the filters hide in the sheet", () => {
	const { result, rerender, openSheet } = mount({ split: true, visible: [A], applications: [A] });
	act(() => result.current.openWhenListed("b"));
	rerender({ split: true, visible: [A], applications: [A, B] });
	expect(openSheet).toHaveBeenCalledWith("b");
	expect(result.current.request).toBeNull();
});
