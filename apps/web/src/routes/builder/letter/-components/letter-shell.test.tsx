// @vitest-environment happy-dom
import type { CoverLetter } from "@reactive-resume/schema/cover-letter/data";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { useDraftPick } from "@/features/letters/draft-pick";
import { useLetterEditorStore } from "@/features/letters/store";
import { setAccountScope } from "@/libs/auth/account-scope";

const mocks = vi.hoisted(() => ({
	breakpoint: "mobile" as "mobile" | "wide",
	draft: vi.fn(),
	update: vi.fn(),
}));

vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => mocks.breakpoint }));
vi.mock("@/libs/orpc/client", () => {
	const none = { queryOptions: () => ({ queryKey: ["none"], queryFn: async () => [] }) };
	return {
		client: { coverLetters: { update: mocks.update } },
		streamClient: { coverLetters: { draft: mocks.draft } },
		orpc: { resume: { list: none }, coverLetters: { getVersion: none, listVersions: none } },
	};
});
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [] }),
}));
vi.mock("@/features/applications/use-application-lanes", () => ({ useApplicationLanes: () => ({ lanes: [] }) }));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({ hasUsableProvider: true, usableProviders: [], isUnavailable: false }),
}));
vi.mock("@/features/letters/compose", () => ({
	useLetterWords: () => ({ greeting: () => "Hi", teamGreeting: "Hi", signOff: "Regards", formatDate: String }),
	letterPageData: (letter: CoverLetter) => ({ ...letter.style, body: letter.content }),
}));
vi.mock("@/features/letters/use-letter-mode", () => ({
	useLetterMode: () => ["write", vi.fn()],
	useOpenLetterVersionFromUrl: vi.fn(),
	useOpenLetterAssistantFromUrl: vi.fn(),
}));
vi.mock("@/features/letters/webmcp", () => ({ useLetterWebMcpTools: vi.fn() }));
vi.mock("@/features/documents/new-documents", () => ({ useMarkDocumentOpened: vi.fn() }));
vi.mock("@/features/assistant/dock", () => ({ LetterAssistant: () => null, AssistantOverlay: () => null }));
vi.mock("@/features/resume/editor/write/rich-text-editor", () => ({ RichTextEditor: () => null }));
vi.mock("@/features/resume/preview/preview", () => ({
	ResumePreview: ({ data }: { data: { body: string } }) => <div data-testid="page">{data.body}</div>,
}));
vi.mock("./letter-bar", () => ({
	LetterBar: () => null,
	useDownloadLetter: () => ({ run: vi.fn() }),
	useLetterActions: vi.fn(),
}));
vi.mock("./download-sheet", () => ({
	LetterDownloadSheet: () => null,
	LetterHistoryPanel: () => null,
	LetterVersionBar: () => null,
}));
vi.mock("./design-panel", () => ({ LetterDesignPanel: () => null }));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
	...(await importOriginal()),
	getRouteApi: (() => ({ useParams: () => ({ coverLetterId: "letter" }) })) as never,
	Link: (({ children }: { children: ReactNode }) => <a href="/">{children}</a>) as never,
}));

const { LetterShell } = await import("./letter-shell");

const letter: CoverLetter = {
	id: "letter",
	name: "Letter",
	recipient: "",
	content: "",
	greeting: null,
	signOff: null,
	style: copyCoverLetterStyle(defaultResumeData),
	layout: "structured",
	recipientName: "",
	recipientCompany: "",
	letterDate: null,
	sourceResumeId: "resume",
	sourceApplicationId: null,
	senderLinked: true,
	designLinked: true,
	isLocked: false,
	revision: 1,
	createdAt: new Date(),
	updatedAt: new Date(),
};

const EARLIER = "The earlier draft has seven words here.";
const REVISED = "A shorter revision.";

const button = (name: string) => screen.getByRole("button", { name });
const tap = (name: string) => fireEvent.click(button(name));
/** Asks for a draft or a revision, and lets it finish. */
const ask = (name: string) => act(async () => void tap(name));
/** What the panel reads out, its place among the versions, and its length. */
const panelShows = (text: string, place: string, words: string) => {
	expect(screen.getByText(text, { selector: "[aria-live]" })).toBeTruthy();
	expect(screen.getByText(place)).toBeTruthy();
	expect(screen.getByText(words)).toBeTruthy();
};
const pageShows = (text: string) =>
	waitFor(() => expect(screen.getByTestId("page").textContent).toBe(`<p>${text}</p>`), { timeout: 2000 });

const openWithRevision = async () => {
	const view = render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<I18nProvider i18n={i18n}>
				<LetterShell />
			</I18nProvider>
		</QueryClientProvider>,
	);
	await ask("Draft from your resume");
	await ask("Shorter");
	panelShows(REVISED, "2 of 2", "3 words");
	return view;
};

beforeEach(() => {
	vi.clearAllMocks();
	sessionStorage.clear();
	i18n.loadAndActivate({ locale: "en", messages: {} });
	setAccountScope("account");
	useLetterEditorStore.getState().load(letter);
	mocks.draft.mockImplementation(async function* ({ variant }: { variant: string }) {
		yield variant === "draft" ? EARLIER : REVISED;
	});
	mocks.update.mockImplementation(async (input: object) => ({ ...letter, ...input, revision: 2 }));
});

afterEach(() => {
	cleanup();
	act(() => useLetterEditorStore.getState().reset());
});

describe("a draft's versions", () => {
	it("on a phone, Previous version shows the earlier text in Write and on Page, and Accept keeps it", async () => {
		mocks.breakpoint = "mobile";
		await openWithRevision();

		tap("Previous version");
		panelShows(EARLIER, "1 of 2", "7 words");

		tap("Page");
		// The phone shows one view at a time: the panel is gone while the page is up.
		expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
		await pageShows(EARLIER);

		tap("Write");
		panelShows(EARLIER, "1 of 2", "7 words");
		tap("Accept");
		expect(useLetterEditorStore.getState().letter?.content).toBe(`<p>${EARLIER}</p>`);
	});

	it.each(["mobile", "wide"] as const)("both arrows move the panel and the page together (%s)", async (breakpoint) => {
		mocks.breakpoint = breakpoint;
		await openWithRevision();
		await pageShows(REVISED);

		tap("Previous version");
		panelShows(EARLIER, "1 of 2", "7 words");
		await pageShows(EARLIER);
		expect(button("Previous version")).toHaveProperty("disabled", true);

		tap("Next version");
		panelShows(REVISED, "2 of 2", "3 words");
		await pageShows(REVISED);
		expect(button("Next version")).toHaveProperty("disabled", true);
	});

	it("a revision of the earlier version shows the new one, and leaving the editor forgets the pick", async () => {
		mocks.breakpoint = "mobile";
		const view = await openWithRevision();
		tap("Previous version");
		await ask("More personal");
		expect(mocks.draft).toHaveBeenLastCalledWith(
			expect.objectContaining({ variant: "personal", previous: EARLIER }),
			expect.anything(),
		);
		panelShows(REVISED, "3 of 3", "3 words");
		await pageShows(REVISED);

		tap("Previous version");
		expect(useDraftPick.getState().pick).not.toBeNull();
		view.unmount();
		expect(useDraftPick.getState().pick).toBeNull();
	});

	it("on a phone, Try again repeats the revision that failed after a look at Page, and a new draft starts over", async () => {
		mocks.breakpoint = "mobile";
		await openWithRevision();
		const fail = async function* () {
			yield* [];
			throw new Error("The provider is down.");
		};
		tap("Previous version");
		mocks.draft.mockImplementationOnce(fail);
		await ask("Shorter");
		tap("Page");
		tap("Write");
		await ask("Try again");
		expect(mocks.draft).toHaveBeenLastCalledWith(
			expect.objectContaining({ variant: "shorter", previous: EARLIER }),
			expect.anything(),
		);

		tap("Reject");
		mocks.draft.mockImplementationOnce(fail);
		await ask("Draft from your resume");
		await ask("Try again");
		expect(mocks.draft.mock.lastCall?.[0]).toMatchObject({ variant: "draft" });
		expect(mocks.draft.mock.lastCall?.[0]).not.toHaveProperty("previous");
	});
});
