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
vi.mock("@/features/letters/store", () => ({
	useLetterEditorStore: (select: (state: unknown) => unknown) =>
		select({ letter: { content: "<p>Intro</p>" }, proposalApplications: {} }),
}));
vi.mock("@/features/resume/builder/draft", () => ({
	useIsResumeLocked: () => false,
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

const { useWindowStatus } = await import("@/features/dorel/window-state");
const { EditorBarFrame } = await import("./bar");
const { useEditorStore } = await import("@/features/resume/editor/store");
const { closeAssistant, toggleAssistant } = await import("@/features/assistant/open");

const bar = (layout: "desktop" | "tablet" | "mobile" = "desktop", kind: "resume" | "letter" = "resume") =>
	render(
		<I18nProvider i18n={i18n}>
			<EditorBarFrame kind={kind} layout={layout} pinnable={false} menu={null} modes={null}>
				{null}
			</EditorBarFrame>
			<section tabIndex={-1} data-dorel-panel="" aria-label="Panel">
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
	useWindowStatus.setState({ away: false });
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

it("uses the normal close control for editor details before opening the panel", () => {
	bar();
	const close = vi.fn();
	render(
		<div role="dialog" data-editor-dismissable="">
			<button type="button" data-slot="dialog-close" onClick={close}>
				Close
			</button>
		</div>,
	);
	fireEvent.keyDown(document, { key: "j", code: "KeyJ", ctrlKey: true });
	expect(close).toHaveBeenCalledOnce();
	expect(useEditorStore.getState().assistantOpen).toBe(true);
});
it.each(["dialog", "alertdialog"])("leaves a protected %s in charge of unsaved changes", (role) => {
	bar();
	const close = vi.fn();
	render(
		<div role={role}>
			<input defaultValue="Draft" />
			<button type="button" data-slot="dialog-close" onClick={close}>
				Close
			</button>
		</div>,
	);
	fireEvent.keyDown(document, { key: "j", code: "KeyJ", ctrlKey: true });
	expect(close).not.toHaveBeenCalled();
	expect(useEditorStore.getState().assistantOpen).toBe(false);
});
it("counts only pending edits in letter content without a resume", () => {
	const edit = {
		id: "edit",
		before: "<p>Intro</p>",
		after: "<p>Stronger</p>",
		target: { sectionId: "letter", field: "content" },
		location: "Letter",
		why: "Clear",
		status: "pending",
		source: "assistant",
	} as const;
	useEditorStore.setState({ assistantProposals: [edit, { ...edit, id: "rejected", status: "rejected" }] });
	bar("desktop", "letter");
	expect(dorel()).toHaveAccessibleName("Dorel · 1 proposed");
	expect(dorel()).toHaveTextContent("1 proposed");
});

it("allows the editor shortcut in a nonmodal download popover", () => {
	bar();
	const close = vi.fn();
	render(
		<button type="button" aria-expanded="true" data-editor-download="" onClick={close}>
			More
		</button>,
	);
	render(
		<div role="dialog" data-slot="popover-content">
			<input defaultValue="Saved name" />
		</div>,
	);
	fireEvent.keyDown(document, { key: "j", code: "KeyJ", ctrlKey: true });
	expect(close).toHaveBeenCalledOnce();
	expect(useEditorStore.getState().assistantOpen).toBe(true);
});

it("ignores a notification beside a modal and puts focus in the panel", async () => {
	bar();
	const close = vi.fn();
	render(
		<>
			<div role="dialog" data-slot="toast" aria-modal="false">
				Saved
			</div>
			<div role="dialog" data-editor-dismissable="">
				<button type="button" data-slot="dialog-close" onClick={close}>
					Close
				</button>
			</div>
		</>,
	);
	fireEvent.keyDown(document, { key: "j", code: "KeyJ", ctrlKey: true });
	await act(frame);
	expect(close).toHaveBeenCalledOnce();
	expect(useEditorStore.getState().assistantOpen).toBe(true);
	expect(screen.getByRole("region", { name: "Panel" })).toHaveFocus();
});

vi.mock("@tanstack/react-router", () => ({
	getRouteApi: () => ({ useSearch: () => ({}), useNavigate: () => vi.fn() }),
}));
vi.mock("../check/use-check", async () => {
	const { defaultResumeData } = await import("@reactive-resume/schema/resume/default");
	const { lintResumeForAts } = await import("@reactive-resume/resume/ats");
	return { useCheck: () => ({ data: defaultResumeData, report: lintResumeForAts(defaultResumeData), issues: [] }) };
});
vi.mock("../check/actions", () => ({ useCheckActions: () => ({}) }));
vi.mock("../check/job-match", () => ({ JobMatchTab: () => null, useJobMatch: () => null }));
vi.mock("../check/writing-tab", () => ({ WritingTab: () => null }));
vi.mock("@/features/ats-checker/report/report-view", () => ({ AtsPdfReportView: () => null }));
vi.mock("@/features/ats-checker/run-ats-check", () => ({}));
vi.mock("@/features/resume/export/pdf-document", () => ({}));

it("closes the read-only exported PDF findings with the editor shortcut", async () => {
	const { CheckPanel } = await import("../check/check-panel");
	bar();
	useEditorStore.setState({
		exportReportOpen: true,
		exportCheck: { report: {} } as NonNullable<ReturnType<typeof useEditorStore.getState>["exportCheck"]>,
	});
	render(
		<I18nProvider i18n={i18n}>
			<CheckPanel />
		</I18nProvider>,
	);
	await screen.findByRole("dialog", { name: "The exported PDF" });
	fireEvent.keyDown(document, { key: "j", code: "KeyJ", ctrlKey: true });
	expect(useEditorStore.getState()).toMatchObject({ exportReportOpen: false, assistantOpen: true });
});

it.each(["resume", "letter"] as const)("sizes and describes the %s window tag at desktop width", (kind) => {
	api.breakpoint = "desktop";
	useWindowStatus.setState({ away: true });
	bar("desktop", kind);
	expect(dorel()).toHaveAccessibleDescription("In its own window");
	expect(dorel()).toHaveTextContent("In its own window");
	expect(dorel()).not.toHaveClass("size-9");
	act(() => useWindowStatus.setState({ away: false }));
	expect(dorel()).toHaveClass("size-9");
	expect(dorel()).not.toHaveAccessibleDescription();
});
