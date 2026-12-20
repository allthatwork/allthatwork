// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";

const api = vi.hoisted(() => ({
	breakpoint: "wide" as "mobile" | "tablet" | "desktop" | "wide",
	pending: 0,
	closeHelp: vi.fn(),
}));

vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@reactive-resume/ui/components/kbd", async (original) => ({
	...(await original<typeof import("@reactive-resume/ui/components/kbd")>()),
	isApple: () => true,
}));
vi.mock("@/features/resume/editor/chrome", () => ({ BackLink: () => null, DrawerControls: () => null }));
vi.mock("@/features/resume/builder/draft", () => ({
	useResumeData: () => ({}),
	useResumeStore: (select: (state: { proposalApplications: object }) => unknown) =>
		select({ proposalApplications: {} }),
}));
vi.mock("@/features/resume/editor/proposals/proposals", () => ({
	pendingProposals: () => Array.from({ length: api.pending }),
}));
vi.mock("@/features/assistant/dock", () => ({ loadAssistantPanel: async () => ({}) }));
vi.mock("@/features/keyboard-shortcuts/store", () => ({
	showKeyboardShortcuts: () => {},
	useShortcutHelp: { getState: () => ({ close: api.closeHelp }) },
}));

const { EditorBarFrame } = await import("./bar");
const { useEditorStore } = await import("@/features/resume/editor/store");
const { closeAssistant, toggleAssistant } = await import("@/features/assistant/open");

const bar = (layout: "desktop" | "tablet" | "mobile" = "desktop") =>
	render(
		<I18nProvider i18n={i18n}>
			<EditorBarFrame layout={layout} pinnable={false} menu={null} modes={null}>
				{null}
			</EditorBarFrame>
			<section data-dorel-panel="" aria-label="Panel">
				<button type="button">Inside the panel</button>
			</section>
		</I18nProvider>,
	);
const dorel = () => screen.getByRole("button", { name: /^Dorel/ });
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	api.breakpoint = "wide";
	api.pending = 0;
	useEditorStore.getState().reset();
});
afterEach(cleanup);

describe("the editor's Dorel button", () => {
	it("shows the sparkle and the name from 1280px, opens the panel on This resume and closes it again", () => {
		bar();
		expect(dorel()).toHaveTextContent("Dorel");
		expect(dorel()).toHaveAttribute("aria-pressed", "false");
		expect(dorel()).toHaveAttribute("data-assistant-toggle");
		act(() => useEditorStore.setState({ assistantTab: "conversations" }));
		fireEvent.click(dorel());
		expect(useEditorStore.getState()).toMatchObject({ assistantOpen: true, assistantTab: "document" });
		expect(dorel()).toHaveAttribute("aria-pressed", "true");
		fireEvent.click(dorel());
		expect(useEditorStore.getState().assistantOpen).toBe(false);
	});

	it("is the icon alone below 1280px, named for screen readers", () => {
		api.breakpoint = "desktop";
		bar();
		expect(dorel()).toHaveAccessibleName("Dorel");
		expect(dorel().textContent).toBe("");
	});

	it("counts the edits waiting on the page, in its name too", () => {
		api.pending = 2;
		bar();
		expect(dorel()).toHaveAccessibleName("Dorel · 2 proposed");
		expect(dorel()).toHaveTextContent("2 proposed");
		cleanup();
		api.breakpoint = "tablet";
		bar("tablet");
		expect(dorel()).toHaveAccessibleName("Dorel · 2 proposed");
	});

	it("opens Dorel without leaving the download sheet or shortcut help over it", () => {
		useEditorStore.getState().setSheetTab("download");
		bar();
		fireEvent.keyDown(document, { key: "j", code: "KeyJ", ctrlKey: true });
		expect(api.closeHelp).toHaveBeenCalled();
		expect(useEditorStore.getState()).toMatchObject({ sheetTab: null, assistantOpen: true });
	});

	it("gets focus back when the panel closes from inside it", async () => {
		bar();
		fireEvent.click(dorel());
		expect(useEditorStore.getState().assistantFocus).toBe(true);
		screen.getByRole("button", { name: "Inside the panel" }).focus();
		closeAssistant();
		await act(frame);
		expect(dorel()).toHaveFocus();
	});

	it("leaves focus where it was when ⌘J closes the panel from the page", async () => {
		bar();
		toggleAssistant(true);
		expect(useEditorStore.getState()).toMatchObject({ assistantOpen: true, assistantInstant: true });
		const elsewhere = document.createElement("button");
		document.body.append(elsewhere);
		elsewhere.focus();
		toggleAssistant(true);
		await act(frame);
		expect(useEditorStore.getState().assistantOpen).toBe(false);
		expect(elsewhere).toHaveFocus();
		elsewhere.remove();
	});
});
