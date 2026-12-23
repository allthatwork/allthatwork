// @vitest-environment happy-dom
import type { SavedItem } from "../hooks";
import type { WorkspaceSearch } from "./shell";
import type { Application } from "@/features/applications/types";
import type { CareerWorkspace, WorkspaceTab } from "@reactive-resume/schema/career";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EMPTY_WORKSPACE, offerTermsSchema } from "@reactive-resume/schema/career";
import { isolate } from "@reactive-resume/utils/string";
import { Workspace } from "./shell";
import { useDorelPanel } from "@/features/dorel/store";
import { setAccountScope } from "@/libs/auth/account-scope";

const api = vi.hoisted(() => ({
	saved: vi.fn(),
	workspace: vi.fn(),
	documents: vi.fn(),
	save: vi.fn(),
	navigate: vi.fn(),
	timeZone: "UTC",
	threads: vi.fn(),
	lookup: vi.fn(),
	runs: vi.fn(),
	run: vi.fn(),
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, queryFn = async (): Promise<unknown> => [], mutationFn = vi.fn()) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({ queryKey: [name], queryFn, staleTime: Infinity }),
		mutationKey: () => [name],
		mutationOptions: () => ({ mutationFn }),
	});
	return {
		orpc: {
			applications: {
				update: endpoint("updateApplication"),
				getById: endpoint("application"),
				lanes: { get: endpoint("lanes", () => new Promise(() => {})) },
			},
			documents: {
				...endpoint("documents", api.documents),
				list: endpoint("documents", api.documents),
				linkApplication: endpoint("linkApplication"),
			},
			coverLetters: { create: endpoint("createLetter") },
			directory: { contacts: endpoint("contacts") },
			agent: {
				threads: {
					list: {
						...endpoint("threads", api.threads),
						queryOptions: ({ input }: { input?: { id: string } } = {}) =>
							input
								? { queryKey: ["threads", input.id], queryFn: () => api.lookup(input.id) }
								: { queryKey: ["threads"], queryFn: api.threads, staleTime: Infinity },
					},
				},
			},
			career: {
				answers: {
					list: endpoint("reviewedAnswers"),
					save: endpoint("saveAnswer"),
					reuse: endpoint("reuseAnswer"),
					delete: endpoint("deleteAnswer"),
				},
				stories: endpoint("stories"),
				workspace: endpoint("workspace", api.workspace),
				savedItems: endpoint("saved", api.saved),
				facts: endpoint("facts"),
				saveWorkspace: endpoint("save", undefined, api.save),
				submitApplication: endpoint("submit"),
				generate: endpoint("generate"),
			},
		},
		client: { career: { generate: vi.fn() }, runs: { forApplication: api.runs, get: api.run } },
	};
});
vi.mock("@/features/runs/build-steps", () => ({ BuildSteps: () => <p>The steps</p>, BuildProgress: () => null }));
vi.mock("@tanstack/react-router", () => ({
	createLink: (Component: React.ComponentType<{ children: ReactNode }>) => Component,
	useNavigate: () => api.navigate,
	useRouteContext: () => ({ session: { user: { id: "shell-user", timezone: api.timeZone } } }),
	useRouter: () => ({ state: { location: { state: { __TSR_index: 0 } } } }),
	Link: ({ children, params }: { children: ReactNode; params?: { applicationId?: string; tab?: string } }) => (
		<a href={`#${params?.applicationId ?? ""}/${params && "tab" in params ? (params.tab ?? "") : "apply"}`}>
			{children}
		</a>
	),
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => "desktop" }));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({ usableProviders: [], isLoading: false }),
}));
vi.mock("@/features/applications/use-application-actions", () => ({ useInvalidateApplications: () => vi.fn() }));
vi.mock("@/features/applications/components/application-notes", () => ({ ApplicationNotes: () => null }));
vi.mock("@/features/applications/components/interview-dialog", () => ({ InterviewDialog: () => null }));
vi.mock("@/features/applications/components/application-detail-sheet", () => ({ ApplicationDetailSheet: () => null }));
vi.mock("@/features/applications/components/application-form-sheet", () => ({ ApplicationFormSheet: () => null }));
vi.mock("@/features/applications/components/application-actions-menu", () => ({ ApplicationActionsMenu: () => null }));
vi.mock("./knowledge", () => ({ ApplicationKnowledge: () => null }));
vi.mock("./fit", () => ({ FitTab: () => null, AiNotice: () => null }));
vi.mock("./prepare", () => ({ PrepareTab: ({ version }: { version?: SavedItem }) => <p>{version?.data.kind}</p> }));
vi.mock("./practise", () => ({ PractiseTab: () => null }));
vi.mock("./debrief", () => ({ DebriefTab: () => null }));
vi.mock("./messages", () => ({ MessagesTab: () => null }));
vi.mock("./saved", () => ({ SavedTab: () => null }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));

const application: Application = {
	id: "shell-application",
	company: "Harbor",
	companyId: null,
	role: "Engineer",
	status: "saved",
	closedReason: null,
	coverLetterId: null,
	sentResumeVersionId: null,
	sentCoverLetterVersionId: null,
	sentCheckScore: null,
	requirements: [],
	location: null,
	salary: null,
	source: null,
	sourceUrl: null,
	notes: null,
	tags: [],
	contacts: [],
	activity: [],
	appliedAt: new Date("2026-10-08T12:00:00Z"),
	createdAt: new Date("2026-10-08T12:00:00Z"),
	updatedAt: new Date("2026-10-08T12:00:00Z"),
	resumeId: null,
	jobDescription: null,
	postingSource: null,
	closesAt: null,
	postingCheckedAt: null,
	postingClosedAt: null,
	postingFileUrl: null,
	postingFileName: null,
	matchScore: null,
	aiMetadata: null,
	resumeFileUrl: null,
	resumeFileName: null,
	coverLetterUrl: null,
	coverLetterName: null,
	followUpAt: null,
	followUpNote: null,
	foundBy: null,
	searchFit: null,
	searchNotes: null,
	searchAt: null,
	targetingBuildStatus: null,
	targetingNotes: null,
	targetingFit: null,
	targetingReviews: [],
	targetingPrimaryLane: null,
	targetingSecondaryLane: null,
	targetingAt: null,
	targetingQuestions: [],
};
const current: CareerWorkspace = {
	...EMPTY_WORKSPACE,
	answers: [{ id: "answer", question: "Why this role?", answer: "Current answer", factIds: [] }],
	checklist: [0],
};
const archive = (data: SavedItem["data"]): SavedItem =>
	({
		id: "saved-version",
		applicationId: application.id,
		interviewId: null,
		title: "Sent answers",
		data,
		evidence: { factIds: [], storyIds: [] },
		userId: "shell-user",
		updatedAt: application.updatedAt,
		jobId: null,
		inputVersion: "version",
		application: { company: "Harbor", role: "Engineer" },
		outdated: false,
		createdAt: application.createdAt,
	}) as SavedItem;
const answers = () => archive({ kind: "answers", answers: [{ question: "Why this role?", answer: "Sent answer" }] });
const clients: QueryClient[] = [];
function mount(
	version?: string,
	options: {
		workspace?: boolean;
		resumeId?: string;
		posting?: Partial<Application>;
		application?: Partial<Application>;
		overview?: boolean;
		tab?: WorkspaceTab;
		search?: WorkspaceSearch;
	} = {},
) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	clients.push(client);
	client.setQueryData(["application"], {
		...application,
		...options.posting,
		resumeId: options.resumeId ?? null,
		...options.application,
	});
	if (options.workspace !== false) client.setQueryData(["workspace"], structuredClone(current));
	const view = render(
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<Workspace
					applicationId={application.id}
					tab={options.overview ? undefined : (options.tab ?? "apply")}
					search={options.search ?? (version ? { version } : {})}
				/>
			</I18nProvider>
		</QueryClientProvider>,
	);
	return { ...view, client };
}
beforeEach(() => {
	vi.resetAllMocks();
	api.timeZone = "UTC";
	api.saved.mockResolvedValue([]);
	api.workspace.mockResolvedValue(current);
	api.documents.mockResolvedValue([]);
	api.save.mockResolvedValue(current);
	api.lookup.mockResolvedValue([]);
	api.runs.mockResolvedValue([]);
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
afterEach(() => {
	cleanup();
	clients.splice(0).forEach((client) => client.clear());
});

it("keeps a delayed or failed archive link out of the live editor and retries into read-only answers", async () => {
	let reject = (_error: Error) => {};
	api.saved.mockReturnValueOnce(
		new Promise((_resolve, fail) => {
			reject = fail;
		}),
	);
	mount("saved-version");
	expect(screen.getByText("Loading saved version…")).toHaveAttribute("role", "status");
	expect(screen.queryByRole("textbox", { name: "Why this role?" })).toBeNull();
	await act(async () => reject(new Error("Offline")));
	expect(await screen.findByRole("alert")).toHaveTextContent("This saved version couldn't be loaded");
	expect(screen.queryByRole("button", { name: "Mark as applied" })).toBeNull();
	api.saved.mockResolvedValue([answers()]);
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	expect(await screen.findByRole("heading", { name: "Why this role?" })).toBeTruthy();
	expect(screen.getByText("Sent answer", { exact: true })).toBeTruthy();
	expect(screen.queryByText("Current answer", { exact: true })).toBeNull();
	expect(screen.queryByRole("textbox")).toBeNull();
	expect(screen.queryByRole("button", { name: "Add a question from the form" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Mark as applied" })).toBeNull();
	expect(api.save).not.toHaveBeenCalled();
});

it("opens a saved resume review in Interview prep, read-only, and in no other tab", async () => {
	const review = archive({
		kind: "interview-review",
		headline: "Strong on delivery",
		resume: { source: "sent", name: "Resume", date: "2026-10-01T12:00:00Z" },
		reviewers: [],
		doubts: [],
		changes: [],
		changesNotShown: 0,
		storyIds: [],
		gaps: [],
		talkingPoints: [],
		missingFacts: [],
		emptyFields: [],
	});
	api.saved.mockResolvedValue([review]);
	mount("saved-version", { tab: "prepare" });
	expect(await screen.findByText("interview-review")).toBeVisible();
	expect(screen.getByText(/read-only$/)).toBeVisible();
	cleanup();
	mount("saved-version");
	expect(await screen.findByRole("alert")).toHaveTextContent("different tab");
});

it.each([
	{ name: "deleted", items: [], message: "no longer available" },
	{
		name: "wrong tab",
		items: [
			archive({
				kind: "reply",
				title: "Reply",
				message: "Hello",
				asks: [],
				unconfirmed: [],
				reply: "Thanks",
				changes: [],
				offer: null,
				applied: null,
			}),
		],
		message: "different tab",
	},
])("does not expose the current editor for a $name saved version", async ({ items, message }) => {
	api.saved.mockResolvedValue(items);
	mount("saved-version");
	expect(await screen.findByRole("alert")).toHaveTextContent(message);
	expect(screen.queryByRole("textbox", { name: "Why this role?" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Mark as applied" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Back to current" }));
	expect(api.navigate).toHaveBeenCalledWith(expect.objectContaining({ search: { version: undefined }, replace: true }));
});

it("opens a reach-out from the Library in Messages, read-only, and in no other tab", async () => {
	const outreach = archive({
		kind: "outreach",
		contactId: "contact",
		name: "Robin Ashgrove",
		intent: "team",
		linkedin: "Hi Robin",
		email: null,
		sent: null,
	});
	api.saved.mockResolvedValue([outreach]);
	const view = mount("saved-version", { tab: "messages" });
	expect(await screen.findByText("Hi Robin")).toBeTruthy();
	expect(screen.getByText(/read-only/)).toBeTruthy();
	expect(screen.getByText("Ask about the team")).toBeTruthy();
	view.unmount();
	mount("saved-version", { tab: "apply" });
	expect(await screen.findByText(/belongs to a different tab/)).toBeTruthy();
});

it("requires initial workspace data before exposing edits, with recovery after a failed load", async () => {
	let reject = (_error: Error) => {};
	api.workspace.mockReturnValueOnce(
		new Promise((_resolve, fail) => {
			reject = fail;
		}),
	);
	mount(undefined, { workspace: false });
	expect(screen.getByText("Loading workspace…")).toHaveAttribute("role", "status");
	expect(screen.queryByRole("button", { name: "Add a question from the form" })).toBeNull();
	await act(async () => reject(new Error("Offline")));
	expect(await screen.findByRole("alert")).toHaveTextContent("This workspace couldn't be loaded");
	expect(screen.queryByRole("button", { name: "Add a question from the form" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	expect(await screen.findByRole("textbox", { name: "Why this role?" })).toHaveValue("Current answer");
	expect(screen.getByText("0 of 3", { exact: true })).toBeTruthy();
	expect(
		screen.queryByRole("checkbox", { name: "Review the selected resume and cover letter in their editors." }),
	).toBeNull();
	expect(
		screen.getByRole("checkbox", { name: "Check every claim, date and result against your experience" }),
	).not.toBeChecked();
	expect(api.save).not.toHaveBeenCalled();
});

it("retains a typed answer if a background workspace refresh fails", async () => {
	const view = mount();
	const field = await screen.findByRole("textbox", { name: "Why this role?" });
	fireEvent.change(field, { target: { value: "My unsaved draft" } });
	api.workspace.mockRejectedValue(new Error("Offline"));
	await act(async () => {
		await view.client.refetchQueries({ queryKey: ["workspace"] });
		// Query observers hear about the failure on a later macrotask; let it reach the page before checking.
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(screen.getByRole("textbox", { name: "Why this role?" })).toBe(field);
	expect(field).toHaveValue("My unsaved draft");
});

it("explains a missing linked document during loading and offers retry after failure", async () => {
	let reject = (_error: Error) => {};
	api.documents.mockReturnValueOnce(
		new Promise((_resolve, fail) => {
			reject = fail;
		}),
	);
	api.documents.mockRejectedValue(new Error("Offline"));
	mount(undefined, { resumeId: "linked-resume" });
	expect(await screen.findByText("Loading linked documents…")).toHaveAttribute("role", "status");
	await act(async () => reject(new Error("Offline")));
	const details = within(screen.getByRole("region", { name: "Application preparation" }));
	expect(await details.findByRole("alert")).toHaveTextContent("Linked documents couldn't be loaded");
	const retry = await details.findByRole("button", { name: "Try again" });
	api.documents.mockResolvedValue([
		{ id: "linked-resume", type: "resume", name: "Harbor resume", editedAt: new Date("2026-11-07T09:00:00Z") },
	]);
	fireEvent.click(retry);
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Resume" })).toHaveTextContent("Harbor resume"));
});

it("opens the saved posting from the overview's header, like the application sheet does", async () => {
	mount(undefined, {
		posting: { sourceUrl: "https://jobs.example.com/1", jobDescription: "Build the observability platform." },
		overview: true,
	});
	fireEvent.click(await screen.findByRole("button", { name: "View posting" }));
	const dialog = await screen.findByRole("dialog");
	expect(dialog).toHaveTextContent("Build the observability platform.");
	expect(screen.getByRole("link", { name: "https://jobs.example.com/1" })).toHaveAttribute(
		"href",
		"https://jobs.example.com/1",
	);
});

it.each([
	{ kind: "linked", posting: { sourceUrl: "https://jobs.example.com/1" }, shown: "jobs.example.com/1 · saved Oct 8" },
	{ kind: "pasted", posting: { jobDescription: "Build things." }, shown: "Pasted posting · saved Oct 8" },
	{
		kind: "uploaded",
		posting: { postingFileUrl: "/uploads/posting.pdf", postingFileName: "harbor.pdf" },
		shown: "harbor.pdf · saved Oct 8",
	},
	{ kind: "missing", posting: { jobDescription: " " }, shown: "Add a posting" },
])("names a $kind posting in the overview's details", async ({ posting, shown }) => {
	mount(undefined, { posting, overview: true });
	const row = await screen.findByRole("button", { name: /^Posting/ });
	expect(row.textContent?.replace(/[\u2066-\u2069]/g, "")).toContain(shown);
});

it("keeps an unsaved posting scoped to its application", async () => {
	const { client } = mount();
	await screen.findByRole("textbox", { name: "Job description" });
	fireEvent.change(screen.getByRole("textbox", { name: "Job description" }), {
		target: { value: "Only for Harbor" },
	});
	act(() => {
		client.setQueryData(["application"], { ...application, id: "other-application", company: "Tidewater" });
	});
	// Query observers render the new application on a later macrotask; wait for it instead of racing it.
	await screen.findAllByText(/Tidewater/);
	expect(screen.getByRole("textbox", { name: "Job description" })).toHaveValue("");
	expect(screen.getByRole("button", { name: "Save posting" })).toBeDisabled();
});

it("keeps unavailable document edits out of the preparation panel and retries its document load", async () => {
	api.documents.mockRejectedValue(new Error("Offline"));
	mount(undefined, { resumeId: "linked-resume" });
	const preparation = within(await screen.findByRole("region", { name: "Application preparation" }));
	await preparation.findByRole("alert");
	api.documents.mockResolvedValue([]);
	fireEvent.click(preparation.getByRole("button", { name: "Try again" }));
	await preparation.findByText("Linked document unavailable. Choose another document or restore it from Trash.");
	expect(preparation.queryByRole("link", { name: "Edit resume" })).toBeNull();
});

it("gates contextual Compare offers during cold or failed saved-item reads and retries the same application", async () => {
	let fail = (_error: Error) => {};
	api.saved.mockReturnValueOnce(
		new Promise((_resolve, reject) => {
			fail = reject;
		}),
	);
	mount(undefined, { application: { status: "offer" }, overview: true });
	expect(screen.queryByRole("link", { name: "Compare offers" })).toBeNull();
	expect((screen.getByRole("button", { name: "Compare offers" }) as HTMLButtonElement).disabled).toBe(true);
	await act(async () => fail(new Error("Synthetic saved-items failure")));
	await screen.findAllByText(/Your saved data hasn't changed/);
	expect((screen.getByRole("button", { name: "Compare offers" }) as HTMLButtonElement).disabled).toBe(true);
	expect(screen.queryByRole("link", { name: "Compare offers" })).toBeNull();
	const alert = screen
		.getAllByRole("alert")
		.find((node) => node.textContent?.includes("Your saved data hasn't changed"));
	expect(alert).toBeDefined();
	if (!alert) throw new Error("Missing saved-items error");
	api.saved.mockResolvedValue([]);
	fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
	expect(await screen.findByRole("link", { name: "Compare offers" })).toBeTruthy();
});
it("workspace projects the logical follow-up day on the account clock", async () => {
	api.timeZone = "Pacific/Honolulu";
	mount(undefined, {
		application: {
			status: "applied",
			followUpAt: new Date("2030-01-03T00:00:00Z"),
			followUpDateOnly: true,
			followUpNote: "Logical date",
		},
		overview: true,
	});
	const section = screen.getByRole("heading", { name: "Logical date" }).closest("section");
	expect(section?.textContent).toContain("Jan 3");
});

it("leads the overview with asking someone they know, and keeps Check fit beside it", () => {
	const referralContact = { id: "nadia", name: "Nadia Amsel", position: "Manager", connectedOn: "2019-03-14" };
	const view = mount(undefined, { overview: true, application: { referralContact } });
	const heading = screen.getByRole("heading", { name: "Ask Nadia Amsel for a referral before you apply" });
	const section = within(heading.closest("section") as HTMLElement);
	expect(section.getByText(/connected Mar 14, 2019/)).toBeTruthy();
	expect(section.getAllByRole("button").map((button) => button.textContent)).toEqual(["Reach out", "Check fit"]);
	fireEvent.click(section.getByRole("button", { name: "Reach out" }));
	expect(api.navigate).toHaveBeenCalledWith(
		expect.objectContaining({
			params: { applicationId: application.id, tab: "messages" },
			search: { reach: "nadia" },
		}),
	);
	view.unmount();
	mount(undefined, { overview: true });
	expect(screen.getByRole("heading", { name: "Not applied yet" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Reach out" })).toBeNull();
});

it("says on the overview whom they last wrote to, unless a message came later", async () => {
	const wrote = (at: Date, isSent = true) => ({
		...archive({
			kind: "outreach",
			contactId: "nadia",
			name: "Nadia Amsel",
			intent: "team",
			linkedin: "Hi",
			email: null,
			sent: isSent ? { at: at.toISOString(), channel: "linkedin", text: "Hi" } : null,
		}),
		id: `wrote-${+at}`,
	});
	const reply = (createdAt: Date) => ({
		...archive({ kind: "reply", messages: [], draft: "Thanks", facts: [] } as unknown as SavedItem["data"]),
		createdAt,
	});
	const before = new Date("2026-10-09T12:00:00Z");
	const today = new Date();
	api.saved.mockResolvedValue([reply(application.createdAt), wrote(before), wrote(today, false)]);
	const view = mount(undefined, { overview: true });
	expect(await screen.findByText(`Wrote to ${isolate("Nadia Amsel")} Oct 9`)).toBeTruthy();
	view.unmount();
	api.saved.mockResolvedValue([wrote(before), wrote(today)]);
	const again = mount(undefined, { overview: true });
	expect(await screen.findByText(`Wrote to ${isolate("Nadia Amsel")} today`)).toBeTruthy();
	again.unmount();
	api.saved.mockResolvedValue([wrote(before), reply(today)]);
	mount(undefined, { overview: true });
	expect(await screen.findByText(/^Last message /)).toBeTruthy();
});

it("keeps the offer as the overview's next step when an interview is still on the timeline", async () => {
	mount(undefined, {
		overview: true,
		application: {
			status: "offer",
			activity: [
				{
					id: "future-round",
					type: "interview",
					at: new Date(Date.now() + 86_400_000),
					kind: "technical",
					durationMinutes: 60,
					participants: [],
					location: "Video call",
					notes: "",
					audience: "panel",
					timezone: "Europe/Lisbon",
				},
			],
		},
	});
	expect(await screen.findByRole("link", { name: "Compare offers" })).toBeTruthy();
	expect(screen.queryByRole("heading", { name: "Technical interview" })).toBeNull();
});

it("shows the current offer deadline in the rail and clears an older deadline when newer terms omit it", async () => {
	const dated = archive({
		kind: "offer",
		...offerTermsSchema.parse({
			currency: "EUR",
			period: "year",
			base: 95000,
			variable: null,
			respondBy: "2030-01-04T18:00:00Z",
		}),
	});
	api.saved.mockResolvedValue([dated]);
	const { client } = mount(undefined, { application: { status: "offer" } });
	expect(await screen.findByText("Offer · reply by Fri, Jan 4")).toBeTruthy();
	if (dated.data.kind !== "offer") throw new Error("Missing offer fixture");
	act(() =>
		client.setQueryData(["saved"], [{ ...dated, id: "newer-offer", data: { ...dated.data, respondBy: null } }, dated]),
	);
	await waitFor(() => expect(screen.queryByText(/Offer · reply by/)).toBeNull());
});

it("shows the day an application was sent in the rail on the account's day", async () => {
	// 22:30 on 5 December in New York, already 6 December in UTC, where this device is.
	api.timeZone = "America/New_York";
	const deviceZone = process.env.TZ;
	process.env.TZ = "UTC";
	onTestFinished(() => {
		if (deviceZone === undefined) delete process.env.TZ;
		else process.env.TZ = deviceZone;
	});
	const sent = new Date("2026-12-06T03:30:00Z");
	mount(undefined, {
		application: {
			status: "applied",
			appliedAt: sent,
			activity: [
				{ id: "saved", type: "stage", stage: "saved", at: new Date("2026-12-01T15:00:00Z") },
				{ id: "applied", type: "stage", stage: "applied", at: sent },
			],
		},
	});
	expect(await screen.findByText("Applied · Dec 5")).toBeTruthy();
	expect(document.body.textContent).not.toContain("Dec 6");
});

it("shows a day picked by hand on that day in the phone header and the overview, east of UTC too", async () => {
	// Applied on 7 December, picked by hand and stored at noon UTC: already 01:00 on the 8th in Auckland.
	api.timeZone = "Pacific/Auckland";
	const day = new Date("2026-12-07T12:00:00Z");
	mount(undefined, {
		overview: true,
		application: {
			status: "applied",
			appliedAt: day,
			activity: [{ id: "applied", type: "stage", stage: "applied", at: day }],
		},
	});
	expect(await screen.findByText("Stage 2 of 5 · since Dec 7")).toBeTruthy();
	expect(document.body.textContent).not.toContain("Dec 8");
});

describe("an old link to the coach", () => {
	const thread = (id: string, archivedAt: Date | null) => ({
		id,
		scope: "application",
		applicationId: application.id,
		archivedAt,
		lastMessageAt: application.createdAt,
	});
	beforeEach(() => {
		useDorelPanel.setState({ open: false, tab: "conversations", conversation: null });
		api.threads.mockResolvedValue([thread("live", null), thread("earlier", new Date("2026-11-01T12:00:00Z"))]);
	});

	it("opens the application with Dorel's panel on This application, then leaves the address", async () => {
		mount(undefined, { search: { coach: true } });
		await waitFor(() => expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "application" }));
		expect(api.navigate).toHaveBeenCalledWith(
			expect.objectContaining({
				search: { coach: undefined },
				params: { applicationId: application.id, tab: "apply" },
			}),
		);
	});

	it("opens on This application when it names the live conversation, or one that's gone", async () => {
		mount(undefined, { search: { coach: "live" } });
		await waitFor(() => expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "application" }));
		cleanup();
		useDorelPanel.setState({ open: false, tab: "conversations" });
		mount(undefined, { search: { coach: "deleted-since" } });
		await waitFor(() => expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "application" }));
	});

	it("ignores a conversation of another application, and opens this one's own", async () => {
		api.threads.mockResolvedValue([
			thread("live", null),
			{ ...thread("elsewhere", null), applicationId: "another-application" },
			{ ...thread("a-chat", null), scope: "career", applicationId: null },
		]);
		mount(undefined, { search: { coach: "elsewhere" } });
		await waitFor(() =>
			expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "application", conversation: null }),
		);
		cleanup();
		useDorelPanel.setState({ open: false, tab: "conversations" });
		mount(undefined, { search: { coach: "a-chat" } });
		await waitFor(() =>
			expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "application", conversation: null }),
		);
	});

	it("opens one of its conversations that is older than the list, looked up by its ID", async () => {
		api.lookup.mockResolvedValue([thread("years-old", new Date("2024-11-01T12:00:00Z"))]);
		mount(undefined, { search: { coach: "years-old" } });
		await waitFor(() =>
			expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "conversations", conversation: "years-old" }),
		);
		expect(api.lookup).toHaveBeenCalledExactlyOnceWith("years-old");
		expect(api.threads).toHaveBeenCalledOnce();
	});

	it("leaves a failed look-up to Conversations, which tries again and offers Retry", async () => {
		api.lookup.mockRejectedValue(new Error("offline"));
		mount(undefined, { search: { coach: "years-old" } });
		await waitFor(() =>
			expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "conversations", conversation: "years-old" }),
		);
	});

	it("opens an archived conversation it names under Conversations, read-only there", async () => {
		mount(undefined, { search: { coach: "earlier" } });
		await waitFor(() =>
			expect(useDorelPanel.getState()).toMatchObject({ open: true, tab: "conversations", conversation: "earlier" }),
		);
	});
});

it("links the company name back to the application overview from a tab", () => {
	mount();
	for (const link of screen.getAllByRole("link", { name: /Harbor/ })) {
		expect(link.getAttribute("href")).toBe("#shell-application/");
	}
});

describe("the waiting line's link to Build (?show=build)", () => {
	const run = {
		id: "run",
		applicationId: application.id,
		procedure: "resume-package",
		status: "failed",
		createdAt: application.createdAt,
		updatedAt: application.updatedAt,
		steps: [],
		display: { subject: { company: "Harbor", role: "Engineer" }, pause: null },
	};
	const scrolled = vi.fn();
	const left = () => api.navigate.mock.calls.filter(([to]) => "show" in to.search && to.search.show === undefined);
	beforeEach(() => {
		setAccountScope("shell-user");
		vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
			scrolled(this.getAttribute("aria-label"));
		});
		api.runs.mockResolvedValue([run]);
	});
	afterEach(() => {
		setAccountScope(null);
		vi.restoreAllMocks();
	});

	it("waits for Build to load, then moves focus and the page there and leaves the address, once", async () => {
		let answer = (_run: object) => {};
		api.run.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const { client } = mount(undefined, { overview: true, search: { show: "build", details: true } });
		await waitFor(() => expect(api.run).toHaveBeenCalled());
		expect(left()).toEqual([]);
		expect(scrolled).not.toHaveBeenCalled();
		await act(async () => answer(run));
		const build = await screen.findByRole("region", { name: "Build" });
		await waitFor(() => expect(build).toHaveFocus());
		expect(within(build).getByText("The steps")).toBeInTheDocument();
		expect(scrolled.mock.calls).toEqual([["Build"]]);
		expect(left()).toEqual([
			[
				{
					to: "/dashboard/applications/$applicationId/{-$tab}",
					params: { applicationId: application.id, tab: undefined },
					search: { show: undefined, details: true },
					replace: true,
					resetScroll: false,
				},
			],
		]);
		// The run is read again as it goes on; that never moves the page a second time.
		await act(() => client.refetchQueries({ queryKey: ["builds"] }));
		expect(scrolled).toHaveBeenCalledOnce();
		expect(left()).toHaveLength(1);
	});

	it("gives up quietly when the application has no build", async () => {
		api.runs.mockResolvedValue([]);
		mount(undefined, { overview: true, search: { show: "build" } });
		await waitFor(() => expect(left()).toHaveLength(1));
		expect(scrolled).not.toHaveBeenCalled();
		expect(screen.queryByRole("region", { name: "Build" })).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("only leaves the address on a tab, which has no Build", async () => {
		mount(undefined, { search: { show: "build" } });
		await waitFor(() => expect(left()).toHaveLength(1));
		expect(left()[0]?.[0].params).toEqual({ applicationId: application.id, tab: "apply" });
		expect(scrolled).not.toHaveBeenCalled();
	});

	it("stays where it is without the link", async () => {
		api.run.mockResolvedValue(run);
		mount(undefined, { overview: true });
		await screen.findByRole("region", { name: "Build" });
		expect(scrolled).not.toHaveBeenCalled();
		expect(left()).toEqual([]);
	});
});
