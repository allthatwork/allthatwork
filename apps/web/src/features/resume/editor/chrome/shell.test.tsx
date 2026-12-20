import type { ReactNode } from "react";
// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { useState } from "react";
import { Tabs } from "@reactive-resume/ui/components/tabs";
import { EditorFrame, PanelResizer, useEditorLayout } from "./shell";
import { useEditorStore } from "@/features/resume/editor/store";

const layoutApi = vi.hoisted(() => ({ breakpoint: "desktop" as "mobile" | "tablet" | "desktop" | "wide" }));
vi.mock("@/features/assistant/dock", async () => {
	const { useEditorStore: store } = await import("@/features/resume/editor/store");
	return {
		AssistantOverlay: ({ children }: { children: ReactNode }) =>
			store((state) => state.assistantOpen) ? <div data-testid="sheet">{children}</div> : null,
	};
});
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => layoutApi.breakpoint }));

function Harness({ initial, onCommit }: { initial: number; onCommit?: ((width: number) => void) | undefined }) {
	const [width, setWidth] = useState(initial);
	return (
		<PanelResizer
			width={width}
			onResize={setWidth}
			onCommit={(next) => {
				setWidth(next);
				onCommit?.(next);
			}}
		/>
	);
}

const renderResizer = (initial: number, onCommit?: (width: number) => void) => {
	i18n.load("en", {});
	i18n.activate("en");
	return render(
		<I18nProvider i18n={i18n}>
			<Harness initial={initial} onCommit={onCommit} />
		</I18nProvider>,
	);
};

afterEach(() => {
	vi.useRealTimers();
	layoutApi.breakpoint = "desktop";
	useEditorStore.getState().reset();
});

/** The editor as the resume and letter editors lay it out, with Dorel's panel open. */
function Editor() {
	const layout = useEditorLayout();
	return (
		<Tabs value="write">
			<EditorFrame
				editorLayout={layout}
				bar={null}
				mode="write"
				panelLabel="Content"
				panel={<p>Sections</p>}
				page={<p>Page</p>}
				assistant={<p>Dorel's panel</p>}
				mobile={<p>Phone views</p>}
			>
				{null}
			</EditorFrame>
		</Tabs>
	);
}

const showEditor = (breakpoint: typeof layoutApi.breakpoint, width: number) => {
	layoutApi.breakpoint = breakpoint;
	window.innerWidth = width;
	i18n.loadAndActivate({ locale: "en", messages: {} });
	useEditorStore.getState().setAssistantOpen(true);
	return render(
		<I18nProvider i18n={i18n}>
			<Editor />
		</I18nProvider>,
	);
};

describe("Dorel's panel in the editor", () => {
	it("docks at the end side at 1440px, beside the page, with Sections staying where it is", () => {
		const { container } = showEditor("wide", 1440);
		const slot = container.querySelector<HTMLElement>("#editor-panel");
		expect(slot).toHaveAttribute("data-panel", "write");
		expect(slot?.textContent).toBe("Sections");
		const dock = container.querySelector<HTMLElement>('[data-design="edock"]');
		expect(dock?.textContent).toBe("Dorel's panel");
		expect(dock?.style.width).toBe("400px");
		// Sections, the page, then Dorel: the end side.
		const body = dock?.parentElement;
		const order = [...(body?.children ?? [])].map(
			(child) => child.id || child.getAttribute("data-design") || child.getAttribute("role"),
		);
		expect(order).toEqual(["editor-panel", "separator", "main-content", "edock"]);
		expect(screen.queryByTestId("sheet")).toBeNull();
		// The page keeps its 480px beside both panels: a wide saved Sections width gives way.
		expect(body?.style.getPropertyValue("--editor-panel")).toContain("calc(100vw - 880px)");
	});

	it("takes the Sections panel's place at 1100px, as the assistant did", () => {
		const { container } = showEditor("desktop", 1100);
		const slot = container.querySelector<HTMLElement>("#editor-panel");
		expect(slot).toHaveAttribute("data-panel", "assistant");
		expect(slot?.textContent).toBe("Dorel's panel");
		expect(screen.queryByText("Sections")).toBeNull();
		expect(container.querySelector('[data-design="edock"]')).toBeNull();
		expect(slot?.parentElement?.style.getPropertyValue("--editor-panel")).toContain("calc(100vw - 480px)");
	});

	it("takes the panel's place on a tablet too", () => {
		const { container } = showEditor("tablet", 768);
		expect(container.querySelector("#editor-panel")).toHaveAttribute("data-panel", "assistant");
		expect(container.querySelector('[data-design="edock"]')).toBeNull();
	});

	it("fills the screen at 390px, over the phone's views", () => {
		const { container } = showEditor("mobile", 390);
		expect(screen.getByTestId("sheet").textContent).toBe("Dorel's panel");
		expect(container.querySelector("#editor-panel")).toBeNull();
		expect(container.querySelector('[data-design="edock"]')).toBeNull();
		// The editor under the sheet is out of reach until it closes.
		expect(screen.getByText("Phone views").closest("[inert]")).not.toBeNull();
		act(() => useEditorStore.getState().setAssistantOpen(false));
		expect(screen.getByText("Phone views").closest("[inert]")).toBeNull();
	});

	it("leaves the page the whole width again when closed at 1440px", () => {
		const { container } = showEditor("wide", 1440);
		act(() => useEditorStore.getState().setAssistantOpen(false));
		expect(container.querySelector('[data-design="edock"]')).toBeNull();
		expect(container.querySelector("#editor-panel")?.textContent).toBe("Sections");
	});
});

it("shows the panel's share of the screen while resizing with the keyboard, then hides it", async () => {
	window.innerWidth = 1200;
	const { container } = renderResizer(400);
	const separator = screen.getByRole("separator", { name: "Resize panel" });
	expect(separator).toHaveAttribute("aria-valuetext", "33% of the screen");
	expect(container.textContent).not.toContain("%");

	vi.useFakeTimers({ shouldAdvanceTime: true });
	separator.focus();
	await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
	// 400 + 96 = 496px of 1200px.
	expect(separator).toHaveAttribute("aria-valuenow", "496");
	expect(separator).toHaveAttribute("aria-valuetext", "41% of the screen");
	expect(container.textContent).toContain("41%");

	await act(async () => {
		vi.advanceTimersByTime(1000);
	});
	expect(container.textContent).not.toContain("41%");
});

it("reports the width the panel actually has when the window is too narrow for the saved width", () => {
	window.innerWidth = 1000;
	renderResizer(900);
	// The page keeps 480px, so the panel is 520px of 1000px.
	const separator = screen.getAllByRole("separator", { name: "Resize panel" }).at(-1);
	expect(separator).toHaveAttribute("aria-valuenow", "520");
	expect(separator).toHaveAttribute("aria-valuetext", "52% of the screen");
});

it("hides the splitter while the template gallery owns the panel's width, and restores it afterwards", async () => {
	window.innerWidth = 1200;
	i18n.load("en", {});
	i18n.activate("en");
	const layout = { layout: "desktop", pinnable: false, pinned: false, assistantPlace: "replace" } as const;
	const { container } = render(
		<I18nProvider i18n={i18n}>
			<Tabs value="design">
				<EditorFrame
					editorLayout={layout}
					bar={null}
					mode="design"
					panelLabel="Design"
					panel={<p>Design panel</p>}
					page={<p>Page</p>}
					assistant={null}
					mobile={null}
				>
					{null}
				</EditorFrame>
			</Tabs>
		</I18nProvider>,
	);
	const slot = container.querySelector<HTMLElement>("#editor-panel")?.parentElement;
	expect(slot?.style.getPropertyValue("--editor-panel")).toContain("400px");
	expect(screen.queryByRole("separator", { name: "Resize panel" })).not.toBeNull();

	await act(async () => {
		useEditorStore.setState({ panelWide: true });
	});
	expect(slot?.style.getPropertyValue("--editor-panel")).toBe("clamp(380px, 65vw, 936px)");
	expect(screen.queryByRole("separator", { name: "Resize panel" })).toBeNull();

	await act(async () => {
		useEditorStore.setState({ panelWide: false });
	});
	expect(slot?.style.getPropertyValue("--editor-panel")).toContain("400px");
	expect(screen.queryByRole("separator", { name: "Resize panel" })).not.toBeNull();
});

it("offers Narrower, Wider and Reset width from the separator's menu, for anyone who can't drag", async () => {
	window.innerWidth = 1200;
	const onCommit = vi.fn();
	renderResizer(400, onCommit);
	const separator = screen.getAllByRole("separator", { name: "Resize panel" }).at(-1);
	if (!separator) throw new Error("No separator");

	fireEvent.contextMenu(separator, { clientX: 400, clientY: 100 });
	expect(await screen.findByRole("menuitem", { name: "Reset width" })).toHaveAttribute("aria-disabled", "true");
	await userEvent.click(screen.getByRole("menuitem", { name: "Wider" }));
	// 400 + 96 = 496px, saved through the same path as a drag.
	expect(separator).toHaveAttribute("aria-valuenow", "496");
	expect(onCommit).toHaveBeenLastCalledWith(496);

	fireEvent.contextMenu(separator, { clientX: 400, clientY: 100 });
	await userEvent.click(await screen.findByRole("menuitem", { name: "Reset width" }));
	expect(separator).toHaveAttribute("aria-valuenow", "400");
	expect(onCommit).toHaveBeenLastCalledWith(400);

	fireEvent.contextMenu(separator, { clientX: 400, clientY: 100 });
	await userEvent.click(await screen.findByRole("menuitem", { name: "Narrower" }));
	// 400 - 96 is under the 360px minimum.
	expect(separator).toHaveAttribute("aria-valuenow", "360");
	expect(onCommit).toHaveBeenLastCalledWith(360);
});

it("keeps and saves the width a drag reached when the browser cancels it", () => {
	window.innerWidth = 1200;
	const onCommit = vi.fn();
	renderResizer(400, onCommit);
	const separator = screen.getAllByRole("separator", { name: "Resize panel" }).at(-1);
	if (!separator) throw new Error("No separator");

	fireEvent.pointerDown(separator, { button: 0, pointerId: 1, clientX: 400, clientY: 100 });
	fireEvent.pointerMove(separator, { pointerId: 1, clientX: 500, clientY: 100 });
	expect(separator).toHaveAttribute("aria-valuenow", "500");
	expect(onCommit).not.toHaveBeenCalled();

	fireEvent.pointerCancel(separator, { pointerId: 1 });
	expect(onCommit).toHaveBeenCalledExactlyOnceWith(500);
	// The drag is over: later moves and a lost capture change nothing.
	fireEvent.lostPointerCapture(separator, { pointerId: 1 });
	fireEvent.pointerMove(separator, { pointerId: 1, clientX: 700, clientY: 100 });
	expect(separator).toHaveAttribute("aria-valuenow", "500");
	expect(onCommit).toHaveBeenCalledOnce();

	// Losing the pointer capture without a release ends the drag too.
	fireEvent.pointerDown(separator, { button: 0, pointerId: 2, clientX: 500, clientY: 100 });
	fireEvent.pointerMove(separator, { pointerId: 2, clientX: 548, clientY: 100 });
	fireEvent.lostPointerCapture(separator, { pointerId: 2 });
	expect(onCommit).toHaveBeenLastCalledWith(548);
	fireEvent.pointerMove(separator, { pointerId: 2, clientX: 700, clientY: 100 });
	expect(separator).toHaveAttribute("aria-valuenow", "548");
});
