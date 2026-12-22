// @vitest-environment happy-dom
import type { LetterDraft } from "@/features/letters/store";
import type { CoverLetter } from "@reactive-resume/schema/cover-letter/data";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";

const state = vi.hoisted(() => ({
	letter: null as CoverLetter | null,
	draft: { phase: "idle" } as LetterDraft,
	status: "saved" as "saved" | "saving" | "error" | "conflict",
	changing: false,
	sessionId: "session",
	timeZone: "UTC",
	applications: [] as unknown[],
	versions: [] as unknown[],
	edit: vi.fn(),
	start: vi.fn(),
	changeBody: undefined as
		| ((
				html: string,
				options?: { newStep?: boolean; aiOperationIds?: string[]; removedAiOperationIds?: string[] },
		  ) => void)
		| undefined,
}));

vi.mock("@/features/letters/store", () => ({
	useLetterEditorStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), {
		getState: () => state,
	}),
	discardLetterDraft: vi.fn(),
	stopLetterDraft: vi.fn(),
	dismissLetterDraftFailure: vi.fn(),
	startLetterDraft: state.start,
}));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => state.applications }),
}));
vi.mock("@/features/applications/lanes", () => ({
	getDisplayLane: (_lanes: unknown, application: { status: string }) => ({ id: application.status }),
	getLaneLabel: (lane: { id: string }) => lane.id.charAt(0).toUpperCase() + lane.id.slice(1),
}));
vi.mock("@/features/applications/use-application-lanes", () => ({
	useApplicationLanes: () => ({ lanes: [], mode: "stages" }),
}));
vi.mock("@/features/assistant/provider-setup", () => ({ SetUpAi: () => null }));
vi.mock("@/features/letters/compose", () => ({
	useLetterWords: () => ({
		greeting: () => "Hi",
		teamGreeting: "Hi",
		signOff: "Regards",
		formatDate: (date: string) => date,
	}),
}));
vi.mock("@/features/letters/use-letter-mode", () => ({ useLetterMode: () => ["write", vi.fn()] }));
vi.mock("@/features/resume/editor/design/presets", () => ({
	ACCENTS: [],
	FONT_PAIRINGS: [],
	matchFontPairing: () => null,
	rgbaToHex: () => "#000000",
}));
vi.mock("@/features/resume/editor/write/fields", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/resume/editor/write/fields")>()),
	TextField: ({ label, disabled }: { label: ReactNode; disabled?: boolean }) => (
		<label>
			{label}
			<input disabled={disabled} />
		</label>
	),
	validateEmail: () => null,
}));
vi.mock("@/features/resume/editor/write/rich-text-editor", () => ({
	RichTextEditor: ({
		label,
		disabled,
		onChange,
	}: {
		label: ReactNode;
		disabled?: boolean;
		onChange: typeof state.changeBody;
	}) => {
		if (label === "Letter body") state.changeBody = onChange;
		return (
			<label>
				{label}
				<textarea disabled={disabled} />
			</label>
		);
	},
}));
vi.mock("@/features/settings/integrations/ai-provider-load-state", () => ({ AiProviderLoadState: () => null }));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({ hasUsableProvider: false, usableProviders: [], isUnavailable: true }),
}));
vi.mock("@/dialogs/resume/template/data", () => ({
	templates: new Proxy({}, { get: () => ({ name: "Template" }) }),
}));
vi.mock("@/libs/orpc/client", () => ({
	client: { coverLetters: { update: vi.fn(), getById: vi.fn() } },
	orpc: {
		aiProviders: { list: { queryOptions: () => ({ queryKey: ["providers"], queryFn: async () => [] }) } },
		resume: { list: { queryOptions: () => ({ queryKey: ["resumes"], queryFn: async () => [] }) } },
		documents: { list: { queryOptions: () => ({ queryKey: ["documents"], queryFn: async () => [] }) } },
		coverLetters: {
			listVersions: { queryOptions: () => ({ queryKey: ["versions"], queryFn: async () => state.versions }) },
		},
	},
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("./letter-bar", () => ({ useLetterActions: () => ({ duplicate: vi.fn(), setLocked: vi.fn() }) }));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
	...(await importOriginal()),
	useRouteContext: (() => ({ session: { user: { timezone: state.timeZone } } })) as never,
	Link: (({ children }: { children: ReactNode }) => <a href="/">{children}</a>) as never,
}));

const { LetterWritePanel } = await import("./write-panel");

const letter: CoverLetter = {
	id: "letter",
	name: "Letter",
	recipient: "<p>Hiring team</p>",
	content: "<p>Saved</p>",
	greeting: "Hello,",
	signOff: "Regards,",
	style: copyCoverLetterStyle(defaultResumeData),
	layout: "structured",
	recipientName: "Rowan",
	recipientCompany: "Example",
	letterDate: "2026-10-31",
	sourceResumeId: "resume",
	sourceApplicationId: null,
	senderLinked: false,
	designLinked: true,
	isLocked: false,
	revision: 1,
	createdAt: new Date(),
	updatedAt: new Date(),
};

beforeEach(() => {
	vi.clearAllMocks();
	i18n.loadAndActivate({ locale: "en", messages: {} });
	state.letter = letter;
	state.draft = { phase: "idle" };
	state.status = "saved";
	state.changing = false;
	state.sessionId = "session";
	state.timeZone = "UTC";
	state.applications = [];
	state.versions = [];
	state.changeBody = undefined;
});

afterEach(cleanup);

function renderPanel() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<LetterWritePanel />
			</I18nProvider>
		</QueryClientProvider>,
	);
}

it("stops accepting typing while the letter changed elsewhere, without hiding the existing fields", () => {
	state.status = "conflict";
	renderPanel();

	expect(screen.getByText(/This letter changed in another tab/)).toBeTruthy();
	expect((screen.getByLabelText("Full name") as HTMLInputElement).closest("fieldset")?.disabled).toBe(true);
	expect((screen.getByLabelText("Email") as HTMLInputElement).closest("fieldset")?.disabled).toBe(true);

	cleanup();
	state.status = "saved";
	renderPanel();
	expect(screen.queryByText(/This letter changed in another tab/)).toBeNull();
	expect((screen.getByLabelText("Full name") as HTMLInputElement).closest("fieldset")?.disabled).toBe(false);
});

it("says when the server's AI budget starts again after a draft it stopped", () => {
	const data = { resetAt: "2027-01-01T00:00:00.000Z", timeZone: "UTC" };
	state.draft = {
		phase: "failed",
		versions: [],
		error: new ORPCError("AI_BUDGET_REACHED", { status: 429, data }),
		provider: "Server",
	};
	renderPanel();
	expect(screen.getByRole("alert").textContent).toContain(
		"You've used this month's AI budget on this server. It starts again on January 1. Nothing on the page changed.",
	);
});

it("accepts or revises the displayed earlier draft with its own request sources", () => {
	state.draft = {
		phase: "ready",
		text: "Newest draft",
		aiOperationIds: ["new-operation"],
		versions: [{ text: "Earlier draft", aiOperationIds: ["original-operation"] }],
	};
	renderPanel();
	fireEvent.click(screen.getByLabelText("Previous version"));
	fireEvent.click(screen.getByText("Shorter", { selector: "button" }));
	expect(state.start).toHaveBeenCalledWith("shorter", "Earlier draft", ["original-operation"]);
	fireEvent.click(screen.getByText("Accept", { selector: "button" }));
	expect(state.edit).toHaveBeenCalledWith({ content: "<p>Earlier draft</p>", aiOperationIds: ["original-operation"] });
});

it("shows each draft version's own note above Accept, and keeps only the text", () => {
	const newest = { text: "Newest", aiOperationIds: [], note: "Check Kafka." };
	state.draft = {
		...newest,
		phase: "ready",
		versions: [
			{ text: "First", aiOperationIds: [], note: "Check the team size." },
			{ text: "Second", aiOperationIds: [] },
		],
	};
	renderPanel();
	const note = screen.getByText("Check before accepting: Check Kafka.");
	const accept = screen.getByText("Accept", { selector: "button" });
	expect(note.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	fireEvent.click(screen.getByLabelText("Previous version"));
	expect(screen.queryByText(/Check before accepting/)).toBeNull();
	fireEvent.click(screen.getByLabelText("Previous version"));
	expect(screen.getByText("Check before accepting: Check the team size.")).toBeTruthy();
	fireEvent.click(screen.getByText("Accept", { selector: "button" }));
	expect(state.edit).toHaveBeenCalledWith({ content: "<p>First</p>", aiOperationIds: [] });

	cleanup();
	state.draft = { ...newest, phase: "streaming", versions: [] };
	renderPanel();
	expect(screen.queryByText(/Check before accepting/)).toBeNull();
	expect(screen.getByText(/^The draft is highlighted on the page\./)).toBeTruthy();
});

it("accepted Improve contributes sources without dropping the letter draft's original sources", () => {
	state.letter = { ...letter, aiOperationIds: ["original-operation"] };
	renderPanel();
	expect(state.changeBody).toBeTypeOf("function");
	state.changeBody?.("<p>Reviewed paragraph</p>", { newStep: true, aiOperationIds: ["reviewed-improve"] });
	expect(state.edit).toHaveBeenCalledExactlyOnceWith({
		content: "<p>Reviewed paragraph</p>",
		aiOperationIds: ["original-operation", "reviewed-improve"],
	});
	state.letter = { ...letter, aiOperationIds: ["original-operation", "reviewed-improve", "later-source"] };
	state.edit.mockClear();
	state.changeBody?.("<p>Saved</p>", { newStep: true, removedAiOperationIds: ["reviewed-improve"] });
	expect(state.edit).toHaveBeenCalledExactlyOnceWith({
		content: "<p>Saved</p>",
		aiOperationIds: ["original-operation", "later-source"],
	});
});

it("late Improve edit cannot write into another letter session", () => {
	renderPanel();
	const captured = state.changeBody;
	state.sessionId = "another-session";
	captured?.("<p>Wrong target</p>", { aiOperationIds: ["reviewed-improve"] });
	expect(state.edit).not.toHaveBeenCalled();
});

it("shows detached sender fields first and keeps changing the source resume available", () => {
	renderPanel();
	expect(screen.getByLabelText("Full name")).toBeTruthy();
	expect(screen.queryByRole("combobox", { name: "Resume" })).toBeNull();
	const change = screen.getByRole("button", { name: "Change resume" });
	expect(change.parentElement?.closest("button")).toBeNull();
	fireEvent.click(change);
	expect(screen.getByRole("combobox", { name: "Resume" })).toBeTruthy();
});

it("dates a sent letter and its sent version on the account's day, not the device's", async () => {
	// 01:00 on 7 December in Kiritimati (UTC+14): still the 6th in UTC and on a Pacific device.
	const sent = new Date("2026-12-06T11:00:00Z");
	state.timeZone = "Pacific/Kiritimati";
	state.letter = { ...letter, isLocked: true, sourceApplicationId: "application" };
	state.applications = [
		{
			id: "application",
			company: "Harbor Labs",
			role: "Platform engineer",
			status: "applied",
			appliedAt: sent,
			coverLetterId: "letter",
			sentCoverLetterVersionId: "version",
		},
	];
	state.versions = [{ id: "version", createdAt: sent }];
	renderPanel();
	expect(await screen.findByText(/sent to Harbor Labs on Dec 7\./)).toBeTruthy();
	expect(await screen.findByText(/Mon, Dec 7 · kept in History/)).toBeTruthy();
	expect(document.body.textContent).not.toContain("Dec 6");
});

it("says the letter wasn't sent once the job is past Saved, and not applied yet only at Saved", async () => {
	const job = {
		id: "application",
		company: "Harbor Labs",
		role: "Platform engineer",
		status: "applied",
		appliedAt: new Date("2026-12-06T11:00:00Z"),
		coverLetterId: "letter",
		sentCoverLetterVersionId: null,
	};
	state.letter = { ...letter, sourceApplicationId: "application" };
	state.applications = [job];
	renderPanel();
	expect(await screen.findByText("Applied · letter not sent")).toBeTruthy();
	expect(screen.queryByText(/not applied yet/)).toBeNull();

	cleanup();
	state.applications = [{ ...job, status: "saved", appliedAt: null }];
	renderPanel();
	expect(await screen.findByText("Saved · not applied yet")).toBeTruthy();
	expect(screen.queryByText(/letter not sent/)).toBeNull();
});
