// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { clampSplit, SplitFrame } from "./split-frame";

let width = 1200;
let resize: (() => void) | undefined;

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	width = 1200;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: () => void) {
				resize = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split" ? width : 0;
	});
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		return this.dataset.design === "split"
			? ({ left: 0, right: width, top: 0, bottom: 800, width, height: 800, x: 0, y: 0 } as DOMRect)
			: ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 } as DOMRect);
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	localStorage.clear();
});

const frame = (props: Partial<Parameters<typeof SplitFrame>[0]> = {}) => (
	<div>
		<SplitFrame
			storageKey="split:account-1:applications"
			listLabel="Applications"
			detailLabel="Details"
			list={<button type="button">Row</button>}
			detail={<p>Detail</p>}
			detailOpen={false}
			{...props}
		/>
	</div>
);
const share = () => Number(screen.getByRole("separator", { name: "Resize panes" }).getAttribute("aria-valuenow"));
const columns = (container: HTMLElement) =>
	(container.querySelector("[data-design=split]") as HTMLElement).style.gridTemplateColumns;

it("holds the list to 30–52% and to 300px of list and 400px of detail", () => {
	expect(clampSplit(10, 1440)).toBe(30);
	expect(clampSplit(70, 1440)).toBe(52);
	expect(clampSplit(37, 1440)).toBe(37);
	// At 880px a 30% list would be 264px, under its 300px minimum.
	expect(clampSplit(30, 880)).toBeCloseTo(34.09, 1);
	// At 900px the detail needs 400px, so the list stops near 54.9% and then 52% wins.
	expect(clampSplit(60, 900)).toBe(52);
});

it("starts at 37%, steps 2% with the arrow keys, resets with Home and a double click, and remembers per key", () => {
	const onWideChange = vi.fn();
	const { container, unmount } = render(frame({ onWideChange }));
	expect(onWideChange).toHaveBeenLastCalledWith(true);
	expect(share()).toBe(37);
	expect(columns(container)).toBe("minmax(0, 37%) 6px minmax(0, 1fr)");
	const separator = screen.getByRole("separator", { name: "Resize panes" });
	expect(separator.getAttribute("tabindex")).toBe("0");
	expect(separator.getAttribute("aria-orientation")).toBe("vertical");
	fireEvent.keyDown(separator, { key: "ArrowRight" });
	fireEvent.keyDown(separator, { key: "ArrowRight" });
	expect(share()).toBe(41);
	fireEvent.keyDown(separator, { key: "ArrowLeft" });
	expect(share()).toBe(39);
	expect(localStorage.getItem("split:account-1:applications")).toBe("39");
	fireEvent.keyDown(separator, { key: "Home" });
	expect(share()).toBe(37);
	fireEvent.keyDown(separator, { key: "ArrowLeft" });
	expect(share()).toBe(35);
	fireEvent.doubleClick(separator);
	expect(share()).toBe(37);
	fireEvent.keyDown(separator, { key: "ArrowLeft" });
	unmount();

	// Another browser session of the same account and section reads it back; another section doesn't.
	render(frame());
	expect(share()).toBe(35);
	cleanup();
	render(frame({ storageKey: "split:account-1:directory" }));
	expect(share()).toBe(37);
});

it("drags the separator, clamped, and keeps the width only when the drag ends", () => {
	render(frame());
	const separator = screen.getByRole("separator", { name: "Resize panes" });
	separator.setPointerCapture = vi.fn();
	fireEvent.pointerDown(separator, { button: 0, pointerId: 1, clientX: 444 });
	fireEvent.pointerMove(separator, { pointerId: 1, clientX: 540 });
	expect(share()).toBe(45);
	expect(localStorage.getItem("split:account-1:applications")).toBeNull();
	fireEvent.pointerMove(separator, { pointerId: 1, clientX: 1100 });
	expect(share()).toBe(52);
	fireEvent.pointerUp(separator, { pointerId: 1, clientX: 1100 });
	expect(localStorage.getItem("split:account-1:applications")).toBe("52");
});

it("still resizes, in memory, when storage is blocked", () => {
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new DOMException("blocked", "QuotaExceededError");
	});
	render(frame({ storageKey: "split:blocked" }));
	fireEvent.keyDown(screen.getByRole("separator", { name: "Resize panes" }), { key: "ArrowRight" });
	expect(share()).toBe(39);
});

it("shows one pane under 880px: the list, or the detail while it's open", () => {
	width = 700;
	const onWideChange = vi.fn();
	const { rerender } = render(frame({ onWideChange }));
	expect(onWideChange).toHaveBeenLastCalledWith(false);
	expect(screen.queryByRole("separator")).toBeNull();
	expect(screen.getByRole("region", { name: "Applications" }).hidden).toBe(false);
	expect(screen.getByText("Detail").closest("section")?.hidden).toBe(true);
	rerender(frame({ onWideChange, detailOpen: true }));
	expect(screen.getByText("Row").closest("section")?.hidden).toBe(true);
	expect(screen.getByRole("region", { name: "Details" }).hidden).toBe(false);

	// Widening the window brings both panes back.
	width = 1300;
	act(() => resize?.());
	expect(onWideChange).toHaveBeenLastCalledWith(true);
	expect(screen.getByRole("region", { name: "Applications" }).hidden).toBe(false);
	expect(screen.getByRole("region", { name: "Details" }).hidden).toBe(false);
});

it("lets the page decide when both panes show, whatever the frame's width", () => {
	width = 700;
	const onWideChange = vi.fn();
	const { rerender } = render(frame({ wide: true, onWideChange }));
	expect(screen.getByRole("separator", { name: "Resize panes" })).toBeTruthy();
	expect(onWideChange).toHaveBeenLastCalledWith(true);
	width = 1200;
	rerender(frame({ wide: false, onWideChange }));
	expect(screen.queryByRole("separator")).toBeNull();
	expect(onWideChange).toHaveBeenLastCalledWith(false);
});

it("keeps both panes at the threshold when their border takes two pixels inside it", () => {
	width = 880;
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(880);
	render(frame({ detailOpen: true }));
	expect(share()).toBe(37);
	width = 878;
	act(() => resize?.());
	expect(share()).toBe(37);
});

it("keeps what is absolute inside a pane from making the page taller", () => {
	width = 1300;
	render(frame({}));
	for (const name of ["Applications", "Details"]) expect(screen.getByRole("region", { name })).toHaveClass("relative");
});
