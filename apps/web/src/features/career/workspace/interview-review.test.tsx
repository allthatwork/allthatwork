// @vitest-environment happy-dom
import type { Fact, SavedItem } from "../hooks";
import type { PrepareTabProps } from "./prepare";
import type { Application } from "@/features/applications/types";
import type { Build } from "@/features/runs/queries";
import type { InterviewReview as ReviewData } from "@reactive-resume/schema/career";
import type { RunFailureCode, RunSummary } from "@reactive-resume/schema/runs";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { failureText, STEP_LABELS, summaryText } from "@reactive-resume/api/features/runs/words";
import { PrepareTab } from "./prepare";
import { setAccountScope } from "@/libs/auth/account-scope";
import { getQueryClient } from "@/libs/query/client";

const api = vi.hoisted(() => ({
	toast: vi.fn(),
	confirm: vi.fn(),
	runs: vi.fn(),
	run: vi.fn(),
	start: vi.fn(),
	retry: vi.fn(),
	resume: vi.fn(),
	cancel: vi.fn(),
	saveFact: vi.fn(),
	saveSchedule: vi.fn(),
	data: {} as Record<string, unknown>,
	flags: { builtInBuilds: true, careerSchedulingEnabled: true },
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast } }));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => api.confirm }));
vi.mock("@/features/ai/set-up-ai", () => ({ SetUpAi: ({ needs }: { needs: ReactNode }) => <p>{needs}</p> }));
vi.mock("@/features/assistant/provider-setup", () => ({ SetUpAi: () => <button type="button">Set up AI</button> }));
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => vi.fn(),
	useRouter: () => ({ state: { location: { pathname: "/prepare" } } }),
	useRouteContext: () => ({ flags: api.flags, session: { user: { id: "owner", timezone: "UTC" } } }),
	createLink: (component: unknown) => component,
	Link: ({
		children,
		to,
		params,
		search,
	}: {
		children: ReactNode;
		to: string;
		params?: Record<string, string>;
		search?: Record<string, string>;
	}) => <a href={`${to}#${JSON.stringify({ ...params, ...search })}`}>{children}</a>,
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, mutation = vi.fn()) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({ queryKey: [name], queryFn: async () => api.data[name] }),
		mutationKey: () => [name],
		mutationOptions: () => ({ mutationFn: mutation }),
	});
	return {
		client: {
			runs: { get: api.run, forApplication: api.runs, retry: api.retry, resume: api.resume, cancel: api.cancel },
			career: { startInterviewReview: api.start },
		},
		orpc: {
			agent: { threads: { list: endpoint("threads"), attention: endpoint("attention") } },
			aiProviders: { list: endpoint("providers") },
			applications: {
				getById: endpoint("application"),
				list: endpoint("applications"),
				listSummary: endpoint("applications"),
			},
			documents: { list: endpoint("documents") },
			career: {
				facts: endpoint("facts"),
				generate: endpoint("generate"),
				notifications: endpoint("notifications"),
				profile: endpoint("profile"),
				saveFact: endpoint("saveFact", api.saveFact),
				savedItems: endpoint("savedItems"),
				saveSchedule: endpoint("saveSchedule", api.saveSchedule),
				saveWorkspace: endpoint("saveWorkspace"),
				schedules: endpoint("schedules"),
				stories: endpoint("stories"),
				workspace: endpoint("workspace"),
			},
		},
	};
});

const NOW = new Date("2027-01-09T09:00:00Z");
const SENT = "2026-12-18T10:00:00.000Z";
const interview = {
	id: "round",
	type: "interview" as const,
	at: "2027-01-12T10:00:00.000Z",
	kind: "technical",
	durationMinutes: 60,
	location: "Video call",
	participants: [{ name: "Ruth Vale", role: "Director" }],
} as unknown as NonNullable<PrepareTabProps["interview"]>;
const application = {
	id: "job",
	company: "Halden Robotics",
	role: "Staff Engineer",
	activity: [interview],
	appliedAt: new Date(SENT),
	jobDescription: "Run the robots.",
	resumeId: "sent-resume",
	sentResumeVersionId: "sent-version",
	sourceUrl: null,
	salary: null,
	location: "Oslo",
} as unknown as Application;

const fact = (id: string, text: string, more: Partial<Fact> = {}) =>
	({
		id,
		text,
		status: "active",
		revisions: [],
		source: { kind: "manual", id, quote: text },
		createdAt: new Date("2026-12-29T10:00:00Z"),
		updatedAt: new Date("2026-12-29T10:00:00Z"),
		...more,
	}) as Fact;
const FACTS = [
	fact("fleet", "The fleet is 412 robots at three sites.", {
		revisions: [
			{ at: "2026-12-10T10:00:00Z", text: "120 robots" },
			{ at: "2026-12-30T10:00:00Z", text: "340 robots at two sites" },
			{ at: "2027-01-02T10:00:00Z", text: "400 robots" },
		] as Fact["revisions"],
	}),
	fact("pages", "On-call pages fell from 31 to 9 a week."),
	fact("drill", "Runs a rollback drill every quarter."),
	fact("forgotten", "", { status: "forgotten" }),
];
const REVIEW: ReviewData = {
	kind: "interview-review",
	headline: "Your fleet work covers most of this job.",
	resume: { source: "sent", name: "Halden Robotics resume", date: SENT },
	since: SENT,
	reviewers: [
		{ model: "deepseek-v4.1", fit: 86, verdict: "yes", independent: true },
		{ model: "gemma-4", fit: 78, verdict: "maybe", independent: true },
		{ model: "opus-5.5", fit: 90, verdict: "yes", independent: false },
		{ model: "quiet-1", fit: null, verdict: null, independent: true },
	],
	doubts: ["Nothing shows ROS 2.", "Team size isn't stated.", "No safety work."],
	changes: [
		{ factId: "fleet", change: "changed", reason: "Your resume still has the old number.", quote: null },
		{ factId: "pages", change: "added", reason: "Closes part of the on-call gap.", quote: null },
		{ factId: "drill", change: "added", reason: "Good if Ruth asks about risk.", quote: "Runs a rollback drill" },
		{ factId: "forgotten", change: "added", reason: "About a forgotten fact.", quote: null },
		{ factId: "gone", change: "added", reason: "About a deleted fact.", quote: null },
	],
	changesNotShown: 0,
	storyIds: ["clock", "deleted-story"],
	gaps: [
		{ text: "Leading people", status: "closed", answer: "You've led five people since November.", factIds: [] },
		{ text: "No ROS 2 at work", status: "open", answer: "Say so, then explain how you'd learn it.", factIds: [] },
		{ text: "On-call design", status: "narrower", answer: "You rewrote the alert rules.", factIds: ["pages"] },
	],
	talkingPoints: [
		{ text: "Lead with the migration. It moved 3.5 million rows. It's the closest match.", factIds: [] },
		{ text: "Bring the on-call numbers", factIds: ["pages"] },
	],
	missingFacts: ["Promoted to Staff Engineer in 2024", "Terraform"],
	emptyFields: ["posting-link", "salary", "location"],
};
const review = (more: Partial<ReviewData> = {}, item: Partial<SavedItem> = {}) =>
	({
		id: "review",
		applicationId: "job",
		interviewId: "round",
		title: "Review",
		data: { ...REVIEW, ...more },
		evidence: { factIds: [], storyIds: [] },
		outdated: false,
		createdAt: new Date("2027-01-09T08:12:00Z"),
		updatedAt: new Date("2027-01-09T08:12:00Z"),
		...item,
	}) as SavedItem;
const briefing = {
	...review(),
	id: "briefing",
	data: {
		kind: "briefing",
		headline: "Show how you run a fleet",
		summary: "One hour.",
		plan: [],
		opening: "",
		questions: [],
		practiceQuestions: [],
		storyIds: [],
		stories: [],
		missingStory: null,
		honesty: "",
		focus: "",
	},
} as unknown as SavedItem;

type Member = Build["steps"][number]["display"]["members"][number];
const member = (letter: string, status: Member["status"], more: Partial<Member> = {}): Member => ({
	letter,
	status,
	score: null,
	verdict: null,
	model: `model-${letter}`,
	note: null,
	noteCode: null,
	...more,
});
const answered = [
	member("A", "ran", { score: 86, verdict: "yes" }),
	member("B", "ran", { score: 78, verdict: "maybe" }),
];
type RunInput = {
	status: Build["status"];
	/** The step it is at, from 0. */
	at: number;
	members?: Member[];
	failureCode?: RunFailureCode;
	interviewId?: string;
};
const STEPS = Object.entries(STEP_LABELS["interview-prep"] ?? {});

function reviewRun({ status, at, members = [], failureCode, interviewId = "round" }: RunInput): Build {
	const done = status === "completed" ? STEPS.length : at;
	const read: RunSummary = { code: "review-read", resume: "Halden Robotics resume", sent: true, month: 12, day: 18 };
	const scores: RunSummary = { code: "review-scores", scores: [86, 78, 90] };
	const asked: RunSummary = { code: "reviewers-done", done: 2, total: 3 };
	return {
		id: "run",
		applicationId: "job",
		procedure: "interview-prep",
		status,
		pauseReason: null,
		error: null,
		attempts: 1,
		createdAt: new Date("2027-01-09T08:00:00Z"),
		updatedAt: new Date("2027-01-09T08:10:00Z"),
		steps: STEPS.map(([key, label], position) => {
			const summary = position === 0 ? read : position === 1 ? (position < done ? scores : asked) : null;
			const shown = position <= at && summary;
			return {
				key,
				position,
				status:
					position < done
						? "done"
						: position === at && (status === "running" || status === "failed")
							? status
							: "pending",
				attempts: 1,
				pauseReason: null,
				output: position === 0 && done > 0 ? { interviewId } : null,
				model: null,
				usage: null,
				error: null,
				startedAt: position <= at ? new Date("2027-01-09T08:00:00Z") : null,
				finishedAt: null,
				display: {
					label,
					summary: shown ? summaryText(shown) : null,
					summaryCode: shown || null,
					model: null,
					durationMs: 60_000,
					members: key === "review" ? members : [],
				},
			};
		}),
		display: {
			subject: { company: "Halden Robotics", role: "Staff Engineer" },
			startedAt: new Date("2027-01-09T08:00:00Z"),
			finishedAt: status === "failed" ? new Date("2027-01-09T08:03:00Z") : null,
			durationMs: 180_000,
			stoppedAt: status === "paused" || status === "failed" ? at : null,
			kept: STEPS.flatMap((_, position) => (position < done ? [position] : [])),
			failure: failureCode ? failureText(failureCode) : null,
			failureCode: failureCode ?? null,
			failureValues: null,
			pause:
				status === "paused"
					? { kind: "provider-limit", provider: "Work key", until: new Date("2027-01-09T16:00:00Z") }
					: null,
			switch: null,
			delivered: { resumeId: null, targetingNote: false },
		},
	} as Build;
}

const go = vi.fn();
let cache = getQueryClient();
const onEditDetails = vi.fn();
const tab = (props: Partial<PrepareTabProps> = {}) => (
	<QueryClientProvider client={cache}>
		<I18nProvider i18n={i18n}>
			<PrepareTab
				application={application}
				version={undefined}
				interview={interview}
				speak={false}
				now={NOW}
				go={go}
				onEditDetails={onEditDetails}
				{...props}
			/>
		</I18nProvider>
	</QueryClientProvider>
);
const open = (props?: Partial<PrepareTabProps>) => render(tab(props));
const working = (run: Build) => {
	api.runs.mockResolvedValue([run]);
	api.run.mockResolvedValue(run);
};
const section = async () => within(await screen.findByRole("region", { name: /^Resume review/ }));
const button = (name: string) => screen.findByRole("button", { name });
const setUp = (saved: SavedItem[]) => {
	api.data.savedItems = [briefing, ...saved];
};

beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	setAccountScope("owner");
	cache = getQueryClient();
	for (const mock of Object.values(api)) if (vi.isMockFunction(mock)) mock.mockReset();
	api.runs.mockResolvedValue([]);
	api.confirm.mockResolvedValue(true);
	api.flags.builtInBuilds = true;
	api.data = {
		application,
		applications: [],
		documents: [
			{ id: "zed", type: "resume", name: "Staff engineer resume", updatedAt: new Date("2026-10-09T10:00:00Z") },
			{ id: "letter", type: "letter", name: "A letter", updatedAt: NOW },
			{ id: "backend", type: "resume", name: "Backend platform resume", updatedAt: new Date("2026-11-30T10:00:00Z") },
			{ id: "sent-resume", type: "resume", name: "Robotics resume", updatedAt: new Date("2026-12-17T10:00:00Z") },
		],
		facts: FACTS,
		profile: { builtInBuilds: true },
		providers: [{ id: "key", label: "Work key", enabled: true, testStatus: "success" }],
		schedules: [],
		stories: [
			{ id: "clock", data: { title: "The night the fleet lost its clock" }, createdAt: new Date("2027-01-04") },
		],
		threads: [],
		workspace: { questions: [], ticks: {} },
	};
	setUp([]);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("a finished review", () => {
	it("shows the headline, the resume, the talking points and the gaps, with every fold closed", async () => {
		setUp([review()]);
		open();
		const shown = await section();
		expect(shown.getByRole("heading", { level: 2 })).toHaveTextContent("Resume reviewtoday, 8:12 AM");
		expect(shown.getByText(REVIEW.headline)).toBeVisible();
		await waitFor(() =>
			expect(shown.getByRole("link", { name: "Halden Robotics resume" })).toHaveAttribute(
				"href",
				`/builder/$resumeId#${JSON.stringify({ resumeId: "sent-resume", applicationId: "job", version: "sent-version" })}`,
			),
		);
		expect(shown.getByText("sent Dec 18")).toBeVisible();
		const [points, gaps] = shown.getAllByRole("list");
		expect(
			within(points as HTMLElement)
				.getAllByRole("listitem")
				.map((entry) => entry.textContent),
		).toEqual([
			"1Lead with the migrationIt moved 3.5 million rows. It's the closest match.",
			"2Bring the on-call numbers",
		]);
		expect(
			within(gaps as HTMLElement)
				.getAllByRole("listitem")
				.map((entry) => entry.textContent),
		).toEqual([
			"Still openNo ROS 2 at workSay so, then explain how you'd learn it.",
			"NarrowerOn-call designYou rewrote the alert rules. On-call pages fell from 31 to 9 a week.",
			"ClosedLeading peopleYou've led five people since November.",
		]);
		for (const name of [/^Changed since you sent it/, /^What the reviewers said/, /^Housekeeping/])
			expect(shown.getByRole("button", { name })).toHaveAttribute("aria-expanded", "false");
		expect(shown.queryByText("Main doubts")).not.toBeInTheDocument();
		expect(shown.queryByRole("button", { name: "Start the review" })).not.toBeInTheDocument();
	});

	it("shows what a fact says now and what it said when the resume was sent, and no row for one that is gone", async () => {
		setUp([review()]);
		open();
		const fold = await screen.findByRole("button", { name: /3 facts and 1 story, 3 of them not in the resume$/ });
		fireEvent.click(fold);
		const body = document.getElementById(fold.getAttribute("aria-controls") ?? "") as HTMLElement;
		expect(
			within(body)
				.getAllByRole("listitem")
				.map((entry) => entry.textContent),
		).toEqual([
			"The fleet is 412 robots at three sites.When you sent it: “340 robots at two sites”Your resume still has the old number.Not in the resume",
			"On-call pages fell from 31 to 9 a week.Added Dec 29Closes part of the on-call gap.Not in the resume",
			"Runs a rollback drill every quarter.Added Dec 29Good if Ruth asks about risk.In the resume",
			"Story: The night the fleet lost its clockAdded Jan 4Not in the resume",
		]);
		expect(within(body).queryByRole("link", { name: /more change/ })).not.toBeInTheDocument();
	});

	it("counts the changes it doesn't list without claiming where they are", async () => {
		setUp([review({ changesNotShown: 2 })]);
		open();
		fireEvent.click(
			await screen.findByRole("button", { name: /5 facts and 1 story, at least 3 of them not in the resume/ }),
		);
		expect(screen.getByRole("link", { name: "2 more changes in Knowledge" })).toBeVisible();
	});

	it("shows each reviewer's fit and verdict, who isn't independent, and the main doubts", async () => {
		setUp([review()]);
		open();
		fireEvent.click(await screen.findByRole("button", { name: /Fit 86%, 78% and 90% · 3 doubts/ }));
		const row = (model: string) => screen.getByText(model).closest("li");
		expect(row("deepseek-v4.1")).toHaveTextContent("deepseek-v4.186%Yes");
		expect(row("gemma-4")).toHaveTextContent("gemma-478%Maybe");
		expect(row("opus-5.5")).toHaveTextContent("opus-5.5Not independentIt also writes your resumes90%Yes");
		expect(row("quiet-1")).toHaveTextContent("quiet-1No answer");
		expect(screen.getByText("Nothing shows ROS 2.")).toBeVisible();
	});

	it("says that two reviewers share a model instead of blaming the writer", async () => {
		const twin = { model: "gemma-4", fit: 78, verdict: "maybe" as const };
		setUp([
			review({
				reviewers: [
					{ ...twin, independent: true },
					{ ...twin, independent: false },
				],
			}),
		]);
		open();
		fireEvent.click(await screen.findByRole("button", { name: /What the reviewers said/ }));
		expect(screen.getByText("Another reviewer uses it too")).toBeVisible();
		expect(screen.queryByText("It also writes your resumes")).not.toBeInTheDocument();
	});

	it("lists what to add, without a field that was filled in since", async () => {
		setUp([review()]);
		open();
		fireEvent.click(await screen.findByRole("button", { name: /2 facts to add and 2 empty fields/ }));
		expect(screen.queryByText("Location")).not.toBeInTheDocument();
		fireEvent.click(await button("Add: Posting link"));
		expect(onEditDetails).toHaveBeenCalledOnce();

		api.saveFact.mockImplementation(async ({ text, source }: Pick<Fact, "text" | "source">) => {
			const added = fact("added", text, { source });
			api.data.facts = [...FACTS, added];
			return added;
		});
		fireEvent.click(await button("Add to Knowledge: Terraform"));
		const text = await screen.findByRole("textbox", { name: "New fact" });
		expect(text).toHaveValue("Terraform");
		fireEvent.change(text, { target: { value: "Writes Terraform modules" } });
		fireEvent.change(screen.getByRole("combobox", { name: "Fact type" }), { target: { value: "skill" } });
		fireEvent.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(api.saveFact.mock.lastCall?.[0]).toEqual({
				applicationId: null,
				text: "Writes Terraform modules",
				category: "skill",
				source: { kind: "manual", id: "review:1", quote: "Terraform" },
			}),
		);
		expect(await screen.findByRole("button", { name: /1 fact to add and 2 empty fields/ })).toBeVisible();
		expect(screen.queryByText("Terraform")).not.toBeInTheDocument();
	});

	it("says how many facts changed since, with Review again in the bar only", async () => {
		const at = new Date("2027-01-06T08:00:00Z");
		setUp([review({}, { outdated: true, createdAt: at })]);
		const [fleet, pages, drill] = FACTS as [Fact, Fact, Fact];
		api.data.facts = [
			{ ...fleet, revisions: [...fleet.revisions, { at: NOW.toISOString(), text: "412 robots" }] },
			fact("new", "Leads a team of five.", { createdAt: NOW }),
			pages,
			// Moved to another group: the fact itself says what it said.
			{ ...drill, updatedAt: NOW },
		];
		open();
		const shown = await section();
		expect(await shown.findByText("2 facts changed in Knowledge since this review.")).toBeVisible();
		expect(shown.getByRole("heading", { level: 2 }).textContent).toMatch(/^Resume reviewJan 6$/);
		const again = await shown.findAllByRole("button", { name: "Review again" });
		expect(again).toHaveLength(1);
		api.start.mockReturnValue(new Promise(() => undefined));
		fireEvent.click(again[0] as HTMLElement);
		await waitFor(() => expect(api.start).toHaveBeenCalledOnce());
	});

	it("scrolls to the review when the notice led here, and only then", async () => {
		const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
		setUp([review()]);
		const { unmount } = open();
		expect(await screen.findByText(REVIEW.headline)).toBeVisible();
		expect(scroll).not.toHaveBeenCalled();
		unmount();
		window.location.hash = "#review";
		try {
			open();
			expect(await screen.findByText(REVIEW.headline)).toBeVisible();
			expect(scroll.mock.contexts).toEqual([screen.getByRole("heading", { name: /^Resume review/ })]);
		} finally {
			window.location.hash = "";
			scroll.mockRestore();
		}
	});

	it("doesn't blame Knowledge when only the application changed", async () => {
		setUp([review({}, { outdated: true })]);
		api.data.facts = FACTS.map((entry) => ({ ...entry, updatedAt: NOW }));
		open();
		const shown = await section();
		expect(await shown.findByRole("button", { name: "Review again" })).toBeVisible();
		await waitFor(() => expect(cache.isFetching()).toBe(0));
		expect(shown.queryByText(/since this review/)).not.toBeInTheDocument();
	});

	it("says that Knowledge changed when only a story did", async () => {
		setUp([review({}, { outdated: true })]);
		api.data.stories = [{ id: "clock", data: { title: "Clock" }, createdAt: new Date(SENT), updatedAt: NOW }];
		open();
		expect(await screen.findByText("Knowledge changed since this review.")).toBeVisible();
	});

	it.each([
		["Tell Dr. Vale how it runs. She owns it.", "Tell Dr. Vale how it runs", "She owns it."],
		["Lead with the U.S. Navy rollout. It's the closest.", "Lead with the U.S. Navy rollout", "It's the closest."],
		["Give the size today. 412 robots at three sites.", "Give the size today", "412 robots at three sites."],
		["Bring approx. 40 numbers.", "Bring approx. 40 numbers.", ""],
		["Ask Ms. J. Vale first.", "Ask Ms. J. Vale first.", ""],
	])("splits a talking point after its first sentence, not at an abbreviation: %s", async (text, title, detail) => {
		setUp([review({ talkingPoints: [{ text, factIds: [] }], gaps: [] })]);
		open();
		const shown = await section();
		expect(shown.getByRole("listitem").textContent).toBe(`1${title}${detail}`);
	});

	it.each([
		["once the interview is over", "2027-01-12T12:00:00Z", "How did it go?"],
		["minutes before it starts", "2027-01-12T09:55:00Z", undefined],
	])("stays readable %s, where a notice can still lead", async (_, at, title) => {
		const now = new Date(at);
		setUp([review()]);
		const { unmount } = open({ now });
		expect(await screen.findByText(REVIEW.headline)).toBeVisible();
		if (title) expect(screen.getByText(title)).toBeVisible();
		unmount();

		cache.clear();
		setUp([]);
		open({ now });
		await waitFor(() => expect(api.runs).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(cache.isFetching()).toBe(0));
		expect(screen.queryByRole("region", { name: /Resume review/ })).not.toBeInTheDocument();
	});

	it("shows only a review of this round", async () => {
		setUp([review({}, { interviewId: "earlier-round" })]);
		open();
		expect(await button("Start the review")).toBeVisible();
		expect(screen.queryByText(REVIEW.headline)).not.toBeInTheDocument();
	});
});

describe("starting a review", () => {
	it("starts nothing until the button is pressed, then shows its steps and the result without a reload", async () => {
		open();
		expect(await screen.findByText("See how the resume you sent holds up")).toBeVisible();
		expect(screen.getByText(/and what changed since Dec 18\.$/)).toBeVisible();
		expect(api.start).not.toHaveBeenCalled();

		const run = reviewRun({ status: "running", at: 1, members: [...answered, member("C", "reading")] });
		api.start.mockImplementation(async () => {
			working(run);
			return run;
		});
		fireEvent.click(await button("Start the review"));
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Reviewingat step 2 of 4 · 3 min"));
		expect(api.start.mock.lastCall?.[0]).toEqual({ applicationId: "job", interviewId: "round", locale: "en-US" });
		expect(screen.queryByRole("button", { name: "Start the review" })).not.toBeInTheDocument();
		const steps = within(screen.getByRole("list", { name: "Review steps" }));
		expect(steps.getByText("Halden Robotics resume, sent Dec 18, and the saved posting")).toBeVisible();
		expect(steps.getByText("2 of 3 reviewers are done")).toBeVisible();
		expect(steps.getByText("A").parentElement).toHaveTextContent("A · 86% · Yes");
		expect(steps.getByText("C").parentElement).toHaveTextContent("C · Reading");
		expect(steps.queryByRole("button")).not.toBeInTheDocument();
		expect(steps.getByText("Steps 3 to 4 haven't started.")).toBeVisible();
		expect(
			screen.getByText("You can leave this page. Dorel posts in this job's conversation when the review is ready."),
		).toBeVisible();

		// The run ends before the page has read what it saved: the start button must not come back in between.
		// Nor may a review say it was "Built".
		const seen: boolean[] = [];
		const watch = new MutationObserver(() =>
			seen.push(!!screen.queryByText("See how the resume you sent holds up") || !!screen.queryByText("Built")),
		);
		watch.observe(document.body, { childList: true, subtree: true });
		vi.setSystemTime(new Date(NOW.getTime() + 60_000));
		setUp([review({}, { createdAt: new Date(NOW.getTime() + 50_000) })]);
		working(reviewRun({ status: "completed", at: 3 }));
		await act(() => cache.invalidateQueries({ queryKey: ["builds"] }));
		expect(await screen.findByText(REVIEW.headline)).toBeVisible();
		watch.disconnect();
		expect(seen).not.toContain(true);
		await waitFor(() => expect(screen.queryByRole("list", { name: "Review steps" })).not.toBeInTheDocument());
	});

	it("says so when what the review saved can't be read, and reads it again", async () => {
		cache.setDefaultOptions({ queries: { ...cache.getDefaultOptions().queries, retry: false } });
		working(reviewRun({ status: "running", at: 3 }));
		open();
		expect(await screen.findByRole("status")).toHaveTextContent("Reviewing");
		let fails = true;
		Object.defineProperty(api.data, "savedItems", {
			get: () => {
				if (fails) throw new ORPCError("BAD_REQUEST");
				return [briefing, review({}, { createdAt: NOW })];
			},
		});
		vi.setSystemTime(new Date(NOW.getTime() + 60_000));
		working(reviewRun({ status: "completed", at: 3 }));
		await act(() => cache.invalidateQueries({ queryKey: ["builds"] }));
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Finished"));
		const again = await button("Try again");
		expect(screen.queryByRole("button", { name: "Start the review" })).not.toBeInTheDocument();
		fails = false;
		fireEvent.click(again);
		expect(await screen.findByText(REVIEW.headline)).toBeVisible();
	});

	it("offers no new review while it can't tell whether one is on its way", async () => {
		api.runs.mockRejectedValue(new ORPCError("INTERNAL_SERVER_ERROR"));
		open();
		expect(await screen.findByText("Couldn't load the review's steps.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Start the review" })).not.toBeInTheDocument();
		api.runs.mockResolvedValue([]);
		fireEvent.click(await button("Try again"));
		expect(await button("Start the review")).toBeVisible();
	});

	it("keeps the started run when an older read of the list comes back after it", async () => {
		const { unmount } = open();
		expect(await button("Start the review")).toBeVisible();
		unmount();
		let answer: (runs: Build[]) => void = () => undefined;
		api.runs.mockReturnValue(new Promise<Build[]>((resolve) => (answer = resolve)));
		open();
		const run = reviewRun({ status: "running", at: 1, members: answered });
		api.run.mockResolvedValue(run);
		api.start.mockResolvedValue(run);
		fireEvent.click(await button("Start the review"));
		expect(await screen.findByRole("status")).toHaveTextContent("Reviewing");
		await act(async () => {
			answer([]);
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		expect(screen.getByRole("status")).toHaveTextContent("Reviewing");
		expect(screen.queryByRole("button", { name: "Start the review" })).not.toBeInTheDocument();
	});

	it("doesn't take what it asked for on one job to the next", async () => {
		setUp([review()]);
		const view = open({ application: { ...application, jobDescription: "" } });
		fireEvent.click(await button("Review again"));
		expect(await screen.findByText("Add the job posting first")).toBeVisible();
		view.rerender(tab({ application: { ...application, id: "other", jobDescription: "" } }));
		expect(await button("Review again")).toBeVisible();
		expect(screen.queryByText("Add the job posting first")).not.toBeInTheDocument();
	});

	it("asks for the resume when none was sent, A to Z, and reviews the picked one", async () => {
		api.start.mockReturnValue(new Promise(() => undefined));
		open({ application: { ...application, sentResumeVersionId: null, resumeId: null } });
		expect(await screen.findByText("Which resume did you send?")).toBeVisible();
		expect(screen.getByRole("button", { name: "Start the review" })).toBeDisabled();
		const field = screen.getByRole("combobox", { name: "Resume you sent" });
		fireEvent.click(field);
		const options = await screen.findAllByRole("option");
		expect(options.map((option) => option.textContent)).toEqual([
			"Backend platform resumeEdited Nov 30",
			"Robotics resumeEdited Dec 17",
			"Staff engineer resumeEdited Oct 9",
		]);
		fireEvent.click(options[0] as HTMLElement);
		await waitFor(() => expect(field).toHaveTextContent("Backend platform resume"));
		fireEvent.click(screen.getByRole("button", { name: "Start the review" }));
		await waitFor(() => expect(api.start.mock.lastCall?.[0]).toMatchObject({ resumeId: "backend" }));
	});

	it("starts with the job's own resume chosen", async () => {
		open({ application: { ...application, sentResumeVersionId: null } });
		expect(await screen.findByRole("combobox", { name: "Resume you sent" })).toHaveTextContent("Robotics resume");
	});

	it("reviews the same picked resume again", async () => {
		api.start.mockReturnValue(new Promise(() => undefined));
		setUp([review({ resume: { source: "picked", name: "Backend platform resume", date: SENT, id: "backend" } })]);
		open({ application: { ...application, sentResumeVersionId: null } });
		expect(await screen.findByText("edited Dec 18")).toBeVisible();
		expect(await screen.findByRole("link", { name: "Backend platform resume" })).toBeVisible();
		fireEvent.click(await button("Review again"));
		await waitFor(() => expect(api.start.mock.lastCall?.[0]).toMatchObject({ resumeId: "backend" }));
	});

	it("asks which resume before reviewing again when the picked one is gone, and keeps the review", async () => {
		setUp([review({ resume: { source: "picked", name: "Old resume", date: SENT, id: "deleted" } })]);
		open({ application: { ...application, sentResumeVersionId: null } });
		fireEvent.click(await button("Review again"));
		expect(await screen.findByText("Which resume did you send?")).toBeVisible();
		expect(screen.getByText(REVIEW.headline)).toBeVisible();
		expect(api.start).not.toHaveBeenCalled();
	});

	it("asks for the posting first", async () => {
		open({ application: { ...application, jobDescription: " " } });
		expect(await screen.findByText("Add the job posting first")).toBeVisible();
		fireEvent.click(await button("Add posting"));
		expect(onEditDetails).toHaveBeenCalledOnce();
	});

	it("says once that it needs AI, and keeps a saved review without the button", async () => {
		api.data.providers = [];
		api.data.savedItems = [];
		const { unmount } = open();
		expect(
			await screen.findByText("A timed plan, your opening, likely questions and the resume review need AI."),
		).toBeVisible();
		await waitFor(() => expect(api.runs).toHaveBeenCalled());
		expect(screen.queryByRole("region", { name: /Resume review/ })).not.toBeInTheDocument();
		unmount();

		cache.clear();
		setUp([]);
		const plan = open();
		expect(await screen.findByText("The resume review needs AI.")).toBeVisible();
		plan.unmount();

		cache.clear();
		api.data.savedItems = [review()];
		open();
		expect(await screen.findByText(REVIEW.headline)).toBeVisible();
		expect(screen.queryByRole("button", { name: "Review again" })).not.toBeInTheDocument();
	});

	it("without a round, says what adding one brings", async () => {
		open({ interview: undefined });
		expect(
			screen.getByText(
				"Once a round is scheduled, Interview prep builds a timed plan, your opening and the questions to ask, and reviews the resume you sent.",
			),
		).toBeVisible();
	});

	it.each([
		["no-resume", "Which resume did you send?"],
		["no-posting", "Add the job posting first"],
		["no-interview", "Add an interview to plan for it"],
	])("shows the server's refusal %s as its own state, not as a toast", async (reason, title) => {
		api.start.mockRejectedValue(new ORPCError("PRECONDITION_FAILED", { message: "No.", data: { reason } }));
		open();
		fireEvent.click(await button("Start the review"));
		expect(await screen.findByText(title)).toBeVisible();
		expect(api.toast).not.toHaveBeenCalled();
	});

	it("shows a refusal for a missing connection as the AI notice", async () => {
		api.start.mockImplementation(async () => {
			api.data.providers = [];
			throw new ORPCError("PRECONDITION_FAILED", { message: "No.", data: { reason: "no-connection" } });
		});
		open();
		fireEvent.click(await button("Start the review"));
		expect(await screen.findByText("The resume review needs AI.")).toBeVisible();
		expect(api.toast).not.toHaveBeenCalled();
	});

	it("offers the button again once what was missing is there", async () => {
		api.start.mockRejectedValue(
			new ORPCError("PRECONDITION_FAILED", { message: "No.", data: { reason: "no-posting" } }),
		);
		const { rerender } = open();
		fireEvent.click(await button("Start the review"));
		expect(await screen.findByText("Add the job posting first")).toBeVisible();
		rerender(tab({ application: { ...application, jobDescription: "A new posting." } }));
		expect(await button("Start the review")).toBeVisible();
	});

	it("follows a review that another window started", async () => {
		open();
		const start = await button("Start the review");
		api.start.mockImplementation(async () => {
			working(reviewRun({ status: "running", at: 0 }));
			throw new ORPCError("CONFLICT", { message: "Busy." });
		});
		fireEvent.click(start);
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Reviewingat step 1 of 4"));
		expect(api.toast).toHaveBeenCalledWith(
			expect.objectContaining({ description: "A review of this application is already on its way." }),
		);
	});
});

describe("a review on its way", () => {
	it("is canceled after a confirmation, and the earlier review stays below it", async () => {
		setUp([review({}, { createdAt: new Date("2027-01-06T08:00:00Z") })]);
		working(reviewRun({ status: "running", at: 1, members: answered }));
		open();
		const cancel = await button("Cancel this run");
		expect(screen.getByText(REVIEW.headline)).toBeVisible();
		expect(screen.queryByRole("button", { name: "Review again" })).not.toBeInTheDocument();
		api.confirm.mockResolvedValueOnce(false);
		fireEvent.click(cancel);
		await waitFor(() => expect(api.confirm).toHaveBeenCalledOnce());
		await waitFor(() => expect(cancel).toBeEnabled());
		expect(api.cancel).not.toHaveBeenCalled();
		api.cancel.mockImplementation(async () => working(reviewRun({ status: "canceled", at: 1 })));
		fireEvent.click(cancel);
		expect(await button("Review again")).toBeVisible();
		expect(api.cancel.mock.lastCall?.[0]).toEqual({ id: "run" });
		expect(screen.queryByRole("list", { name: "Review steps" })).not.toBeInTheDocument();
	});

	it("says what a paused one waits for and tries now", async () => {
		working(
			reviewRun({ status: "paused", at: 1, members: [...answered, member("C", "limited", { noteCode: "waiting" })] }),
		);
		open();
		expect(await screen.findByText("Waiting for Work key")).toBeVisible();
		expect(
			screen.getByText(/^Nothing is needed from you\. I go on at 4:00 PM( UTC)? when the limit resets\.$/),
		).toBeVisible();
		expect(screen.getByRole("status")).toHaveTextContent("Pausedat step 2 of 4 · 3 min");
		expect(screen.getByText("C").parentElement?.textContent).toMatch(/^C · Provider limit$/);
		api.resume.mockImplementation(async () => working(reviewRun({ status: "running", at: 1, members: answered })));
		fireEvent.click(screen.getByRole("button", { name: "Resume now" }));
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Reviewing"));
		expect(api.resume.mock.lastCall?.[0]).toEqual({ id: "run" });
	});

	it("says why it failed and what it kept, and retries", async () => {
		working(reviewRun({ status: "failed", at: 2, members: answered, failureCode: "review-unreadable" }));
		open();
		expect(await screen.findByText("Compare with Knowledge failed")).toBeVisible();
		expect(screen.getByRole("status").textContent).toBe("Failedat step 3 of 4 · 3 min");
		expect(
			screen.getByText("The review's reply couldn't be read twice. Steps 1 to 2 are kept. Retry starts at step 3."),
		).toBeVisible();
		expect(screen.getByText("Fit 86%, 78% and 90%")).toBeVisible();
		expect(screen.getByText("Not started: Save the review")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Start the review" })).not.toBeInTheDocument();
		api.retry.mockImplementation(async () => working(reviewRun({ status: "running", at: 2 })));
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Reviewing"));
	});

	it("offers a new review beside Retry, since a run keeps the resume and the connections it started with", async () => {
		working(reviewRun({ status: "failed", at: 2, failureCode: "unknown" }));
		api.start.mockReturnValue(new Promise(() => undefined));
		const { unmount } = open();
		expect(await button("Retry")).toBeVisible();
		fireEvent.click(await button("Review again"));
		await waitFor(() => expect(api.start).toHaveBeenCalledOnce());
		expect(api.retry).not.toHaveBeenCalled();
		unmount();

		cache.clear();
		open({ application: { ...application, sentResumeVersionId: null } });
		fireEvent.click(await button("Review again"));
		expect(await screen.findByText("Which resume did you send?")).toBeVisible();
		expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
	});

	it("offers a new review, not Retry, when the picked resume is gone", async () => {
		working(reviewRun({ status: "failed", at: 0, failureCode: "review-resume-gone" }));
		open({ application: { ...application, sentResumeVersionId: null } });
		expect(await screen.findByText("The resume you picked is gone. Pick another one.")).toBeVisible();
		expect(screen.getByText("Which resume did you send?")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
	});

	it("leaves out a failure of another round's review", async () => {
		working(reviewRun({ status: "failed", at: 2, failureCode: "review-unreadable", interviewId: "earlier" }));
		open();
		expect(await button("Start the review")).toBeVisible();
		expect(screen.queryByText("Compare with Knowledge failed")).not.toBeInTheDocument();
	});

	it("ignores the job's resume builds", async () => {
		api.runs.mockResolvedValue([{ ...reviewRun({ status: "running", at: 1 }), procedure: "resume-package" }]);
		open();
		expect(await button("Start the review")).toBeVisible();
		expect(api.run).not.toHaveBeenCalled();
	});
});

it("opens an earlier review read-only and without the plan", async () => {
	const version = review({}, { outdated: true });
	setUp([version]);
	open({ version });
	const shown = await section();
	expect(shown.getByText(REVIEW.headline)).toBeVisible();
	expect(screen.getByText(/Technical interview/)).toHaveTextContent("video call");
	expect(screen.queryByText("Your plan")).not.toBeInTheDocument();
	expect(shown.queryByText(/since this review/)).not.toBeInTheDocument();
	fireEvent.click(shown.getByRole("button", { name: /Housekeeping/ }));
	expect(shown.getByText("Terraform")).toBeVisible();
	for (const name of ["Review again", "Edit interview", "Add to Knowledge: Terraform", "Add: Salary"])
		expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
});

it.each([
	["Video call", "60 min · video call · in 3 days"],
	["", "60 min · in 3 days"],
])("writes the round's line for the place '%s'", async (location, end) => {
	open({ interview: { ...interview, location } });
	expect((await screen.findByText(/^Technical interview ·/)).textContent).toContain(end);
});

describe("the refresh switch says what a scheduled run makes", () => {
	const line = /^The plan (only|and the resume review) · /;
	it("the plan and the review", async () => {
		open();
		await waitFor(() =>
			expect(screen.getByText(line).textContent).toMatch(/^The plan and the resume review · .+ · Work key$/),
		);
	});
	it.each([
		["builds are off for the account", () => (api.data.profile = { builtInBuilds: false }), {}],
		["builds are off on the server", () => (api.flags.builtInBuilds = false), {}],
		["no resume was sent", () => undefined, { sentResumeVersionId: null }],
		["there is no posting", () => undefined, { jobDescription: null }],
	])("the plan only, when %s", async (_, arrange, change) => {
		arrange();
		open({ application: { ...application, ...change } });
		await screen.findByText(line);
		// The account's own setting can load after the line first shows.
		await waitFor(() => expect(cache.isFetching()).toBe(0));
		expect(screen.getByText(line).textContent).toMatch(/^The plan only · /);
	});
});
