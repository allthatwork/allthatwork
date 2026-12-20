// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";

const api = vi.hoisted(() => ({ open: true, id: "letter-1" }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [] }), useQueryClient: () => ({}) }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		coverLetters: { listVersions: { queryOptions: () => ({}) } },
		resume: { list: { queryOptions: () => ({}) } },
	},
}));
vi.mock("@/features/letters/store", () => ({
	useLetterEditorStore: (select: (state: unknown) => unknown) => select({ letter: { id: api.id } }),
}));
vi.mock("@/features/letters/export", () => ({ letterFileName: () => "Default" }));
vi.mock("@/features/resume/editor/chrome/download-sheet", () => ({
	DownloadSheetFrame: ({ tabs }: { tabs: { content: ReactNode }[] }) => (api.open ? tabs[0]?.content : null),
}));
vi.mock("@/features/resume/share/history-tab", () => ({ HistoryTimeline: () => null }));

const { LetterDownloadSheet } = await import("./download-sheet");

afterEach(cleanup);

it("keeps an edited export name when the shortcut closes the sheet, only for that letter", () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const view = () => (
		<I18nProvider i18n={i18n}>
			<LetterDownloadSheet />
		</I18nProvider>
	);
	const { rerender } = render(view());
	fireEvent.change(screen.getByRole("textbox"), { target: { value: "Edited name" } });
	api.open = false;
	rerender(view());
	expect(screen.queryByRole("textbox")).toBeNull();
	api.open = true;
	rerender(view());
	expect(screen.getByRole("textbox")).toHaveValue("Edited name");
	api.id = "letter-2";
	rerender(view());
	expect(screen.getByRole("textbox")).toHaveValue("Default");
});
