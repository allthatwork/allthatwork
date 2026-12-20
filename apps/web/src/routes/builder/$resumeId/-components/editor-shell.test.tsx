// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { useState } from "react";
import { EditorShell } from "./editor-shell";

const setPaused = vi.fn();
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => "mobile" }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	getRouteApi: () => ({
		useSearch: () => ({}),
		useParams: () => ({ resumeId: "resume" }),
		useRouteContext: () => ({ session: { user: { id: "owner" } } }),
		useNavigate: () => vi.fn(),
	}),
	Outlet: () => <div>Preview</div>,
}));
vi.mock("@/features/resume/editor/use-editor-mode", () => ({ useEditorMode: () => useState("write") }));
vi.mock("@/features/resume/builder/draft", () => ({ usePreviewPausedStore: () => setPaused }));
vi.mock("@/features/resume/editor/write/write-panel", () => ({ WritePanel: () => <div>Content</div> }));
vi.mock("./design-panel", () => ({ DesignPanel: () => <div>Layout</div> }));
vi.mock("@/features/resume/share/share-panel", () => ({ SharePanel: () => <div>Sharing</div> }));
vi.mock("@/features/resume/editor/check/check-panel", () => ({ CheckPanel: () => null }));
vi.mock("@/features/resume/editor/check/page-layer", () => ({ IssueStepper: () => null }));
vi.mock("@/features/resume/editor/save-status", () => ({ OfflineBanner: () => null }));
vi.mock("@/features/resume/editor/write/rich-text-editor", () => ({ preloadRichTextEditor: vi.fn() }));
vi.mock("@/features/resume/editor/webmcp", () => ({ useResumeWebMcpTools: vi.fn() }));
vi.mock("@/features/resume/share/history-tab", () => ({}));
vi.mock("@/features/assistant/dock", () => ({ AssistantOverlay: () => null, ResumeAssistant: () => null }));
vi.mock("@/features/assistant/handoff", () => ({ takeAssistantHandoff: vi.fn() }));
vi.mock("@/features/assistant/open", () => ({}));
vi.mock("@/features/assistant/use-assistant-url", () => ({ useAssistantInUrl: vi.fn() }));
vi.mock("@/features/documents/new-documents", () => ({ useMarkDocumentOpened: vi.fn() }));
vi.mock("./download-sheet", () => ({ DownloadSheet: () => null }));
vi.mock("./editor-bar", () => ({ EditorBar: () => null }));
vi.mock("./use-editor-hotkeys", () => ({ useEditorHotkeys: vi.fn() }));

it("keeps the mobile skip target on the active panel and retains the preview between views", async () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	render(
		<I18nProvider i18n={i18n}>
			<EditorShell />
		</I18nProvider>,
	);

	const main = screen.getByRole("main");
	const preview = screen.getByText("Preview");
	expect(screen.getByRole("link", { name: "Skip to the page" })).toHaveAttribute("href", "#" + main.id);
	expect(main).toContainElement(screen.getByText("Content"));
	main.focus();
	expect(main).toHaveFocus();
	expect(setPaused).toHaveBeenLastCalledWith(true);

	fireEvent.click(screen.getByRole("button", { name: "Page" }));
	expect(main).toContainElement(preview);
	expect(screen.queryByText("Content")).toBeNull();
	expect(setPaused).toHaveBeenLastCalledWith(false);

	for (const [tab, content] of [
		["Design", "Layout"],
		["Share", "Sharing"],
	] as const) {
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: tab }));
		});
		expect(main).toContainElement(await screen.findByText(content));
		expect(setPaused).toHaveBeenLastCalledWith(true);
		expect(screen.getByText("Preview")).toBe(preview);
	}
});
