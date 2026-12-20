// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Tabs } from "@reactive-resume/ui/components/tabs";
import { PageCanvas } from "./page-canvas";
import { toggleAssistant } from "@/features/assistant/open";
import { DrawerControls } from "@/features/resume/editor/chrome";
import { EditorFrame, useEditorLayout } from "@/features/resume/editor/chrome/shell";
import { useEditorStore } from "@/features/resume/editor/store";

vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => "tablet" }));
vi.mock("@/features/assistant/dock", () => ({ AssistantOverlay: () => null }));
vi.mock("@/features/resume/editor/use-editor-mode", () => ({ useEditorMode: () => ["write"] }));
vi.mock("@/features/resume/builder/draft", () => {
	const resume = {
		id: "sample",
		isLocked: false,
		data: { metadata: { page: { format: "a4" }, layout: { pages: [{}] } } },
	};
	return {
		useCurrentBuilderResumeSelector: (select: (value: typeof resume) => unknown) => select(resume),
		useResumeData: () => null,
		useResumeStore: () => [],
	};
});
vi.mock("@/features/resume/editor/chrome", async (original) => ({
	...(await original<typeof import("@/features/resume/editor/chrome")>()),
	usePageScale: () => ({ fitScale: 1, pageScale: 1 }),
	ZoomBar: () => null,
}));
vi.mock("@/features/resume/editor/design/fit", () => ({ useEffectiveResumePages: () => [] }));
vi.mock("@/features/resume/editor/check/page-layer", () => ({}));
vi.mock("@/features/resume/editor/check/parser-view", () => ({}));
vi.mock("@/features/resume/share/history-tab", () => ({}));
vi.mock("@/features/resume/preview/preview", () => ({ ResumePreview: () => <span data-kind="header">Name</span> }));

function TabletEditor() {
	const layout = useEditorLayout();
	return (
		<Tabs value="write">
			<EditorFrame
				editorLayout={layout}
				bar={
					<header>
						<DrawerControls pinnable={layout.pinnable} />
					</header>
				}
				mode="write"
				panelLabel="Content"
				panel={<p>Sections</p>}
				page={<PageCanvas />}
				assistant={<input aria-label="Message Dorel" />}
				mobile={null}
			>
				{null}
			</EditorFrame>
		</Tabs>
	);
}

function showTablet() {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	useEditorStore.setState({ selection: { kind: "header" } });
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<TabletEditor />
			</QueryClientProvider>
		</I18nProvider>,
	);
	return screen.getByRole("region", { name: "Resume page" });
}

afterEach(() => {
	cleanup();
	useEditorStore.getState().reset();
});

it("keeps Dorel and its draft visible on a blank tablet tap until the next toggle", () => {
	const page = showTablet();
	act(() => toggleAssistant(true));
	const draft = screen.getByRole("textbox", { name: "Message Dorel" });
	fireEvent.change(draft, { target: { value: "Keep this draft" } });
	fireEvent.pointerDown(page);
	expect(draft).toBeVisible();
	expect(draft).toHaveValue("Keep this draft");
	expect(useEditorStore.getState().selection).toEqual({ kind: "header" });
	act(() => toggleAssistant(true));
	expect(screen.getByText("Sections")).toBeVisible();
	act(() => toggleAssistant(true));
	expect(screen.getByRole("textbox")).toHaveValue("Keep this draft");
});

it("only offers the tablet drawer controls for the editor panel", () => {
	const page = showTablet();
	fireEvent.pointerDown(screen.getByText("Name"));
	expect(screen.getByText("Sections")).toBeVisible();
	fireEvent.pointerDown(page);
	expect(screen.queryByText("Sections")).toBeNull();
	expect(useEditorStore.getState().selection).toEqual({ kind: "header" });
	fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Show panel" }));
	expect(screen.getByText("Sections")).toBeVisible();
	act(() => toggleAssistant(true));
	expect(screen.queryByRole("button", { name: "Hide panel" })).toBeNull();
});
