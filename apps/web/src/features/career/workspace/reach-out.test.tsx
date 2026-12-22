// @vitest-environment happy-dom
import type { SavedData, SavedItem } from "../hooks";
import type { WorkspaceSearch } from "./shell";
import type { Application } from "@/features/applications/types";
import type { OutreachIntent, WorkspaceTab } from "@reactive-resume/schema/career";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { isolate } from "@reactive-resume/utils/string";
import { ReachOut, ReachOutButton, ReachOutRecord } from "./reach-out";
import { DorelButtonPlaced } from "@/components/calm/page";
import { setAccountScope } from "@/libs/auth/account-scope";

const api = vi.hoisted(() => ({
	people: vi.fn(),
	saved: [] as unknown[],
	facts: [] as unknown[],
	generate: vi.fn(),
	mark: vi.fn(),
	copy: vi.fn(),
	toast: vi.fn(),
	ai: true,
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, queryFn: () => unknown = () => [], mutationFn: unknown = vi.fn()) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({ queryKey: [name], queryFn: async () => queryFn() }),
		mutationOptions: () => ({ mutationFn }),
	});
	return {
		orpc: {
			applications: { update: endpoint("update"), getById: endpoint("application") },
			directory: { contacts: endpoint("people", api.people) },
			career: {
				savedItems: endpoint("saved", () => api.saved),
				facts: endpoint("facts", () => api.facts),
				markOutreachSent: endpoint("mark", undefined, api.mark),
			},
		},
		client: { career: { generate: api.generate } },
	};
});
vi.mock("@tanstack/react-router", () => ({
	createLink: (Component: React.ComponentType<{ children: ReactNode }>) => Component,
	useNavigate: () => vi.fn(),
	useRouter: () => ({ state: { location: { pathname: "/messages" } } }),
	useSearch: () => ({}),
	useRouteContext: () => ({ session: { user: { id: "writer", timezone: "America/Los_Angeles" } } }),
	Link: ({ children, to, search }: { children: ReactNode; to: string; search?: object }) => (
		<a href={`${to}?${new URLSearchParams({ ...search }).toString()}`}>{children}</a>
	),
}));
vi.mock("@/features/settings/integrations/hooks/use-has-usable-ai-provider", () => ({
	useHasUsableAiProvider: () => ({
		usableProviders: api.ai ? [{ id: "provider", provider: "openai", label: "Test AI" }] : [],
		isLoading: false,
	}),
}));
vi.mock("@/features/applications/use-application-actions", () => ({ useInvalidateApplications: () => vi.fn() }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast } }));

const now = new Date("2026-12-15T18:00:00Z");
const contact = (id: string, values: object = {}) => ({
	id,
	name: "Nadia Amsel",
	firstName: "Nadia",
	lastName: "Amsel",
	position: "Engineering Manager",
	profileLinks: ["https://www.linkedin.com/in/nadia"],
	emails: ["nadia@halden.example"],
	phones: [],
	relationship: "Worked together at Kestrel Works",
	lookingForWork: false,
	connectedOn: "2019-03-14",
	lastContactedAt: new Date("2025-10-03T12:00:00Z"),
	...values,
});
const nadia = contact("nadia");
const tomas = contact("tomas", {
	name: "Tomas Brandt",
	firstName: "Tomas",
	lastName: "Brandt",
	position: "Staff Engineer",
	lookingForWork: true,
	emails: [],
	profileLinks: ["http://plain.example/tomas"],
	relationship: "",
	connectedOn: null,
	lastContactedAt: null,
});
const application = {
	id: "job",
	company: "Halden Robotics",
	role: "Platform Engineer",
	status: "saved",
	closedReason: null,
	activity: [],
	contacts: [],
	appliedAt: new Date("2026-12-14T12:00:00Z"),
	createdAt: new Date("2026-12-14T12:00:00Z"),
	followUpAt: null,
	followUpNote: null,
} as unknown as Application;
const draft = (id: string, patch: Partial<SavedData<"outreach">> = {}) =>
	({
		id,
		applicationId: "job",
		title: "Nadia Amsel",
		evidence: { factIds: ["f1", "gone"], storyIds: [] },
		createdAt: now,
		data: {
			kind: "outreach",
			contactId: "nadia",
			name: "Nadia Amsel",
			intent: "referral",
			linkedin: "Hi Nadia on LinkedIn",
			email: { subject: "The platform job", body: "Hi Nadia by email" },
			sent: null,
			...patch,
		},
	}) as unknown as SavedItem;
const sentNote = { at: "2026-12-15T17:00:00.000Z", channel: "linkedin" as const, text: "What I sent" };

const go = vi.fn();
type HarnessProps = { application?: Application; start?: true | string };
/** The address, which the workspace keeps: `go` moves between people and to what was just sent. */
function Harness({ application: shown = application, start = true }: HarnessProps) {
	const [reach, setReach] = useState<true | string>(start);
	return (
		<ReachOut
			application={shown}
			now={now}
			reach={reach}
			go={(tab: WorkspaceTab, search?: WorkspaceSearch) => {
				go(tab, search);
				if (search?.reach) setReach(search.reach);
			}}
		/>
	);
}
const mount = (children: ReactNode) => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const view = render(
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<DorelButtonPlaced value>{children}</DorelButtonPlaced>
			</I18nProvider>
		</QueryClientProvider>,
	);
	return { ...view, client };
};
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const message = () => screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your message" });

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ["Date"], now });
	api.ai = true;
	api.saved = [];
	api.facts = [
		{ id: "f1", text: "Moved 340 robots" },
		{ id: "f2", text: "Another fact" },
	];
	api.people.mockReturnValue([nadia, tomas]);
	api.copy.mockResolvedValue(undefined);
	vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: api.copy } });
	setAccountScope("writer");
	sessionStorage.clear();
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("before there's a draft", () => {
	it("arrives with the person and the question filled in, and asks AI only when told to", async () => {
		mount(<Harness />);
		expect(await button("Ask for a referral")).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText(`${isolate("Engineering Manager")} · connected Mar 14, 2019`)).toBeTruthy();
		expect(screen.getByText(/never their email or phone number/)).toBeTruthy();
		expect(screen.queryByText("What it draws on")).toBeNull();
		expect(api.generate).not.toHaveBeenCalled();

		let finish = (_: unknown) => {};
		api.generate.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		fireEvent.click(await button("Ask about the team"));
		fireEvent.click(await button("Write the draft"));
		// Who and what stay as they were asked for while it's written.
		expect(await button("Stop")).toBeTruthy();
		expect(await button("Reconnect first")).toBeDisabled();
		expect(await button("Change the person")).toBeDisabled();
		expect(api.generate.mock.calls[0]?.[0]).toMatchObject({
			applicationId: "job",
			task: { task: "outreach", contactId: "nadia", intent: "team" },
		});
		const written = draft("d1", { intent: "team" });
		api.saved = [written];
		finish({ item: written });
		expect((await message()).value).toBe("Hi Nadia on LinkedIn");
		expect(await button("Ask about the team")).toHaveAttribute("aria-pressed", "true");
	});

	it("says why it failed and tries again", async () => {
		api.generate.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ item: draft("d1") });
		mount(<Harness />);
		fireEvent.click(await button("Write the draft"));
		expect(await screen.findByRole("alert")).toHaveTextContent("offline");
		fireEvent.click(await button("Try again"));
		expect((await message()).value).toBe("Hi Nadia on LinkedIn");
		expect(api.generate).toHaveBeenCalledTimes(2);
	});

	it("stops, and leaves things as they were", async () => {
		api.generate.mockImplementation(
			(_input: unknown, { signal }: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError"))),
				),
		);
		mount(<Harness />);
		fireEvent.click(await button("Write the draft"));
		fireEvent.click(await button("Stop"));
		expect(await button("Write the draft")).toBeEnabled();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("asks for no referral once applied, and says why", async () => {
		mount(<Harness application={{ ...application, status: "applied" }} />);
		expect(await button("Ask about the team")).toHaveAttribute("aria-pressed", "true");
		expect(screen.queryByRole("button", { name: "Ask for a referral" })).toBeNull();
		expect(screen.getByText("You've applied already, and a referral helps only before that.")).toBeTruthy();
	});

	it("leaves their profile and address without AI", async () => {
		api.ai = false;
		mount(<Harness />);
		expect(await screen.findByText("Drafting a message needs AI.")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open profile" })).toHaveAttribute("href", nadia.profileLinks[0]);
		fireEvent.click(await button("Copy email address"));
		expect(api.copy).toHaveBeenCalledWith("nadia@halden.example");
		expect(screen.queryByRole("button", { name: "Write the draft" })).toBeNull();
	});

	it("keeps an earlier draft usable without AI", async () => {
		api.ai = false;
		api.saved = [draft("d1")];
		mount(<Harness />);
		expect((await message()).value).toBe("Hi Nadia on LinkedIn");
		expect(screen.queryByRole("button", { name: "Redraft" })).toBeNull();
		fireEvent.click(await button("Reconnect first"));
		expect(screen.queryByRole("button", { name: "Write the draft" })).toBeNull();
	});
});

describe("who it goes to", () => {
	it("lists people by last name, and moves to the one picked", async () => {
		mount(<Harness />);
		const change = await button("Change the person");
		fireEvent.click(change);
		expect(change).toHaveAttribute("aria-expanded", "true");
		expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["A1", "B1"]);
		const row = await button(/Tomas Brandt/);
		expect(row).toHaveTextContent("Looking for work");
		expect(row).toHaveTextContent("Not connected");
		expect(await button(/Nadia Amsel/)).toHaveAttribute("aria-pressed", "true");
		fireEvent.click(row);
		expect(go).toHaveBeenCalledWith("messages", { reach: "tomas" });
		expect(await screen.findByText(`${isolate("Staff Engineer")} · not connected on LinkedIn`)).toBeTruthy();
		expect(change).toHaveAttribute("aria-expanded", "false");
		expect(document.activeElement).toBe(change);
	});

	it("opens the person a link names, and offers no change when they're the only one", async () => {
		api.people.mockReturnValue([tomas]);
		mount(<Harness start="tomas" />);
		expect(await screen.findByRole("link", { name: "Tomas Brandt" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Change the person" })).toBeNull();
	});

	it("stays with the person shown when the list comes back in another order", async () => {
		api.saved = [draft("d1")];
		const client = mount(<Harness />).client;
		fireEvent.change(await message(), { target: { value: "Hi Nadia, edited" } });
		api.people.mockReturnValue([{ ...tomas, position: "Principal Engineer" }, nadia]);
		await act(() => client.invalidateQueries());
		expect(screen.getByRole("link", { name: "Nadia Amsel" })).toBeTruthy();
		expect((await message()).value).toBe("Hi Nadia, edited");
		// Nor does someone else take their place once they're gone.
		api.people.mockReturnValue([tomas]);
		await act(() => client.invalidateQueries());
		expect(await screen.findByRole("heading", { name: "This contact isn't available" })).toBeTruthy();
	});

	it("says so when a link names someone who isn't there, and offers the others", async () => {
		mount(<Harness start="deleted" />);
		expect(await screen.findByRole("heading", { name: "This contact isn't available" })).toBeTruthy();
		expect(screen.queryByText("Nadia Amsel")).toBeNull();
		fireEvent.click(await button("Reach out to someone else"));
		expect(go).toHaveBeenCalledWith("messages", { reach: true });
		expect(await button("Change the person")).toHaveAttribute("aria-expanded", "true");
	});

	it("waits for someone linked a moment ago instead of showing another person", async () => {
		const { client } = mount(<Harness start="priya" />);
		await screen.findByRole("heading", { name: "This contact isn't available" });
		let load = (_: unknown) => {};
		api.people.mockReturnValue(new Promise((resolve) => (load = resolve)));
		act(() => void client.invalidateQueries());
		await waitFor(() => expect(screen.queryByRole("heading", { name: "This contact isn't available" })).toBeNull());
		expect(screen.queryByRole("link", { name: "Nadia Amsel" })).toBeNull();
		load([nadia, contact("priya", { name: "Priya Anand", firstName: "Priya", lastName: "Anand" })]);
		expect(await screen.findByRole("link", { name: "Priya Anand" })).toBeTruthy();
	});

	it("points to the Directory when nobody is known there", async () => {
		api.people.mockReturnValue([]);
		mount(<Harness />);
		expect(
			await screen.findByRole("heading", { name: `You have no contacts at ${isolate("Halden Robotics")}` }),
		).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open Directory" })).toBeTruthy();
	});

	it("tries again when the people couldn't be loaded", async () => {
		api.people.mockImplementationOnce(() => {
			throw new Error("offline");
		});
		mount(<Harness />);
		fireEvent.click(await button("Try again"));
		expect(await screen.findByRole("link", { name: "Nadia Amsel" })).toBeTruthy();
	});

	it("points to the Library once the application is closed", async () => {
		mount(<Harness application={{ ...application, status: "closed" }} />);
		expect(await screen.findByRole("heading", { name: "This application is closed" })).toBeTruthy();
		fireEvent.click(await button("Open Library"));
		expect(go).toHaveBeenCalledWith("saved", undefined);
	});
});

describe("the draft", () => {
	it("is edited and copied as LinkedIn text or as an email, and says what it draws on", async () => {
		api.saved = [draft("d1"), draft("d0", { linkedin: "An older one" })];
		const view = mount(<Harness />);
		fireEvent.change(await message(), { target: { value: "Hi Nadia, edited" } });
		fireEvent.click(await button("Copy"));
		expect(api.copy).toHaveBeenLastCalledWith("Hi Nadia, edited");
		expect(await button("Copied")).toBeTruthy();
		// A LinkedIn message to a connection has no limit worth counting.
		expect(screen.queryByText(/invitation note/)).toBeNull();

		fireEvent.click(screen.getByRole("radio", { name: "Email" }));
		expect(screen.getByLabelText("Email address")).toHaveValue("nadia@halden.example");
		fireEvent.click(await button("Copy the address"));
		expect(api.copy).toHaveBeenLastCalledWith("nadia@halden.example");
		fireEvent.click(await button("Copy the subject"));
		expect(api.copy).toHaveBeenLastCalledWith("The platform job");
		fireEvent.click(await button("Copy"));
		expect(api.copy).toHaveBeenLastCalledWith("Hi Nadia by email");
		expect(screen.queryByRole("link", { name: "Open profile" })).toBeNull();

		const aside = within(screen.getByRole("complementary"));
		expect(aside.getByText("Worked together at Kestrel Works")).toBeTruthy();
		expect(aside.getByText("Oct 3, 2025")).toBeTruthy();
		expect(await aside.findByText("1 fact from Knowledge")).toBeTruthy();
		expect(aside.getByRole("link", { name: "Moved 340 robots" })).toHaveAttribute(
			"href",
			"/dashboard/career/knowledge/facts?highlight=f1",
		);

		// Edits outlast a reload.
		view.unmount();
		mount(<Harness />);
		expect((await message()).value).toBe("Hi Nadia, edited");
	});

	it("counts an invitation note against LinkedIn's limit, and says which address and link are missing", async () => {
		api.saved = [draft("d1", { contactId: "tomas", linkedin: "x".repeat(194), email: null })];
		mount(<Harness start="tomas" />);
		expect(await screen.findByText("194 of 200")).not.toHaveClass("text-danger-text");
		fireEvent.change(await message(), { target: { value: "x".repeat(201) } });
		expect(screen.getByText("201 of 200")).toHaveClass("text-danger-text");
		expect(screen.queryByRole("radio", { name: "Email" })).toBeNull();
		expect(screen.getByText(`No email address for ${isolate("Tomas")}.`)).toBeTruthy();
		// An http link isn't one to open.
		expect(screen.getByText(`No profile link for ${isolate("Tomas")}.`)).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Open profile" })).toBeNull();
		expect(screen.getAllByText("Not recorded")).toHaveLength(2);
	});

	it("opens a profile in a new tab that can't reach back", async () => {
		api.saved = [draft("d1")];
		mount(<Harness />);
		const link = await screen.findByRole("link", { name: "Open profile" });
		expect(link).toHaveAttribute("target", "_blank");
		expect(link).toHaveAttribute("rel", "noopener noreferrer");
	});
});

describe("marking it as sent", () => {
	const markable = (intent: OutreachIntent = "referral") => {
		api.saved = [draft("d1", { intent })];
		api.mark.mockImplementation(async ({ id, channel, text }: { id: string; channel: "email"; text: string }) => {
			const done = draft(id, { intent, sent: { at: now.toISOString(), channel, text } });
			api.saved = [done];
			return done;
		});
	};

	it("keeps the edited text with a reminder a week ahead, then shows what was sent", async () => {
		markable();
		mount(<Harness />);
		fireEvent.click(await screen.findByRole("radio", { name: "Email" }));
		fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Edited body" } });
		fireEvent.click(await button("Mark as sent"));
		const dialog = within(await screen.findByRole("dialog"));
		expect(dialog.getByText(/adds it to this job's timeline and/)).toHaveTextContent(isolate("Nadia"));
		expect(dialog.getByRole("radio", { name: "Email" })).toHaveAttribute("aria-checked", "true");
		expect(dialog.getByRole("switch", { name: "Remind me to follow up" })).toHaveAttribute("aria-checked", "true");
		expect(dialog.getByLabelText("Remind me on")).toHaveValue("2026-12-22");
		fireEvent.click(dialog.getByRole("button", { name: "Mark as sent" }));
		await waitFor(() => expect(go).toHaveBeenCalledWith("messages", { reach: "d1" }));
		expect(api.mark.mock.calls[0]?.[0]).toEqual({
			id: "d1",
			channel: "email",
			text: "The platform job\n\nEdited body",
			followUpAt: new Date("2026-12-22T00:00:00Z"),
			followUpNote: "Follow up with Nadia Amsel",
		});
		expect(await screen.findByText("sent today by email")).toBeTruthy();
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(api.toast).toHaveBeenCalledWith({ type: "success", description: "Marked as sent." });
		fireEvent.click(await button("Reach out to someone else"));
		expect(go).toHaveBeenLastCalledWith("messages", { reach: true });
		expect(await button("Change the person")).toHaveAttribute("aria-expanded", "true");
	});

	it("leaves a follow-up the job already has alone unless told to replace it", async () => {
		markable();
		const followed = { ...application, followUpAt: new Date("2026-12-17T17:00:00Z"), followUpDateOnly: false };
		mount(<Harness application={followed} />);
		fireEvent.click(await button("Mark as sent"));
		const dialog = within(await screen.findByRole("dialog"));
		const remind = dialog.getByRole("switch", { name: "Remind me to follow up" });
		expect(remind).toHaveAttribute("aria-checked", "false");
		expect(dialog.getByText(/^This job already has a follow-up on Thu, Dec 17\./)).toBeTruthy();
		expect(dialog.queryByLabelText("Remind me on")).toBeNull();
		fireEvent.click(dialog.getByRole("button", { name: "Mark as sent" }));
		await waitFor(() => expect(api.mark).toHaveBeenCalled());
		expect(api.mark.mock.calls[0]?.[0]).toEqual({ id: "d1", channel: "linkedin", text: "Hi Nadia on LinkedIn" });
	});

	it("keeps the draft and the dialog when it couldn't be saved, and marks nothing empty", async () => {
		markable();
		api.mark.mockRejectedValue(new Error("offline"));
		mount(<Harness />);
		fireEvent.click(await button("Mark as sent"));
		const dialog = within(await screen.findByRole("dialog"));
		fireEvent.click(dialog.getByRole("button", { name: "Mark as sent" }));
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" })));
		expect(go).not.toHaveBeenCalled();
		fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		fireEvent.change(await message(), { target: { value: "  " } });
		expect(await button("Mark as sent")).toBeDisabled();
		expect(await button("Copy")).toBeDisabled();
	});

	it("can't be marked or edited while a new draft is written over it", async () => {
		markable();
		api.generate.mockReturnValue(new Promise(() => {}));
		mount(<Harness />);
		fireEvent.click(await button("Redraft"));
		await waitFor(async () => expect(await button("Mark as sent")).toBeDisabled());
		expect(await message()).toHaveAttribute("readonly");
		fireEvent.click(screen.getByRole("radio", { name: "Email" }));
		expect(screen.getByLabelText("Subject")).toHaveAttribute("readonly");
		expect(screen.getByLabelText("Message")).toHaveAttribute("readonly");
	});

	it("records the text the dialog was opened on, also when a newer draft arrives behind it", async () => {
		markable();
		const { client } = mount(<Harness />);
		fireEvent.change(await message(), { target: { value: "What went out" } });
		fireEvent.click(await button("Mark as sent"));
		const dialog = within(await screen.findByRole("dialog"));
		api.saved = [draft("d2", { linkedin: "Never seen" }), draft("d1")];
		await act(() => client.invalidateQueries());
		await waitFor(() => expect(screen.getByLabelText("Your message")).toHaveValue("Never seen"));
		fireEvent.click(dialog.getByRole("button", { name: "Mark as sent" }));
		await waitFor(() => expect(api.mark).toHaveBeenCalled());
		expect(api.mark.mock.calls[0]?.[0]).toMatchObject({ id: "d1", text: "What went out" });
	});

	it("stays open while it's being recorded, and doesn't pull them back from another page", async () => {
		markable();
		let finish = (_: unknown) => {};
		api.mark.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const view = mount(<Harness />);
		fireEvent.click(await button("Mark as sent"));
		const dialog = within(await screen.findByRole("dialog"));
		fireEvent.click(dialog.getByRole("button", { name: "Mark as sent" }));
		await waitFor(() => expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled());
		fireEvent.click(dialog.getByRole("button", { name: "Close" }));
		fireEvent.keyDown(dialog.getByRole("button", { name: "Close" }), { key: "Escape" });
		expect(screen.getByRole("dialog")).toHaveAttribute("data-open");
		view.unmount();
		finish(draft("d1", { sent: sentNote }));
		await waitFor(() => expect(api.toast).toHaveBeenCalledWith({ type: "success", description: "Marked as sent." }));
		expect(go).not.toHaveBeenCalled();
	});

	it("marks no email that is only a subject", async () => {
		markable();
		mount(<Harness />);
		fireEvent.click(await screen.findByRole("radio", { name: "Email" }));
		fireEvent.change(screen.getByLabelText("Message"), { target: { value: " " } });
		expect(await button("Mark as sent")).toBeDisabled();
	});

	it("shows the reminder as the next step after a reload, with a way to change it", async () => {
		api.saved = [draft("d1", { sent: sentNote })];
		const reminded = {
			...application,
			followUpAt: new Date("2026-12-22T00:00:00Z"),
			followUpDateOnly: true,
			followUpNote: "Follow up with Nadia Amsel",
		};
		mount(<Harness application={reminded} start="d1" />);
		expect(await screen.findByText("sent today on LinkedIn")).toBeTruthy();
		expect(screen.getByText("What I sent")).toBeTruthy();
		const aside = within(screen.getByRole("complementary"));
		expect(aside.getByText("Follow up with Nadia Amsel")).toBeTruthy();
		expect(aside.getByText("Tue, Dec 22")).toBeTruthy();
		fireEvent.click(aside.getByRole("button", { name: "Edit the follow-up" }));
		expect(await screen.findByRole("dialog", { name: "Follow-up" })).toBeTruthy();
	});

	it("starts afresh for a person already written to", async () => {
		api.saved = [draft("d1", { sent: sentNote })];
		mount(<Harness start="nadia" />);
		expect(await button("Write the draft")).toBeTruthy();
	});
});

describe("from elsewhere", () => {
	it("opens from Messages only when there's someone to write to and the job is open", async () => {
		const view = mount(<ReachOutButton application={application} go={go} />);
		fireEvent.click(await button("Reach out"));
		expect(go).toHaveBeenCalledWith("messages", { reach: true });
		view.unmount();
		mount(<ReachOutButton application={{ ...application, status: "closed" }} go={go} />);
		api.people.mockReturnValue([]);
		mount(<ReachOutButton application={application} go={go} />);
		await waitFor(() => expect(api.people).toHaveBeenCalledTimes(3));
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("reads a message from the Library as it was kept, also when the contact is gone", async () => {
		const item = draft("d1", { sent: { ...sentNote, at: "2026-12-10T17:00:00.000Z" } });
		const view = mount(<ReachOutRecord application={application} item={item} now={now} />);
		expect(await screen.findByRole("link", { name: "Nadia Amsel" })).toBeTruthy();
		expect(screen.getByText("Ask for a referral")).toBeTruthy();
		expect(screen.getByText("sent Dec 10 on LinkedIn")).toBeTruthy();
		expect(screen.getByText("What I sent")).toBeTruthy();
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("button", { name: "Back to messages" })).toBeNull();
		view.unmount();

		api.people.mockReturnValue([]);
		mount(<ReachOutRecord application={application} item={draft("d2")} now={now} />);
		expect(await screen.findByText("not marked as sent")).toBeTruthy();
		expect(screen.getByText("Nadia Amsel")).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.getByText("Hi Nadia on LinkedIn")).toBeTruthy();
		expect(screen.getByText(/Hi Nadia by email/)).toBeTruthy();
	});
});
