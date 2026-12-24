import type { ReactNode } from "react";
// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { Toaster } from "@reactive-resume/ui/components/toast";

type Resume = { id: string; name: string; state?: "archived" | "trashed" | "deleted"; application?: object };

/** The account on the "server", which reads and replaces the rules as the API does. */
const server = vi.hoisted(() => ({
	rules: {} as Record<string, unknown>,
	profile: {} as Record<string, unknown>,
	resumes: [] as Resume[],
	read: vi.fn(),
	save: vi.fn(),
	saveProfile: vi.fn(),
	toastError: vi.fn(),
}));

vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, read: (input?: Record<string, boolean>) => unknown) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: (options?: { input?: Record<string, boolean> }) => ({
			queryKey: options?.input ? [name, options.input] : [name],
			queryFn: async () => read(options?.input),
			retry: false,
		}),
	});
	const documents = (input: Record<string, boolean> = {}) => {
		const state = input.trashed ? "trashed" : input.archived ? "archived" : undefined;
		return server.resumes
			.filter((resume) => resume.state === state)
			.map((resume) => ({ type: "resume", application: null, ...resume }));
	};
	return {
		orpc: {
			career: {
				profile: endpoint("profile", () => server.profile),
				opportunities: endpoint("opportunities", () => []),
				leftOutRoles: endpoint("leftOutRoles", () => []),
				resumeRules: endpoint("resumeRules", () => server.read()),
			},
			documents: { list: endpoint("documents", documents) },
		},
		client: {
			career: { updateProfile: server.saveProfile, resumeRules: () => server.read(), saveResumeRules: server.save },
			documents: { list: async (input: Record<string, boolean>) => documents(input) },
		},
	};
});
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useRouteContext: () => ({ session: { user: { id: "rules-test-user" } } }),
	Link: ({ children }: { children: ReactNode }) => <a href="#test-link">{children}</a>,
}));
vi.mock("@/libs/error-message", async (original) => ({
	...(await original<typeof import("@/libs/error-message")>()),
	toastError: server.toastError,
}));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [], retry: false }),
}));
vi.mock("../frame", () => ({
	KnowledgeFrame: ({ actions, children }: { actions?: ReactNode; children: ReactNode }) => (
		<>
			<header>{actions}</header>
			{children}
		</>
	),
}));
vi.mock("../lane-marks-editor", () => ({ LaneMarksEditor: () => null }));
vi.mock("../../role-suggestions", () => ({ RoleSuggestions: () => null }));

import { PreferencesPage } from "../preferences";
import { WORDS } from "./lists";
import { RULE_LIMITS } from "./rules-store";
import { clearAccountData } from "@/libs/auth/clear-account-data";

/** One of each kind, with values this screen can't make itself. */
const EVERYTHING = {
	notes: ["Lead with outcomes.", "Spell out an acronym once."],
	rejectedClaims: [
		{ match: "managed a team of 30", regex: false, why: "It was 12.", instead: "managed a team of 12" },
		{ match: "\\bexpert (in|at)\\b", regex: true, why: "", instead: "" },
	],
	headlines: [
		{ lane: null, titleContains: "staff engineer", headline: "Staff platform engineer" },
		{ lane: "Cloud infrastructure", titleContains: "architect", headline: "Cloud engineer" },
		{ lane: "Data platform", titleContains: null, headline: "Data engineer" },
	],
	earliestRole: "2015-01",
	wordCaps: [
		{ section: "Summary", words: 60 },
		{ section: "awards", words: 40 },
	],
	lastPageFill: 0.875,
	approvedWordings: ["Cut deploy time from 40 minutes to 6."],
	baseResumeId: "platform",
};
const live = (id: unknown) =>
	server.resumes.some((resume) => resume.id === id && !["trashed", "deleted"].includes(resume.state ?? ""));
const put = (id: string, state: NonNullable<Resume["state"]>) => {
	server.resumes = server.resumes.map((resume) => (resume.id === id ? { ...resume, state } : resume));
};
/** The rules in the database, with a choice that a read would show as none. */
const stored = () => resumeRulesSchema.parse(server.rules);
const readRules = async () => {
	const rules = stored();
	return { ...rules, baseResumeId: live(rules.baseResumeId) ? rules.baseResumeId : null };
};
const saveRules = async (input: unknown) => {
	const rules = resumeRulesSchema.safeParse(input);
	if (!rules.success) throw new ORPCError("BAD_REQUEST", { message: "Input validation failed" });
	const { expected } = input as { expected?: unknown };
	if (expected && JSON.stringify(resumeRulesSchema.parse(expected)) !== JSON.stringify(await readRules()))
		throw new ORPCError("CONFLICT", { message: "The resume rules changed since they were read." });
	if (rules.data.baseResumeId && !live(rules.data.baseResumeId))
		throw new ORPCError("BAD_REQUEST", { message: "The base resume must be one of your resumes, not in Trash." });
	server.rules = structuredClone(rules.data);
	return rules.data;
};

let queryClient: QueryClient;
let page: ReturnType<typeof render>;

function mount() {
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const inside = (children: ReactNode) => (
		<QueryClientProvider client={queryClient}>
			<I18nProvider i18n={i18n}>
				<Toaster>{children}</Toaster>
			</I18nProvider>
		</QueryClientProvider>
	);
	page = render(inside(<PreferencesPage />));
	return {
		leave: () => page.rerender(inside(<p>Another page</p>)),
		back: () => page.rerender(inside(<PreferencesPage />)),
	};
}
/** Opens Preferences and waits for the rules. */
async function open(rules: object = {}) {
	server.rules = rules as Record<string, unknown>;
	const mounted = mount();
	await screen.findByRole("button", { name: /^Never claim/ });
	return mounted;
}
const section = () => screen.getByRole("region", { name: /^Resume rules/ });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const field = (name: string | RegExp) => screen.getByRole("textbox", { name });
const write = (name: string | RegExp, value: string) => fireEvent.change(field(name), { target: { value } });
const sheet = async (name: string) => {
	fireEvent.click(within(section()).getByRole("button", { name: new RegExp(`^${name}`) }));
	return screen.findByRole("dialog", { name });
};
const rowTitles = () =>
	within(screen.getByRole("list"))
		.getAllByRole("button", { name: /^Edit / })
		.map((edit) => edit.textContent);
const leaveField = (control: HTMLElement, value: string) => {
	fireEvent.focus(control);
	fireEvent.change(control, { target: { value } });
	fireEvent.blur(control);
};
const lastPage = () => screen.getByRole("spinbutton", { name: "Last page at least" });
const earliest = () => screen.getByRole("textbox", { name: "Earliest role shown" });
const startFrom = () => screen.getByRole("combobox", { name: "Start from" });
const start = async (name: string) => {
	fireEvent.click(startFrom());
	fireEvent.click(await screen.findByRole("option", { name }));
};
const settled = () => waitFor(() => expect(screen.getAllByText("Saved just now").length).toBeGreaterThan(0));
/** A save that waits until it's let go. */
const holdSave = () => {
	let go = () => {};
	server.save.mockImplementationOnce(async (input: unknown) => {
		await new Promise<void>((resolve) => (go = resolve));
		return saveRules(input);
	});
	return () => go();
};

beforeEach(() => {
	vi.resetAllMocks();
	server.read.mockImplementation(readRules);
	server.save.mockImplementation(saveRules);
	server.rules = {};
	server.profile = careerProfileDataSchema.parse({ lanes: ["Platform / reliability", "Cloud infrastructure"] });
	server.resumes = [
		{ id: "platform", name: "Platform resume" },
		{ id: "cloud", name: "Cloud resume" },
		{ id: "copy", name: "Copy for a job", application: { id: "a1" } },
	];
	localStorage.clear();
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
afterEach(() => {
	cleanup();
	queryClient.clear();
});

describe("what the section shows", () => {
	it("shows an account that never saved rules the defaults, and saves nothing by opening", async () => {
		const { leave } = await open();
		expect(startFrom()).toHaveTextContent("Dorel chooses");
		expect(earliest()).toHaveDisplayValue("");
		expect(lastPage()).toHaveDisplayValue("85");
		expect(within(section()).getAllByText("None yet")).toHaveLength(5);
		await sheet("Never claim");
		expect(screen.getByText("None yet.")).toBeVisible();
		press("Close");
		fireEvent.focus(lastPage());
		fireEvent.blur(lastPage());
		fireEvent.focus(earliest());
		fireEvent.blur(earliest());
		leave();
		await act(async () => {});
		expect(server.save).not.toHaveBeenCalled();
	});

	it("says what each list holds", async () => {
		await open(EVERYTHING);
		const rows = within(section())
			.getAllByRole("button")
			.map((row) => row.textContent);
		expect(rows).toEqual(
			expect.arrayContaining([
				"Rules in your words2 rules",
				"Never claim2 phrases",
				"Fixed headlines3 headlines",
				"Keep word for word1 text",
				"Word limits2 sections",
			]),
		);
	});

	it("adds one of each kind and stores them all", async () => {
		await open();
		await start("Cloud resume");
		leaveField(earliest(), "Jan 2015");
		leaveField(lastPage(), "90");

		await sheet("Rules in your words");
		press("Add rule");
		write("Rule", "Lead with outcomes.");
		press("Done");
		press("Close");
		await sheet("Never claim");
		press("Add phrase");
		write("Phrase", "led (a|the) team");
		fireEvent.click(screen.getByRole("checkbox", { name: "Treat the phrase as a regular expression" }));
		write(/^Why/, "I was one of three leads.");
		write(/^Say instead/, "helped lead");
		press("Done");
		press("Close");
		await sheet("Fixed headlines");
		press("Add headline");
		fireEvent.change(screen.getByRole("combobox", { name: "Lane" }), { target: { value: "Cloud infrastructure" } });
		write("Job title contains", "architect");
		write("Headline", "Cloud engineer");
		press("Done");
		press("Close");
		await sheet("Keep word for word");
		press("Add text");
		write("Text", "Cut deploy time from 40 minutes to 6.");
		press("Done");
		press("Close");
		await sheet("Word limits");
		press("Add limit");
		fireEvent.change(screen.getByRole("combobox", { name: "Section" }), { target: { value: "projects" } });
		fireEvent.change(screen.getByRole("spinbutton", { name: "At most" }), { target: { value: "120" } });
		press("Done");
		await settled();

		expect(stored()).toEqual({
			baseResumeId: "cloud",
			earliestRole: "2015-01",
			lastPageFill: 0.9,
			notes: ["Lead with outcomes."],
			rejectedClaims: [
				{ match: "led (a|the) team", regex: true, why: "I was one of three leads.", instead: "helped lead" },
			],
			headlines: [{ lane: "Cloud infrastructure", titleContains: "architect", headline: "Cloud engineer" }],
			approvedWordings: ["Cut deploy time from 40 minutes to 6."],
			wordCaps: [{ section: "projects", words: 120 }],
		});
	});

	it("keeps lists to what the schema takes", () => {
		const items = {
			notes: "Rule",
			rejectedClaims: { match: "x" },
			headlines: { lane: "x", headline: "x" },
			approvedWordings: "Text",
			wordCaps: { section: "x", words: 1 },
		};
		for (const [list, item] of Object.entries(items)) {
			const max = RULE_LIMITS[list as keyof typeof RULE_LIMITS];
			expect(resumeRulesSchema.safeParse({ [list]: Array(max).fill(item) }).success).toBe(true);
			expect(resumeRulesSchema.safeParse({ [list]: Array(max + 1).fill(item) }).success).toBe(false);
		}
		const words = (count: number) =>
			resumeRulesSchema.safeParse({ wordCaps: [{ section: "x", words: count }] }).success;
		expect([WORDS.min - 1, WORDS.min, WORDS.max, WORDS.max + 1].map(words)).toEqual([false, true, true, false]);
	});

	it("says a full list is full and hides Add", async () => {
		await open({ notes: Array.from({ length: 100 }, (_, index) => `Rule ${index}`) });
		await sheet("Rules in your words");
		expect(screen.getByText("You've reached 100 rules. Remove one to add another.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Add rule" })).toBeNull();
		press("Remove Rule 7");
		expect(button("Add rule")).toBeVisible();
	});

	it("offers only the sections a build writes, each once", async () => {
		await open(EVERYTHING);
		await sheet("Word limits");
		expect(rowTitles()).toEqual(["Summary", "awards"]);
		press("Add limit");
		const options = within(screen.getByRole("combobox", { name: "Section" })).getAllByRole("option");
		expect(options.map((option) => option.textContent)).toEqual(["Experience", "Projects", "Skills"]);
	});

	it("says every section has a limit when none is left to add", async () => {
		await open({ wordCaps: ["summary", "experience", "projects", "skills"].map((id) => ({ section: id, words: 50 })) });
		await sheet("Word limits");
		expect(screen.getByText("Every section has a limit.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Add limit" })).toBeNull();
	});
});

describe("editing in a sheet", () => {
	it("opens the row in place, takes the footer's status away, and saves on Done", async () => {
		await open(EVERYTHING);
		const dialog = await sheet("Rules in your words");
		expect(within(dialog).getByText("Saved")).toBeVisible();
		press("Edit Lead with outcomes.");
		expect(within(dialog).queryByRole("status")).toBeNull();
		expect(screen.queryByRole("button", { name: "Add rule" })).toBeNull();
		expect(field("Rule")).toHaveFocus();
		write("Rule", "Lead with results.");
		press("Done");
		await settled();
		expect(rowTitles()).toEqual(["Lead with results.", "Spell out an acronym once."]);
		expect(button("Edit Lead with results.")).toHaveFocus();
		expect(stored().notes).toEqual(["Lead with results.", "Spell out an acronym once."]);
	});

	it("puts a row back on Cancel and on Escape, and Escape leaves the sheet open", async () => {
		await open(EVERYTHING);
		await sheet("Rules in your words");
		press("Edit Lead with outcomes.");
		write("Rule", "Changed");
		press("Cancel");
		press("Edit Lead with outcomes.");
		write("Rule", "Changed");
		fireEvent.keyDown(field("Rule"), { key: "Escape" });
		expect(rowTitles()).toEqual(EVERYTHING.notes);
		expect(screen.getByRole("dialog", { name: "Rules in your words" })).toBeVisible();
		await act(async () => {});
		expect(server.save).not.toHaveBeenCalled();
	});

	it("saves the open row when another one is opened", async () => {
		await open(EVERYTHING);
		await sheet("Rules in your words");
		press("Edit Lead with outcomes.");
		write("Rule", "Lead with results.");
		press("Edit Spell out an acronym once.");
		expect(field("Rule")).toHaveDisplayValue("Spell out an acronym once.");
		await waitFor(() => expect(stored().notes[0]).toBe("Lead with results."));
	});

	it("removes with Undo, which puts the rule back in its place", async () => {
		await open(EVERYTHING);
		await sheet("Fixed headlines");
		fireEvent.click(button("More for Cloud engineer"));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
		await waitFor(() => expect(stored().headlines).toHaveLength(2));
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(stored()).toEqual(EVERYTHING));
	});

	it("puts a rule back after the page was left", async () => {
		const { leave } = await open(EVERYTHING);
		await sheet("Rules in your words");
		press("Remove Lead with outcomes.");
		await waitFor(() => expect(stored().notes).toHaveLength(1));
		leave();
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(stored()).toEqual(EVERYTHING));
	});

	it("reorders headlines with the arrow keys and the menu", async () => {
		await open(EVERYTHING);
		await sheet("Fixed headlines");
		fireEvent.keyDown(button("Reorder Staff platform engineer"), { key: "ArrowUp" });
		fireEvent.keyDown(button("Reorder Staff platform engineer"), { key: "ArrowDown" });
		expect(rowTitles()).toEqual(["Cloud engineer", "Staff platform engineer", "Data engineer"]);
		expect(screen.getByText("Staff platform engineer moved to position 2 of 3")).toBeInTheDocument();
		fireEvent.click(button("More for Data engineer"));
		expect(await screen.findByRole("menuitem", { name: "Move down" })).toHaveAttribute("aria-disabled", "true");
		fireEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
		await waitFor(() =>
			expect(stored().headlines.map(({ headline }) => headline)).toEqual([
				"Cloud engineer",
				"Data engineer",
				"Staff platform engineer",
			]),
		);
	});

	// The last row has no line under it, which only works while nothing comes after it in the list.
	it("keeps only rows in the list of headlines", async () => {
		await open(EVERYTHING);
		const list = within(await sheet("Fixed headlines")).getByRole("list");
		expect([...list.children].map((child) => child.getAttribute("role"))).toEqual(["listitem", "listitem", "listitem"]);
	});

	it("says how a headline matches, also for a lane that is gone", async () => {
		await open(EVERYTHING);
		const dialog = await sheet("Fixed headlines");
		expect(within(dialog).getByText("Job title contains “staff engineer”")).toBeVisible();
		expect(within(dialog).getByText("Job title contains “architect”, or Cloud infrastructure lane")).toBeVisible();
		expect(within(dialog).getByText("Data platform, which isn't one of your lanes")).toBeVisible();
		press("Edit Data engineer");
		expect(screen.getByRole("combobox", { name: "Lane" })).toHaveDisplayValue("Data platform");
	});
});

describe("Start from", () => {
	it("offers the resumes not made for a job, A to Z", async () => {
		await open();
		fireEvent.click(startFrom());
		const list = await screen.findByRole("listbox");
		await within(list).findByRole("option", { name: "Platform resume" });
		expect(
			within(list)
				.getAllByRole("option")
				.map((option) => option.textContent),
		).toEqual(["Dorel chooses", "Cloud resume", "Platform resume"]);
	});

	it.each([
		["made for a job", undefined, "copy", "Copy for a job"],
		["in Archive", "archived" as const, "platform", "Platform resume"],
	])("names a saved resume that is %s", async (_case, state, id, name) => {
		if (state) put(id, state);
		await open({ baseResumeId: id });
		await waitFor(() => expect(startFrom()).toHaveTextContent(name));
	});

	it.each([
		["trashed" as const, "“Platform resume” is in Trash, so Dorel chooses. Pick another resume, or leave it to Dorel."],
		[
			"deleted" as const,
			"The resume you chose was deleted, so Dorel chooses. Pick another resume, or leave it to Dorel.",
		],
	])("says so when the saved resume is %s while the page is open, and takes another", async (state, message) => {
		await open(EVERYTHING);
		await waitFor(() => expect(startFrom()).toHaveTextContent("Platform resume"));
		put("platform", state);
		await act(() => queryClient.invalidateQueries());
		expect(await screen.findByText(message)).toBeVisible();
		expect(startFrom()).toHaveTextContent("Dorel chooses");
		await start("Cloud resume");
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, baseResumeId: "cloud" }));
		expect(screen.queryByText(message)).toBeNull();
	});
});

describe("a resume brought back from Trash", () => {
	it("isn't called gone, though the choice was cleared by a save", async () => {
		await open(EVERYTHING);
		put("platform", "trashed");
		leaveField(lastPage(), "70");
		await screen.findByText(/^“Platform resume” is in Trash/);
		await settled();
		server.resumes = server.resumes.map(({ state: _state, ...resume }) => resume);
		await act(() => queryClient.invalidateQueries());
		await waitFor(() => expect(screen.queryByText(/^“Platform resume” is in Trash|was deleted/)).toBeNull());
		expect(startFrom()).toHaveTextContent("Dorel chooses");
	});
});

const refetch = () => act(() => queryClient.invalidateQueries());

describe("what broke the first version", () => {
	it("1: keeps two limits for one section when one is edited, and Undo brings a removed one back", async () => {
		const wordCaps = [
			{ section: "Summary", words: 80 },
			{ section: "summary", words: 40 },
		];
		await open({ wordCaps });
		await sheet("Word limits");
		fireEvent.click(screen.getAllByRole("button", { name: "Edit Summary" })[0] as HTMLElement);
		fireEvent.change(screen.getByRole("spinbutton", { name: "At most" }), { target: { value: "70" } });
		press("Done");
		await settled();
		expect(stored().wordCaps).toEqual([{ section: "Summary", words: 70 }, wordCaps[1]]);
		fireEvent.click(screen.getAllByRole("button", { name: "Remove Summary" })[0] as HTMLElement);
		await waitFor(() => expect(stored().wordCaps).toEqual([wordCaps[1]]));
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await waitFor(() => expect(stored().wordCaps).toEqual([{ section: "Summary", words: 70 }, wordCaps[1]]));
	});

	it("2: keeps what another tab saved between this one's read and its write", async () => {
		await open(EVERYTHING);
		server.save.mockImplementationOnce(async (input: unknown) => {
			server.rules = { ...EVERYTHING, notes: ["From the other tab."] };
			return saveRules(input);
		});
		leaveField(lastPage(), "70");
		await waitFor(() => expect(stored().lastPageFill).toBe(0.7));
		expect(stored()).toEqual({ ...EVERYTHING, notes: ["From the other tab."], lastPageFill: 0.7 });
	});

	it("3: doesn't remove twice when the answer is lost and another setting changes before Retry", async () => {
		await open({ ...EVERYTHING, notes: ["Same", "Same"] });
		server.save.mockImplementationOnce(async (input: unknown) => {
			await saveRules(input);
			throw new Error("Connection lost");
		});
		const dialog = await sheet("Rules in your words");
		fireEvent.click(screen.getAllByRole("button", { name: "Remove Same" })[0] as HTMLElement);
		const retry = await within(dialog).findByRole("button", { name: "Retry" });
		server.rules = { ...server.rules, lastPageFill: 0.6 };
		fireEvent.click(retry);
		await settled();
		expect(stored()).toEqual({ ...EVERYTHING, notes: ["Same"], lastPageFill: 0.6 });
	});

	it("4: never edits another row that says the same", async () => {
		await open({ notes: ["A", "B", "A"] });
		await sheet("Rules in your words");
		fireEvent.click(screen.getAllByRole("button", { name: "Edit A" })[1] as HTMLElement);
		write("Rule", "C");
		server.rules = { notes: ["A", "A"] };
		await refetch();
		await screen.findByText(/^This list changed somewhere else while the row was open/);
		press("Close");
		await act(async () => {});
		expect(stored().notes).toEqual(["A", "A"]);
		expect(field("Rule")).toHaveDisplayValue("C");
	});

	it("5: keeps the place of a headline added elsewhere when others are reordered", async () => {
		const [a, b, x] = ["A", "B", "X"].map((headline) => ({ lane: "Data", titleContains: null, headline }));
		await open({ headlines: [a, b] });
		const dialog = await sheet("Fixed headlines");
		server.rules = { headlines: [x, a, b] };
		fireEvent.keyDown(button("Reorder B"), { key: "ArrowUp" });
		await within(dialog).findByText(/^This list changed somewhere else/);
		expect(stored().headlines).toEqual([x, a, b]);
	});

	it("6: never saves an open row because the list reloaded", async () => {
		await open({ notes: ["A", "B"] });
		await sheet("Rules in your words");
		press("Edit A");
		write("Rule", "Half a sent");
		server.rules = { notes: ["Changed by an agent", "B"] };
		await refetch();
		expect(await screen.findByText("Changed by an agent")).toBeVisible();
		await act(async () => {});
		expect(server.save).not.toHaveBeenCalled();
		expect(field("Rule")).toHaveDisplayValue("Half a sent");
	});

	it("7: refuses an Undo that no longer fits, and later saves still work", async () => {
		const notes = Array.from({ length: 100 }, (_, index) => `Rule ${index}`);
		await open({ notes });
		await sheet("Rules in your words");
		press("Remove Rule 7");
		press("Add rule");
		write("Rule", "One more");
		press("Done");
		await waitFor(() => expect(stored().notes).toContain("One more"));
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(screen.getAllByText("You've reached 100 rules. Remove one to add another.")).toHaveLength(2),
		);
		press("Close");
		leaveField(lastPage(), "70");
		await waitFor(() => expect(stored().lastPageFill).toBe(0.7));
		expect(stored().notes).toEqual([...notes.filter((note) => note !== "Rule 7"), "One more"]);
	});

	it("7: doesn't blame a chosen resume that is fine for another refusal", async () => {
		await open();
		server.save.mockRejectedValueOnce(new ORPCError("BAD_REQUEST", { message: "Input validation failed" }));
		await start("Cloud resume");
		expect(await screen.findByText("Input validation failed")).toBeVisible();
		expect(startFrom()).toHaveTextContent("Cloud resume");
		expect(screen.queryByText(/in Trash or was deleted/)).toBeNull();
		press("Use the saved value");
		expect(startFrom()).toHaveTextContent("Dorel chooses");
		await start("Cloud resume");
		await waitFor(() => expect(stored().baseResumeId).toBe("cloud"));
	});

	it("8: never writes back a month that was typed and put back", async () => {
		await open(EVERYTHING);
		fireEvent.focus(earliest());
		fireEvent.change(earliest(), { target: { value: "2016" } });
		fireEvent.change(earliest(), { target: { value: "2015-01" } });
		fireEvent.blur(earliest());
		server.rules = { ...EVERYTHING, earliestRole: "2018-01" };
		await refetch();
		await act(() => new Promise((resolve) => setTimeout(resolve, 2100)));
		expect(stored().earliestRole).toBe("2018-01");
		expect(earliest()).toHaveDisplayValue("Jan 2018");
	});
});

/** The next save is stored, but its answer never arrives. */
const loseAnswer = () =>
	server.save.mockImplementationOnce(async (input: unknown) => {
		await saveRules(input);
		throw new Error("Connection lost");
	});
const addRule = (text: string) => {
	press("Add rule");
	write("Rule", text);
	press("Done");
};
const RULES = "Rules in your words";

describe("what broke the second version", () => {
	it("A: keeps a rule put back elsewhere after a save whose answer was lost", async () => {
		await open({ notes: ["A", "B"] });
		loseAnswer();
		leaveField(lastPage(), "70");
		await screen.findByText("Not saved");
		server.rules = { ...server.rules, notes: ["A"] };
		await refetch();
		server.rules = { ...server.rules, notes: ["A", "B"] };
		await sheet(RULES);
		addRule("C");
		await settled();
		expect(stored()).toMatchObject({ notes: ["A", "B", "C"], lastPageFill: 0.7 });
	});

	it("B: stores an Undo after a removal whose answer was lost", async () => {
		await open({ notes: ["A", "B"] });
		await sheet(RULES);
		loseAnswer();
		press("Remove B");
		await screen.findAllByText("Not saved");
		expect(stored().notes).toEqual(["A"]);
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await settled();
		expect(stored().notes).toEqual(["A", "B"]);
	});

	it("B: stores a setting put back after a save whose answer was lost", async () => {
		await open({ lastPageFill: 0.6 });
		loseAnswer();
		leaveField(lastPage(), "70");
		await screen.findByText("Not saved");
		leaveField(lastPage(), "60");
		await settled();
		expect(stored().lastPageFill).toBe(0.6);
	});

	it("C: keeps a resume chosen while an earlier choice was being refused", async () => {
		await open();
		const go = holdSave();
		await start("Cloud resume");
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		put("cloud", "trashed");
		await start("Platform resume");
		go();
		await waitFor(() => expect(stored().baseResumeId).toBe("platform"));
		expect(startFrom()).toHaveTextContent("Platform resume");
		expect(screen.queryByText(/in Trash or was deleted/)).toBeNull();
	});

	it("D: refuses a second limit for a section that got one while the row was open", async () => {
		await open({ wordCaps: [{ section: "summary", words: 60 }] });
		const dialog = await sheet("Word limits");
		press("Remove Summary");
		press("Add limit");
		const words = () => within(dialog).getByRole("spinbutton", { name: "At most" });
		fireEvent.change(words(), { target: { value: "90" } });
		fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
		await within(dialog).findByRole("button", { name: "Edit Summary" });
		const section = within(dialog).getByRole("combobox", { name: "Section" });
		expect(section).toHaveDisplayValue("Summary");
		press("Done");
		expect(section).toHaveAccessibleDescription("This section already has a limit. Choose another one.");
		expect(words()).toHaveDisplayValue("90");
		fireEvent.change(section, { target: { value: "skills" } });
		press("Done");
		await waitFor(() =>
			expect(stored().wordCaps).toEqual([
				{ section: "summary", words: 60 },
				{ section: "skills", words: 90 },
			]),
		);
	});

	it("E: says what the server refused, saves every other edit, and takes another try", async () => {
		await open(EVERYTHING);
		server.save.mockImplementation(async (input: { notes: string[] }) => {
			if (input.notes.includes("Refused"))
				throw new ORPCError("BAD_REQUEST", { data: { issues: [{ message: "The server can't store this." }] } });
			return saveRules(input);
		});
		const go = holdSave();
		leaveField(earliest(), "2016");
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		const dialog = await sheet(RULES);
		addRule("Refused");
		press("Close");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: RULES })).toBeNull());
		// Made together with the refused one, and after it.
		leaveField(lastPage(), "70");
		go();
		await waitFor(() => expect(stored()).toMatchObject({ earliestRole: "2016-01", lastPageFill: 0.7 }));
		leaveField(lastPage(), "75");
		await waitFor(() => expect(stored().lastPageFill).toBe(0.75));
		expect(stored().notes).toEqual(EVERYTHING.notes);
		expect(screen.getByText("Not saved")).toBeVisible();
		expect(dialog).not.toBeInTheDocument();
		const again = await sheet(RULES);
		expect(within(again).getByRole("alert")).toHaveTextContent("The server can't store this.");
		expect(rowTitles()).toEqual([...EVERYTHING.notes, "Refused"]);
		press("Edit Refused");
		write("Rule", "Taken");
		press("Done");
		await waitFor(() => expect(stored().notes).toEqual([...EVERYTHING.notes, "Taken"]));
		expect(within(again).queryByRole("alert")).toBeNull();
		addRule("Refused");
		fireEvent.click(await screen.findByRole("button", { name: "Load the saved list" }));
		expect(rowTitles()).toEqual([...EVERYTHING.notes, "Taken"]);
		expect(screen.queryByText("Not saved")).toBeNull();
	});

	it("F: stops after three conflicts in a row, keeps the edit and offers Retry", async () => {
		await open(EVERYTHING);
		server.save.mockImplementation(async () => {
			const calls = server.save.mock.calls.length;
			// Without a limit this would never end.
			if (calls > 20) throw new Error("Still trying");
			server.rules = { ...server.rules, notes: [`Changed ${calls}`] };
			throw new ORPCError("CONFLICT");
		});
		leaveField(lastPage(), "70");
		await screen.findByText("Not saved");
		expect(server.save).toHaveBeenCalledTimes(4);
		expect(lastPage()).toHaveDisplayValue("70");
		server.save.mockImplementation(saveRules);
		press("Retry");
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, notes: ["Changed 4"], lastPageFill: 0.7 }));
	});

	it("G: shows what a conflict brought in when the page is opened again", async () => {
		const { leave, back } = await open({ notes: ["A"] });
		await sheet(RULES);
		server.rules = { notes: ["B", "A"] };
		press("Remove A");
		await screen.findByText(/^This list changed somewhere else, so what you changed/);
		leave();
		server.read.mockImplementation(() => new Promise(() => {}));
		back();
		await sheet(RULES);
		expect(rowTitles()).toEqual(["B", "A"]);
	});
});

describe("what the third review found", () => {
	it("H2: keeps what the page stored since when a conflict's read from before is slow", async () => {
		const { leave, back } = await open({ notes: ["A", "B"] });
		await sheet(RULES);
		server.rules = { notes: ["A", "B", "X"] };
		let answer = () => {};
		server.read.mockImplementationOnce(async () => {
			const rules = await readRules();
			await new Promise<void>((resolve) => (answer = resolve));
			return rules;
		});
		press("Remove B");
		await waitFor(() => expect(server.read).toHaveBeenCalledTimes(2));
		leave();
		back();
		await screen.findByRole("button", { name: /^Never claim/ });
		await act(async () => void queryClient.invalidateQueries({ queryKey: ["resumeRules"] }));
		await sheet(RULES);
		expect(rowTitles()).toEqual(["A", "B", "X"]);
		press("Add rule");
		write("Rule", "C");
		press("Done");
		await act(async () => {});
		answer();
		await waitFor(() => expect(stored().notes).toEqual(["A", "B", "X", "C"]));
		await settled();
		expect(rowTitles()).toEqual(["A", "B", "X", "C"]);
		expect(queryClient.getQueryData(["resumeRules"])).toEqual(await readRules());
	});
});

describe("a save never loses a rule", () => {
	it("while the rules are loading: there is nothing to edit, and leaving saves nothing", async () => {
		server.rules = EVERYTHING;
		server.read.mockReturnValue(new Promise(() => {}));
		const { leave } = mount();
		await screen.findByRole("heading", { name: /^Resume rules/ });
		expect(within(section()).queryAllByRole("button")).toEqual([]);
		expect(within(section()).queryAllByRole("textbox")).toEqual([]);
		leave();
		await act(async () => {});
		expect(server.save).not.toHaveBeenCalled();
	});

	it("after a failed load: it offers Try again, can't save, and the rest of Preferences still does", async () => {
		server.rules = EVERYTHING;
		server.read.mockRejectedValueOnce(new Error("Offline"));
		mount();
		expect(await screen.findByText("Couldn't load this. Your saved data hasn't changed.")).toBeVisible();
		expect(within(section()).getAllByRole("button")).toHaveLength(1);
		fireEvent.click(screen.getByRole("switch", { name: "No round-the-clock on-call" }));
		fireEvent.blur(screen.getByRole("textbox", { name: "What matters to you" }));
		await waitFor(() => expect(server.saveProfile).toHaveBeenCalled());
		expect(server.save).not.toHaveBeenCalled();
		expect(stored()).toEqual(EVERYTHING);
		press("Try again");
		expect(await screen.findByText("2 phrases")).toBeVisible();
	});

	describe("when a value is refused", () => {
		const refused: [string, () => Promise<unknown>, string][] = [
			[
				"a bad regular expression",
				async () => {
					await sheet("Never claim");
					press("Edit managed a team of 30");
					write("Phrase", "led (a|the team");
					fireEvent.click(screen.getByRole("checkbox", { name: "Treat the phrase as a regular expression" }));
					press("Done");
					return field("Phrase");
				},
				"This isn't a valid regular expression.",
			],
			[
				"a headline with neither a lane nor a title",
				async () => {
					await sheet("Fixed headlines");
					press("Add headline");
					write("Headline", "Site reliability engineer");
					press("Done");
					return screen.getByRole("combobox", { name: "Lane" });
				},
				"Choose a lane, add words from the job title, or both.",
			],
			[
				"a rule emptied",
				async () => {
					await sheet("Rules in your words");
					press("Edit Lead with outcomes.");
					write("Rule", "  ");
					press("Done");
					return field("Rule");
				},
				"Enter the rule.",
			],
			[
				"a limit of no words",
				async () => {
					await sheet("Word limits");
					press("Edit Summary");
					const words = screen.getByRole("spinbutton", { name: "At most" });
					fireEvent.change(words, { target: { value: "0" } });
					press("Done");
					return words;
				},
				"Enter a whole number from 1 to 2000.",
			],
			[
				"a last page of 40%",
				async () => {
					leaveField(lastPage(), "40");
					return lastPage();
				},
				"Enter a whole number from 50 to 100.",
			],
			[
				"a month that can't be read",
				async () => {
					leaveField(earliest(), "early 2015-ish");
					return earliest();
				},
				"Use a month and year, like Mar 2025, or just a year.",
			],
		];
		it.each(refused)("%s shows why at the field and changes nothing stored", async (_case, act_, message) => {
			await open(EVERYTHING);
			const control = await act_();
			expect(control).toHaveAttribute("aria-invalid", "true");
			expect(control).toHaveAccessibleDescription(message);
			await act(async () => {});
			expect(server.save).not.toHaveBeenCalled();
			expect(stored()).toEqual(EVERYTHING);
		});

		it("keeps the last good value and saves the other edits", async () => {
			await open(EVERYTHING);
			leaveField(lastPage(), "70");
			leaveField(lastPage(), "40");
			leaveField(earliest(), "2018");
			await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.7, earliestRole: "2018-01" }));
			expect(lastPage()).toHaveDisplayValue("40");
		});

		it("keeps the sheet open when it's closed on one", async () => {
			await open(EVERYTHING);
			await sheet("Rules in your words");
			press("Edit Lead with outcomes.");
			write("Rule", "");
			press("Close");
			expect(screen.getByRole("dialog", { name: "Rules in your words" })).toBeVisible();
			expect(field("Rule")).toHaveAccessibleDescription("Enter the rule.");
			expect(server.save).not.toHaveBeenCalled();
		});
	});

	it("with two quick edits: both are stored", async () => {
		await open(EVERYTHING);
		leaveField(lastPage(), "70");
		leaveField(earliest(), "2018");
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.7, earliestRole: "2018-01" }));
	});

	it("with an edit during a running save: both are stored, and it says Saving until they are", async () => {
		await open(EVERYTHING);
		const go = holdSave();
		leaveField(lastPage(), "70");
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		await sheet("Rules in your words");
		press("Remove Lead with outcomes.");
		expect(screen.getAllByText("Saving…").length).toBeGreaterThan(0);
		go();
		await settled();
		expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.7, notes: ["Spell out an acronym once."] });
	});

	it("with a background refresh during a save: the edit stays on screen and is stored", async () => {
		await open(EVERYTHING);
		const go = holdSave();
		leaveField(lastPage(), "70");
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		await act(() => queryClient.invalidateQueries());
		expect(lastPage()).toHaveDisplayValue("70");
		go();
		await settled();
		expect(lastPage()).toHaveDisplayValue("70");
		expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.7 });
	});

	it("with a failed save and then another edit: both are stored", async () => {
		await open(EVERYTHING);
		server.save.mockRejectedValueOnce(new Error("Offline"));
		leaveField(lastPage(), "70");
		await screen.findByText("Not saved");
		expect(server.toastError).toHaveBeenCalledWith(expect.any(Error), "Couldn't save your resume rules. Try again.");
		expect(lastPage()).toHaveDisplayValue("70");
		expect(stored()).toEqual(EVERYTHING);
		leaveField(earliest(), "2018");
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.7, earliestRole: "2018-01" }));
	});

	it("with a failed save: Retry stores it, and so does leaving the page", async () => {
		const { leave } = await open(EVERYTHING);
		server.save.mockRejectedValueOnce(new Error("Offline"));
		leaveField(lastPage(), "70");
		fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
		await waitFor(() => expect(stored().lastPageFill).toBe(0.7));
		server.save.mockRejectedValueOnce(new Error("Offline"));
		leaveField(lastPage(), "75");
		await screen.findByText("Not saved");
		leave();
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.75 }));
	});

	it("with a save whose answer was lost: trying again doesn't add the rule twice", async () => {
		await open(EVERYTHING);
		server.save.mockImplementationOnce(async (input: unknown) => {
			await saveRules(input);
			throw new Error("Connection lost");
		});
		await sheet("Rules in your words");
		press("Add rule");
		write("Rule", "One line a bullet.");
		press("Done");
		const dialog = screen.getByRole("dialog", { name: "Rules in your words" });
		fireEvent.click(await within(dialog).findByRole("button", { name: "Retry" }));
		await settled();
		expect(stored()).toEqual({ ...EVERYTHING, notes: [...EVERYTHING.notes, "One line a bullet."] });
	});

	it("when the rules can't be read again after another change: nothing is written, and Retry works", async () => {
		await open(EVERYTHING);
		server.rules = { ...EVERYTHING, notes: ["Changed by an agent."] };
		server.read.mockRejectedValueOnce(new Error("Offline"));
		leaveField(lastPage(), "70");
		await screen.findByText("Not saved");
		expect(stored()).toEqual({ ...EVERYTHING, notes: ["Changed by an agent."] });
		press("Retry");
		await waitFor(() =>
			expect(stored()).toEqual({ ...EVERYTHING, notes: ["Changed by an agent."], lastPageFill: 0.7 }),
		);
	});

	it("when the sheet is closed mid-edit: the edit is stored", async () => {
		await open(EVERYTHING);
		await sheet("Keep word for word");
		press("Add text");
		write("Text", "Moved 300 services without an outage.");
		press("Close");
		await waitFor(() =>
			expect(stored()).toEqual({
				...EVERYTHING,
				approvedWordings: [...EVERYTHING.approvedWordings, "Moved 300 services without an outage."],
			}),
		);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Rules in|Keep word)/ })).toBeNull());
	});

	it("when the page is left mid-edit: a good value is stored, a bad one isn't", async () => {
		const first = await open(EVERYTHING);
		await sheet("Rules in your words");
		press("Edit Lead with outcomes.");
		write("Rule", "Lead with results.");
		first.leave();
		const notes = ["Lead with results.", "Spell out an acronym once."];
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, notes }));
		cleanup();
		const second = await open(stored());
		await sheet("Rules in your words");
		press("Edit Lead with results.");
		write("Rule", "");
		second.leave();
		await act(async () => {});
		expect(stored()).toEqual({ ...EVERYTHING, notes });
	});

	it("with rules this screen can't make: another section's limit and 87.5% stay as they are", async () => {
		await open(EVERYTHING);
		expect(lastPage()).toHaveDisplayValue("87.5");
		fireEvent.focus(lastPage());
		fireEvent.blur(lastPage());
		expect(lastPage()).not.toHaveAttribute("aria-invalid");
		await sheet("Word limits");
		press("Edit Summary");
		fireEvent.change(screen.getByRole("spinbutton", { name: "At most" }), { target: { value: "70" } });
		press("Done");
		await settled();
		expect(stored()).toEqual({
			...EVERYTHING,
			wordCaps: [
				{ section: "Summary", words: 70 },
				{ section: "awards", words: 40 },
			],
		});
	});

	it("with other rules changed elsewhere since the page loaded: they stay, and the edit is stored", async () => {
		await open(EVERYTHING);
		const elsewhere = { ...EVERYTHING, headlines: [], lastPageFill: 0.6, wordCaps: [] };
		server.rules = elsewhere;
		await sheet("Rules in your words");
		press("Remove Spell out an acronym once.");
		await waitFor(() => expect(stored()).toEqual({ ...elsewhere, notes: ["Lead with outcomes."] }));
		press("Close");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Rules in|Keep word)/ })).toBeNull());
		expect(lastPage()).toHaveDisplayValue("60");
	});

	it("with the same list changed elsewhere: nothing is written until the saved list is loaded", async () => {
		await open(EVERYTHING);
		const elsewhere = { ...EVERYTHING, notes: ["Added by an agent.", ...EVERYTHING.notes] };
		server.rules = elsewhere;
		const dialog = await sheet("Rules in your words");
		press("Add rule");
		write("Rule", "One line a bullet.");
		press("Done");
		expect(await within(dialog).findByText(/^This list changed somewhere else, so what you changed/)).toBeVisible();
		expect(within(dialog).getByText("Not saved")).toBeVisible();
		expect(within(dialog).queryByRole("button", { name: "Retry" })).toBeNull();
		expect(rowTitles()).toEqual([...EVERYTHING.notes, "One line a bullet."]);
		press("Remove Lead with outcomes.");
		press("Close");
		await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Rules in|Keep word)/ })).toBeNull());
		expect(screen.getByText("Changed somewhere else, so your change isn't saved")).toBeVisible();
		// The rest still saves.
		leaveField(lastPage(), "70");
		await waitFor(() => expect(stored()).toEqual({ ...elsewhere, lastPageFill: 0.7 }));
		await sheet("Rules in your words");
		press("Load the saved list");
		expect(rowTitles()).toEqual(elsewhere.notes);
		press("Add rule");
		write("Rule", "One line a bullet.");
		press("Done");
		await waitFor(() => expect(stored().notes).toEqual([...elsewhere.notes, "One line a bullet."]));
	});

	it("with the same setting changed elsewhere: it isn't written over, and says so at the field", async () => {
		await open(EVERYTHING);
		server.rules = { ...EVERYTHING, lastPageFill: 0.6, earliestRole: null, baseResumeId: "copy" };
		leaveField(lastPage(), "70");
		expect(await screen.findByText("This changed somewhere else, so yours isn't saved.")).toBeVisible();
		expect(lastPage()).toHaveDisplayValue("70");
		press("Use the saved value");
		expect(lastPage()).toHaveDisplayValue("60");
		expect(screen.queryByText("Not saved")).toBeNull();
		expect(stored()).toMatchObject({ lastPageFill: 0.6, earliestRole: null });
	});

	it("with a setting changed elsewhere while it's being typed: it isn't written over", async () => {
		await open(EVERYTHING);
		fireEvent.focus(lastPage());
		fireEvent.change(lastPage(), { target: { value: "70" } });
		server.rules = { ...EVERYTHING, lastPageFill: 0.6, notes: [] };
		await refetch();
		await within(section()).findByText("None yet");
		fireEvent.blur(lastPage());
		expect(await screen.findByText("This changed somewhere else, so yours isn't saved.")).toBeVisible();
		await act(async () => {});
		expect(stored().lastPageFill).toBe(0.6);
	});

	it("with an open row whose list reloaded: Add as new saves it, Cancel drops it", async () => {
		await open({ notes: ["A", "B"] });
		await sheet("Rules in your words");
		const edit = async (name: string, notes: string[]) => {
			press(`Edit ${name}`);
			write("Rule", "Typed here");
			server.rules = { notes };
			await refetch();
			await screen.findByText(/^This list changed somewhere else while the row was open/);
		};
		await edit("A", ["A2", "B"]);
		press("Cancel");
		await act(async () => {});
		expect(stored().notes).toEqual(["A2", "B"]);
		await edit("B", ["A2", "B2"]);
		press("Add as new");
		await waitFor(() => expect(stored().notes).toEqual(["A2", "B2", "Typed here"]));
	});

	it("when the page is left with an open row whose list reloaded: it isn't written", async () => {
		const { leave } = await open({ notes: ["A", "B"] });
		await sheet("Rules in your words");
		press("Edit A");
		write("Rule", "Typed here");
		server.rules = { notes: ["A2", "B"] };
		await refetch();
		await screen.findByText(/^This list changed somewhere else while the row was open/);
		leave();
		await act(async () => {});
		expect(stored().notes).toEqual(["A2", "B"]);
	});

	it("when the page is left before the save finds a change elsewhere: a message says so", async () => {
		const { leave } = await open(EVERYTHING);
		const go = holdSave();
		await sheet("Rules in your words");
		press("Edit Lead with outcomes.");
		write("Rule", "Lead with results.");
		leave();
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		server.rules = { ...EVERYTHING, notes: [] };
		go();
		expect(await screen.findByText("Some changes to your resume rules aren't saved.")).toBeVisible();
		expect(stored().notes).toEqual([]);
	});

	it("when a list reloaded after a removal: Undo says why it can't", async () => {
		await open(EVERYTHING);
		await sheet("Rules in your words");
		press("Remove Lead with outcomes.");
		await settled();
		server.rules = { ...EVERYTHING, notes: ["Changed by an agent."] };
		await refetch();
		await screen.findByText("Changed by an agent.");
		press("Undo");
		expect(await screen.findByText("This list changed somewhere else, so the removal can't be undone.")).toBeVisible();
		expect(stored().notes).toEqual(["Changed by an agent."]);
	});

	it("when the account changes: an edit waiting to be saved is never written to the next one", async () => {
		await open(EVERYTHING);
		const go = holdSave();
		leaveField(lastPage(), "70");
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		leaveField(earliest(), "2018");
		act(() => clearAccountData(queryClient));
		await act(async () => go());
		leaveField(lastPage(), "75");
		await act(async () => {});
		expect(server.save).toHaveBeenCalledTimes(1);
	});

	it("when the chosen resume went to Trash before the save: the other edits are stored and it says so", async () => {
		await open({ ...EVERYTHING, baseResumeId: null });
		await screen.findByRole("combobox", { name: "Start from" });
		const go = holdSave();
		leaveField(lastPage(), "70");
		await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
		await start("Cloud resume");
		leaveField(earliest(), "2018");
		put("cloud", "trashed");
		go();
		await waitFor(() =>
			expect(stored()).toEqual({ ...EVERYTHING, baseResumeId: null, lastPageFill: 0.7, earliestRole: "2018-01" }),
		);
		expect(await screen.findByText("That resume is in Trash or was deleted. Pick another one.")).toBeVisible();
		expect(await screen.findByText(/^“Cloud resume” is in Trash, so Dorel chooses/)).toBeVisible();
	});

	it("with the saved resume in Trash, the known exception: the next save clears that choice and nothing else", async () => {
		put("platform", "trashed");
		await open(EVERYTHING);
		expect(startFrom()).toHaveTextContent("Dorel chooses");
		expect(stored().baseResumeId).toBe("platform");
		leaveField(lastPage(), "70");
		await waitFor(() => expect(stored()).toEqual({ ...EVERYTHING, lastPageFill: 0.7, baseResumeId: null }));
	});
});
