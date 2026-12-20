// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { WindowLetter, WindowResume } from "./window-document";
import { windowKey, ownerKey } from "./window-state";
import { clearResumeDrafts, savePendingChanges, useResumeStore } from "@/features/resume/builder/draft";
import { setAccountScope, invalidateAccountScope } from "@/libs/auth/account-scope";

const api = vi.hoisted(() => ({ load: vi.fn(), update: vi.fn() }));
vi.mock("@/libs/orpc/client", () => {
	const getById = { queryOptions: () => ({ queryKey: ["doc"], queryFn: api.load }) };
	return { orpc: { resume: { getById, update: { call: api.update } }, coverLetters: { getById } } };
});
vi.mock("@/features/assistant/assistant-panel", () => ({ AssistantPanel: () => null }));
vi.mock("@/features/assistant/document", () => ({
	useLetterAssistantDocument: () => null,
	useResumeAssistantDocument: () => null,
}));
vi.mock("@/features/resume/builder/draft", async (original) => ({
	...(await original<typeof import("@/features/resume/builder/draft")>()),
	useResumeCleanup: () => {},
	useBuilderResumeUpdateSubscription: () => {},
}));
afterEach(() => {
	cleanup();
	clearResumeDrafts();
	invalidateAccountScope();
	localStorage.clear();
	sessionStorage.clear();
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

it.each(["same", "other", "changed revision"])("recovers only this popup's resume session (%s)", async (mode) => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const initial = {
		id: "resume",
		name: "Resume",
		slug: "resume",
		tags: [],
		isLocked: false,
		data: defaultResumeData,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	const store = useResumeStore.getState;
	setAccountScope("user");
	sessionStorage.setItem(ownerKey("user"), "mine");
	localStorage.setItem(windowKey("user"), JSON.stringify({ token: "mine", at: Date.now() }));
	const mount = () =>
		render(
			<I18nProvider i18n={i18n}>
				<QueryClientProvider client={new QueryClient()}>
					<WindowResume id={initial.id} dock={vi.fn()} recover={vi.fn()} />
				</QueryClientProvider>
			</I18nProvider>,
		);
	api.load.mockResolvedValue(initial);
	const first = mount();
	await waitFor(() => expect(store().isReady).toBe(true));
	act(() =>
		store().updateResumeData((data) => {
			data.basics.name = "Popup";
		}),
	);
	first.unmount();
	clearResumeDrafts();
	// A live editor with a newer pending write must never be claimed by the popup.
	store().initialize(initial, { windowSession: "other" });
	store().updateResumeData((data) => {
		data.basics.name = "Other popup";
	});
	clearResumeDrafts();
	const foreign = "reactive-resume:unsaved:resume:editor";
	const raw = JSON.stringify({
		data: { ...initial.data, basics: { ...initial.data.basics, name: "Live editor" } },
		storedAt: Date.now() + 1,
		baseUpdatedAt: initial.updatedAt,
	});
	localStorage.setItem(foreign, raw);
	if (mode === "other") {
		sessionStorage.setItem(ownerKey("user"), "new");
		localStorage.setItem(windowKey("user"), JSON.stringify({ token: "new", at: Date.now() }));
	}
	if (mode === "changed revision")
		api.load.mockResolvedValue({ ...initial, updatedAt: new Date(initial.updatedAt.getTime() + 1) });
	api.update.mockResolvedValue({
		...initial,
		data: { ...initial.data, basics: { ...initial.data.basics, name: "Popup" } },
	});
	mount();
	await waitFor(() => expect(store().isReady).toBe(true));
	expect(store().resume?.data.basics.name).toBe(mode === "other" ? initial.data.basics.name : "Popup");
	await act(async () => {
		expect(await savePendingChanges(initial.id)).toBe(mode !== "changed revision");
	});
	if (mode === "changed revision") expect(store().saveStatus).toBe("conflict");
	expect(api.update).toHaveBeenCalledTimes(mode === "same" ? 1 : 0);
	if (mode === "same")
		expect(api.update).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedUpdatedAt: initial.updatedAt,
				data: expect.objectContaining({ basics: expect.objectContaining({ name: "Popup" }) }),
			}),
			expect.anything(),
		);
	expect(localStorage.getItem(foreign)).toBe(raw);
});
