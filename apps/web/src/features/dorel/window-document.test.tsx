// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WindowLetter, WindowResume } from "./window-document";

const api = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@/libs/orpc/client", () => {
	const getById = { queryOptions: () => ({ queryKey: ["doc"], queryFn: api.load }) };
	return { orpc: { resume: { getById }, coverLetters: { getById } } };
});
vi.mock("@/features/assistant/assistant-panel", () => ({ AssistantPanel: () => null }));
vi.mock("@/features/assistant/document", () => ({ useLetterAssistantDocument: () => null }));
vi.mock("@/features/resume/builder/draft", () => ({
	useResumeStore: () => false,
	useResumeCleanup: () => {},
	useBuilderResumeUpdateSubscription: () => {},
}));
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});
it.each([WindowLetter, WindowResume])("offers retry and a safe dock for a missing document in %s", async (Panel) => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const recover = vi.fn();
	api.load.mockRejectedValue(new Error("Not found"));
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<Panel id="gone" dock={vi.fn()} recover={recover} />
			</QueryClientProvider>
		</I18nProvider>,
	);
	fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
	await screen.findByRole("alert");
	expect(api.load).toHaveBeenCalledTimes(2);
	fireEvent.click(screen.getByRole("button", { name: "Dock back" }));
	expect(recover).toHaveBeenCalledOnce();
});

it.each([WindowLetter, WindowResume])("docks the original selection while %s is loading", (Panel) => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const dock = vi.fn();
	const recover = vi.fn();
	api.load.mockReturnValue(new Promise(() => {}));
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<Panel id="loading" dock={dock} recover={recover} />
			</QueryClientProvider>
		</I18nProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Dock back" }));
	expect(dock).toHaveBeenCalledOnce();
	expect(recover).not.toHaveBeenCalled();
});
