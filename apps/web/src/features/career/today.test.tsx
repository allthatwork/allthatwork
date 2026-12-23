// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invalidateAccountScope } from "@/libs/auth/account-scope";

type LinkProps = {
	children?: ReactNode;
	to: string;
	params?: Record<string, string>;
	search?: Record<string, string>;
};

const api = vi.hoisted(() => ({
	applications: [] as unknown[],
	notifications: [] as unknown[],
	push: vi.fn(),
	documents: [] as unknown[],
	briefings: [] as unknown[],
	offers: [] as unknown[],
	opportunities: [] as unknown[],
	leftOut: [] as unknown[],
	facts: [] as unknown[],
	search: null as unknown,
	schedules: [] as unknown[],
	saveSchedule: vi.fn(),
	runSchedule: vi.fn(),
	logFollowUp: vi.fn(),
	readRoles: vi.fn(),
	track: vi.fn(),
	dismiss: vi.fn(),
	prepare: vi.fn(),
	toast: vi.fn(),
	profile: { lanes: [] as string[] } as Record<string, unknown>,
	/** Holds the saved offers back until resolved, to show the brief while they load. */
	offersGate: null as Promise<void> | null,
	/** Fails the saved offers query when true. */
	offersFail: false,
	/** How many times the saved offers were fetched. */
	offersCalls: 0,
	breakpoint: "desktop" as "mobile" | "desktop",
	/** Resolves the application list only when true, to show the brief while it loads. */
	loaded: true,
	user: { id: "today-user", timezone: "UTC", interviewReminders: true, noReplyDays: 7 } as Record<string, unknown>,
}));

vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast, close: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, queryFn: (input?: { kind?: string }) => Promise<unknown> = async () => []) => ({
		key: () => [name],
		queryKey: (options?: { input?: unknown }) => [name, options?.input],
		queryOptions: (options?: { input?: { kind?: string } }) => ({
			queryKey: [name, options?.input],
			queryFn: () => queryFn(options?.input),
			staleTime: Infinity,
		}),
		mutationKey: () => [name],
		mutationOptions: () => ({ mutationFn: vi.fn() }),
	});
	return {
		orpc: {
			applications: {
				key: () => ["applications"],
				listSummary: endpoint("applications", () =>
					api.loaded ? Promise.resolve(api.applications) : new Promise(() => {}),
				),
			},
			documents: { list: endpoint("documents", async () => api.documents) },
			career: {
				notifications: endpoint("notifications", async () => api.notifications),
				savedItems: endpoint("saved", async (input) => {
					if (input?.kind === "briefing") return api.briefings;
					api.offersCalls += 1;
					await api.offersGate;
					if (api.offersFail) throw new Error("Saved offers failed");
					return api.offers;
				}),
				opportunities: endpoint("opportunities", () => api.readRoles()),
				leftOutRoles: endpoint("leftOutRoles", async () => ({ companies: api.leftOut, pending: 0 })),
				facts: endpoint("facts", async () => api.facts),
				roleSearch: endpoint("roleSearch", async () => api.search),
				profile: endpoint("profile", async () => api.profile),
				schedules: endpoint("schedules", async () => api.schedules),
				saveSchedule: { mutationOptions: () => ({ mutationFn: (input: unknown) => api.saveSchedule(input) }) },
				runSchedule: { mutationOptions: () => ({ mutationFn: (input: unknown) => api.runSchedule(input) }) },
			},
		},
		client: { career: { trackOpportunity: api.track, dismissOpportunity: api.dismiss } },
		prepareRpc: api.prepare,
	};
});
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to, params, search }: LinkProps) => (
		<a
			href={
				Object.entries(params ?? {}).reduce(
					(href, [key, value]) => href.replace(`{-$${key}}`, value).replace(`$${key}`, value),
					to,
				) + (search ? `?${new URLSearchParams(search)}` : "")
			}
		>
			{children}
		</a>
	),
	useRouteContext: () => ({ session: { user: api.user } }),
	useRouter: () => ({ history: { push: api.push } }),
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@/features/applications/use-application-actions", () => ({
	useApplicationActions: () => ({ logFollowUp: { isPending: false, mutate: api.logFollowUp } }),
}));
vi.mock("@/features/applications/calendar", () => ({ interviewCalendarAction: () => ({ onClick: vi.fn() }) }));
vi.mock("@/features/documents/documents-page", () => ({ DropToImport: () => null }));
vi.mock("@/features/documents/document-status", () => ({ DocumentStatusBadge: () => null }));
vi.mock("@/features/documents/use-start-document", () => ({
	useStartDocument: () => ({ startBlank: vi.fn(), trySample: vi.fn(), creating: false }),
}));
vi.mock("@/features/settings/use-save-timezone", () => ({
	useSaveTimezone: () => vi.fn(async () => {}),
	// The device sits in Berlin in every test, apart from the account's own timezone.
	deviceTimeZone: () => "Europe/Berlin",
}));
vi.mock("./schedule-sheet", () => ({
	ScheduleSheet: () => null,
	rollForward: vi.fn(),
	scheduleKind: (kind: string) => ({ title: kind }),
}));

const { TodayHero, TodayPage } = await import("./today");
// Read from disk: the test runner leaves CSS imports empty.
const sceneCss = readFileSync(join(import.meta.dirname, "today-scene.css"), "utf8");

// Friday 11 December 2026, 09:00 UTC.
const NOW = new Date("2026-12-11T09:00:00Z");

function application(id: string, company: string, interviews: { id: string; at: string }[]) {
	return {
		id,
		company,
		role: "Platform Engineer",
		status: "interview",
		closedReason: null,
		followUpAt: null,
		followUpNote: null,
		appliedAt: new Date("2026-12-01T12:00:00Z"),
		activity: interviews.map(({ id: interviewId, at }) => ({
			id: interviewId,
			type: "interview",
			at: new Date(at),
			kind: "technical",
			durationMinutes: 45,
			timezone: "UTC",
			location: "",
			notes: "",
			participants: [],
			audience: "other",
		})),
	};
}

const notification = (id: string, readAt: Date | null) => ({
	id,
	readAt,
	createdAt: new Date("2026-12-11T08:00:00Z"),
	title: "Briefing ready",
	body: "",
	url: "/dashboard/applications/northstar/prepare",
	notice: { type: "briefing", company: "Northstar", role: "Platform Engineer" },
});

const resume = { id: "resume-1", type: "resume", name: "Platform resume", editedAt: new Date("2026-12-10T10:00:00Z") };

function show(children: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		</I18nProvider>,
	);
	return { ...view, client };
}

/** The section headings in reading order (empty states carry their own headings, left out here). */
/** An element the test needs, failing the test when it's missing. */
function found<T extends Element>(element: T | null | undefined): HTMLElement {
	if (!(element instanceof HTMLElement)) throw new Error("Element not found");
	return element;
}

const section = (name: string | RegExp) => found(screen.getByRole("heading", { name }).closest("section"));

const headings = () =>
	[...document.querySelectorAll("section > h2[id]")].map((heading) => heading.firstChild?.textContent);

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	api.applications = [];
	api.notifications = [];
	api.documents = [];
	api.briefings = [];
	api.offers = [];
	api.opportunities = [];
	api.leftOut = [];
	api.facts = [];
	api.search = null;
	api.schedules = [];
	api.saveSchedule.mockReset().mockResolvedValue({});
	api.runSchedule.mockReset().mockResolvedValue(undefined);
	api.logFollowUp.mockReset();
	api.readRoles.mockReset().mockImplementation(async () => api.opportunities);
	api.track.mockReset();
	api.dismiss.mockReset();
	api.prepare.mockReset();
	api.toast.mockReset();
	api.profile = { lanes: [] };
	api.offersGate = null;
	api.offersFail = false;
	api.offersCalls = 0;
	api.breakpoint = "desktop";
	api.loaded = true;
	api.user = { id: "today-user", timezone: "UTC", interviewReminders: true, noReplyDays: 7 };
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("Today's brief: date, counts and landscape on the account's clock", () => {
	// 10:00 UTC on the 12th: 19:00 that day in Tokyo, 02:00 that day in Los Angeles.
	const interviewOnThe12th = () => [application("northstar", "Northstar", [{ id: "i1", at: "2026-12-12T10:00:00Z" }])];

	it("shows Tokyo's Saturday night when the account is on Tokyo time, whatever the device says", async () => {
		vi.setSystemTime(new Date("2026-12-11T18:00:00Z"));
		api.user = { ...api.user, timezone: "Asia/Tokyo" };
		api.applications = interviewOnThe12th();
		const { container } = show(<TodayHero now={new Date()} />);
		expect(screen.getByText("Saturday, December 12")).toBeTruthy();
		await waitFor(() => expect(screen.getByText("1 interview")).toBeTruthy());
		// The device's zone is named once, with the switch to it.
		expect(screen.getByText(/times in Tokyo · this device is on Berlin time/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Use Berlin time" })).toBeTruthy();
		expect(container.querySelector("[data-today-period]")?.getAttribute("data-today-period")).toBe("night");
		expect(container.querySelector("[data-today-scene]")?.getAttribute("data-period")).toBe("night");
	});

	it("shows Los Angeles's Friday morning for the same instant, with the interview tomorrow", async () => {
		vi.setSystemTime(new Date("2026-12-11T18:00:00Z"));
		api.user = { ...api.user, timezone: "America/Los_Angeles" };
		api.applications = interviewOnThe12th();
		const { container } = show(<TodayHero now={new Date()} />);
		expect(screen.getByText("Friday, December 11")).toBeTruthy();
		await waitFor(() => expect(screen.getByText("Nothing due today")).toBeTruthy());
		expect(container.querySelector("[data-today-period]")?.getAttribute("data-today-period")).toBe("morning");
		expect(container.querySelector("[data-today-scene]")?.getAttribute("data-period")).toBe("morning");
	});

	it("draws one static SVG with each period's palette, a round sun or moon, and stars only at night", () => {
		for (const [clock, period] of [
			["06:00", "morning"],
			["13:00", "afternoon"],
			["18:00", "evening"],
			["23:00", "night"],
		] as const) {
			const { container, unmount } = show(<TodayHero now={new Date(`2026-12-11T${clock}:00Z`)} />);
			expect(container.querySelector("[data-today-period]")?.getAttribute("data-today-period")).toBe(period);
			// One picture on the page, and it is one SVG.
			const scenes = container.querySelectorAll("[data-today-scene]");
			expect(scenes).toHaveLength(1);
			const scene = scenes[0];
			expect(scene?.getAttribute("aria-hidden")).toBe("true");
			expect(scene?.querySelectorAll(":scope > svg")).toHaveLength(1);
			// The period's sun or moon is a circle in a square viewBox that is fitted, never stretched: round.
			const sun = scene?.querySelector(`[data-scene=sun][data-period=${period}]`);
			expect(sun?.getAttribute("viewBox")).toBe("0 0 100 100");
			expect(sun?.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
			// A static, local picture: no images or links to fetch, and colours only through the scene tokens.
			expect(container.querySelector("image, img, use")).toBeNull();
			expect(scene?.innerHTML).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
			expect(scene?.innerHTML).not.toMatch(/fill="#|stroke="#|fill:#|stroke:#/);
			unmount();
		}
	});

	it("shows only the period's own sun or moon, and stars only at night (today-scene.css)", () => {
		const rules = sceneCss.replace(/\s+/g, " ");
		expect(rules).toContain(
			'[data-today-scene] [data-scene="sun"], [data-today-scene] [data-scene="stars"] { display: none; }',
		);
		for (const period of ["morning", "afternoon", "evening", "night"])
			expect(rules).toContain(`[data-today-period="${period}"] [data-scene="sun"][data-period="${period}"]`);
		expect(rules).toContain('[data-today-period="night"] [data-scene="stars"] { display: inline; }');
	});

	it("puts the picture below the text on phones", () => {
		api.breakpoint = "mobile";
		const { container } = show(<TodayHero now={NOW} />);
		const scenes = container.querySelectorAll("[data-today-scene]");
		expect(scenes).toHaveLength(1);
		expect(scenes[0]?.getAttribute("data-today-scene")).toBe("below");
		expect(scenes[0]?.previousElementSibling?.textContent).toContain("Friday, December 11");
	});

	it("shows no count while the applications load, never a zero", async () => {
		api.loaded = false;
		show(<TodayHero now={NOW} />);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(screen.queryByText("Nothing due today")).toBeNull();
		expect(screen.queryByText(/^0 /)).toBeNull();
	});

	it("waits for saved offers before counting, since an offer's reply date decides whether it needs you", async () => {
		let release = () => {};
		api.offersGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// At Offer with a follow-up next week: without the offer's reply date it reads as that follow-up, not yet due.
		api.applications = [
			{
				...application("parcel", "Parcel", []),
				status: "offer",
				followUpAt: new Date("2026-12-18T09:00:00Z"),
			},
		];
		api.offers = [
			{
				id: "o1",
				applicationId: "parcel",
				createdAt: new Date("2026-12-10T09:00:00Z"),
				data: { kind: "offer", respondBy: "2026-12-14T17:00:00Z" },
			},
		];
		show(<TodayHero now={NOW} />);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(screen.queryByText("Nothing due today")).toBeNull();
		expect(screen.queryByText(/needs? attention/)).toBeNull();
		release();
		await waitFor(() => expect(screen.getByText("1 needs attention")).toBeTruthy());
	});

	it("counts unread schedule results and leaves interviews out when reminders are off", async () => {
		api.user = { ...api.user, interviewReminders: false };
		api.applications = [application("northstar", "Northstar", [{ id: "i1", at: "2026-12-11T10:30:00Z" }])];
		api.notifications = [notification("n1", null), notification("n2", null), notification("n3", new Date())];
		show(<TodayHero now={NOW} />);
		await waitFor(() => expect(screen.getByText("2 unread results")).toBeTruthy());
	});
});

describe("Today's columns", () => {
	it("leads with Next up and lists the featured interview once, then Needs you, New roles, Coming up and documents", async () => {
		api.applications = [
			application("northstar", "Northstar", [{ id: "i1", at: "2026-12-11T10:30:00Z" }]),
			application("cairn", "Cairn", [{ id: "i2", at: "2026-12-14T13:00:00Z" }]),
		];
		api.documents = [resume];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("heading", { name: "Next up" })).toBeTruthy());

		const nextUp = section("Next up");
		expect(within(nextUp).getByText(/Northstar/)).toBeTruthy();
		expect(
			within(nextUp)
				.getByRole("link", { name: /Prepare/ })
				.getAttribute("href"),
		).toBe("/dashboard/applications/northstar/prepare?round=i1");
		expect(within(nextUp).getByRole("button", { name: "Add to calendar" })).toBeTruthy();
		// Coming up skips the interview Next up shows, and keeps the rest.
		const comingUp = section(/Coming up/);
		expect(within(comingUp).queryByText(/Northstar/)).toBeNull();
		expect(within(comingUp).getByText(/Cairn/)).toBeTruthy();
		expect(screen.getAllByText(/Northstar/)).toHaveLength(1);

		await waitFor(() => expect(screen.getByRole("heading", { name: "New roles" })).toBeTruthy());
		expect(headings()).toEqual(["Next up", "Needs you", "New roles", "Coming up", "Recent documents"]);
		const main = found(document.querySelector("[data-brief=main]"));
		const aside = found(document.querySelector("[data-brief=aside]"));
		expect(within(main).queryByRole("heading", { name: /Coming up/ })).toBeNull();
		expect(within(aside).getByRole("heading", { name: "Recent documents" })).toBeTruthy();
	});

	it("marks the Next up and Coming up applications with their primary lane, and No lane without one", async () => {
		api.applications = [
			{
				...application("northstar", "Northstar", [{ id: "i1", at: "2026-12-11T10:30:00Z" }]),
				targetingPrimaryLane: "Platform + reliability",
			},
			{
				...application("cairn", "Cairn", [{ id: "i2", at: "2026-12-14T13:00:00Z" }]),
				targetingPrimaryLane: "AI agents",
				targetingSecondaryLane: "Platform + reliability",
			},
			application("bloom", "Bloom", [{ id: "i3", at: "2026-12-15T13:00:00Z" }]),
		];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("heading", { name: "Next up" })).toBeTruthy());

		const nextUp = within(section("Next up")).getByRole("img", { name: "Platform + reliability" });
		expect(nextUp.getAttribute("data-lane-mark")).toBe("layers blue");
		expect(nextUp.getAttribute("title")).toBe("Platform + reliability");
		const comingUp = section(/Coming up/);
		const marks = within(comingUp).getAllByRole("img");
		expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual(["AI agents", "No lane"]);
		expect(marks.map((mark) => mark.getAttribute("data-lane-mark"))).toEqual(["nodes purple", "none"]);
	});

	it("keeps Coming up's heading and Calendar when its only event is the interview in Next up", async () => {
		api.applications = [application("northstar", "Northstar", [{ id: "i1", at: "2026-12-12T10:30:00Z" }])];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("heading", { name: "Next up" })).toBeTruthy());
		const comingUp = section(/Coming up/);
		expect(within(comingUp).getByRole("link", { name: "Calendar" })).toBeTruthy();
		expect(within(comingUp).queryByText(/once you save a job/)).toBeNull();
		expect(within(comingUp).queryByText(/Northstar/)).toBeNull();
	});

	it("says Open briefing when the featured interview has one", async () => {
		api.applications = [application("northstar", "Northstar", [{ id: "i1", at: "2026-12-12T10:30:00Z" }])];
		api.briefings = [{ id: "b1", interviewId: "i1", applicationId: "northstar", data: {} }];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("link", { name: /Open briefing/ })).toBeTruthy());
	});

	it("keeps the interview in Coming up when reminders are off, with no Next up", async () => {
		api.user = { ...api.user, interviewReminders: false };
		api.applications = [application("northstar", "Northstar", [{ id: "i1", at: "2026-12-11T10:30:00Z" }])];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("heading", { name: /Coming up/ })).toBeTruthy());
		expect(screen.queryByRole("heading", { name: "Next up" })).toBeNull();
		const comingUp = section(/Coming up/);
		expect(within(comingUp).getByText(/Northstar/)).toBeTruthy();
	});

	it("puts unread schedule results first, with their read controls, and no Next up", async () => {
		api.applications = [application("northstar", "Northstar", [{ id: "i1", at: "2026-12-11T10:30:00Z" }])];
		api.notifications = [notification("n1", null), notification("n2", new Date())];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("heading", { name: /From your schedules/ })).toBeTruthy());

		expect(headings()[0]).toBe("From your schedules");
		expect(screen.queryByRole("heading", { name: "Next up" })).toBeNull();
		expect(screen.getByRole("button", { name: "Mark as read" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Show 1 read" })).toBeTruthy();
		const aside = found(document.querySelector("[data-brief=aside]"));
		expect(within(aside).getByRole("heading", { name: /Needs you/ })).toBeTruthy();
		// The interview Next up would lead with stays on the page, under Coming up.
		expect(section(/Coming up/).textContent).toContain("Northstar");
		expect(within(aside).getByRole("heading", { name: /Schedules/ })).toBeTruthy();
	});

	it("leaves Coming up out beside unread schedule results while nothing is coming", async () => {
		api.applications = [application("northstar", "Northstar", [])];
		api.notifications = [notification("n1", null)];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("heading", { name: /From your schedules/ })).toBeTruthy());
		expect(screen.queryByRole("heading", { name: /Coming up/ })).toBeNull();
	});

	const schedule = (kind: string, values: object = {}) => ({
		id: kind,
		kind,
		applicationId: null,
		interviewId: null,
		query: "",
		lead: null,
		enabled: true,
		email: false,
		nextRunAt: new Date("2026-12-14T07:30:00Z"),
		timezone: "UTC",
		intervalDays: 3,
		aiProviderId: null,
		postingsPerRun: null,
		lastQueuedAt: null,
		lastRun: null,
		createdAt: new Date("2026-12-01T00:00:00Z"),
		...values,
	});

	it("says when the AI search runs next while New roles is empty, instead of offering to set up discovery", async () => {
		api.applications = [application("northstar", "Northstar", [])];
		api.notifications = [notification("n1", null)];
		api.schedules = [schedule("role-search")];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		expect(
			await screen.findByText(/^No new roles\. The AI search runs again on Mon, Dec 14 at 7:30.AM UTC\.$/),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Set up discovery" })).toBeNull();
	});

	it("lists the AI search first among the schedules, runs it now and pauses it with its number of postings", async () => {
		api.applications = [application("northstar", "Northstar", [])];
		api.notifications = [notification("n1", null)];
		api.schedules = [schedule("boards"), schedule("role-search", { aiProviderId: "made-up-ai", postingsPerRun: 35 })];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		const pause = await screen.findByRole("switch", { name: "role-search is on" });
		const panel = within(found(pause.closest("section")));
		expect(panel.getAllByRole("switch")[0]).toBe(pause);
		expect(panel.getAllByText(/^Every 3 days at 7:30.AM UTC · next /)).toHaveLength(2);
		fireEvent.click(found(panel.getAllByRole("button", { name: "Run now" })[0]));
		await waitFor(() => expect(api.runSchedule).toHaveBeenCalledWith({ id: "role-search" }));
		await waitFor(() =>
			expect(api.toast).toHaveBeenCalledWith({
				description: "Starting the AI search within a minute. New roles appear in Today.",
			}),
		);
		fireEvent.click(pause);
		await waitFor(() =>
			expect(api.saveSchedule).toHaveBeenCalledWith(
				expect.objectContaining({
					kind: "role-search",
					enabled: false,
					postingsPerRun: 35,
					aiProviderId: "made-up-ai",
				}),
			),
		);
	});

	it("gives a new account its setup actions", async () => {
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByText("Start with your resume")).toBeTruthy());
		expect(screen.getByRole("link", { name: /Choose a file/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Start blank" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try a sample" })).toBeTruthy();
		expect(screen.getByRole("heading", { name: "When you're ready" })).toBeTruthy();
	});
});

describe("Today's clock times in the account's language (card 182)", () => {
	afterEach(() => {
		i18n.loadAndActivate({ locale: "en-US", messages: {} });
	});

	const open = (locale: string, respondBy = "2026-12-14T23:59:00Z") => {
		i18n.loadAndActivate({ locale, messages: {} });
		// An interview at 17:30 today, and an offer to answer by the end of Monday the 14th (or another time).
		api.applications = [
			application("northstar", "Northstar", [{ id: "i1", at: "2026-12-11T17:30:00Z" }]),
			{ ...application("parcel", "Parcel", []), status: "offer" },
		];
		api.offers = [
			{
				id: "o1",
				applicationId: "parcel",
				createdAt: new Date("2026-12-10T09:00:00Z"),
				data: { kind: "offer", respondBy },
			},
		];
		show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
	};

	it.each([
		["en-US", "5:30 PM"],
		["de-DE", "17:30"],
	])("in %s shows the interview at 17:30 as %s in Next up", async (locale, time) => {
		open(locale);
		await waitFor(() => expect(screen.getByRole("heading", { name: "Next up" })).toBeTruthy());
		expect(section("Next up").textContent).toContain(time);
		if (locale === "en-US") expect(section("Next up").textContent).not.toContain("17:30");
	});

	it.each(["en-US", "ar-SA", "de-DE"])(
		"in %s says an offer due at 23:59 is due by the end of the day",
		async (locale) => {
			open(locale);
			await waitFor(() => expect(within(section(/Coming up/)).getByText(/Parcel/)).toBeTruthy());
			expect(within(section(/Coming up/)).getByText("Offer deadline · end of day")).toBeTruthy();
		},
	);

	it("gives an offer due at another time its clock", async () => {
		open("en-US", "2026-12-14T17:00:00Z");
		await waitFor(() => expect(within(section(/Coming up/)).getByText(/Parcel/)).toBeTruthy());
		expect(within(section(/Coming up/)).getByText("Offer deadline · 5:00 PM")).toBeTruthy();
	});
});

const role = (id: string, title: string, firstSeenAt: string, matches: string[]) => ({
	id,
	company: `${title} Co`,
	role: title,
	url: `https://example.com/jobs/${id}`,
	location: "",
	pay: [],
	matches,
	unknowns: [],
	source: "search",
	discoverySource: null,
	firstSeenAt: new Date(firstSeenAt),
	lastSeenAt: new Date(firstSeenAt),
	trackedApplicationId: null,
	contacts: [],
});

it("shows a finished resume review with its company and role, and opens it", async () => {
	api.notifications = [
		{
			...notification("review", null),
			url: "/dashboard/applications/northstar/saved",
			notice: { type: "interview-review", company: "Northstar", role: "Platform Engineer" },
		},
	];
	show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
	expect(await screen.findByText(/Resume review ready for .*Northstar/)).toBeTruthy();
	expect(screen.getByText(/^Interview preparation · .*Platform Engineer$/)).toBeTruthy();
	expect(screen.getByRole("button", { name: "Open review" })).toBeTruthy();
});

const ACME_CLOSED = "Acme · Platform engineer · closed as No response";
const postingsClosed = (title: string, body: string, url: string) => ({
	...notification("closed", null),
	title,
	body,
	url,
	notice: {
		type: "postings-closed",
		applications: [{ id: "acme", company: "Acme", role: "Platform engineer", closed: true }],
	},
});

it("shows the day's closed postings from Posting checks, and Open follows the notice's link", async () => {
	const url = "/dashboard/applications/acme";
	api.notifications = [postingsClosed("Acme's posting closed", ACME_CLOSED, url)];
	show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
	expect(await screen.findByText("Acme's posting closed")).toBeVisible();
	expect(screen.getByText(/^Posting checks · /)).toBeVisible();
	expect(screen.getByText(ACME_CLOSED)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Open" }));
	expect(api.push).toHaveBeenCalledExactlyOnceWith(url);
});

it("gives each of the day's closed postings its own line", async () => {
	const body = `${ACME_CLOSED}\nNorthwind · Site reliability engineer · you applied, so it stays open`;
	api.notifications = [postingsClosed("2 postings closed", body, "/dashboard/applications")];
	show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
	const lines = await screen.findByText(/closed as No response/);
	expect(lines.textContent).toBe(body);
	expect(lines.className).toContain("whitespace-pre-line");
});

describe("Reviewing roles from schedule results", () => {
	const notice = (query: string) => ({
		...notification(query, null),
		notice: { type: "opportunities", count: 3, query },
	});
	const match = (id: string, query: string) => ({
		...role(id, id, "2026-12-10T08:00:00Z", []),
		discoverySource: { query, checkedAt: NOW },
	});
	const review = () => screen.findByRole("button", { name: "See matching roles" });
	const open = () => show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);

	it("keeps tracked roles out, clears selections between searches and keeps watched and older roles available", async () => {
		api.notifications = [
			notice("Design in Lisbon"),
			notice("Design"),
			{ ...notification("boards", null), notice: { type: "opportunities", count: 1, query: "", source: "boards" } },
		];
		api.opportunities = [
			match("Designer", "Design in Lisbon"),
			{ ...match("Saved", "Design"), trackedApplicationId: "saved" },
			match("Developer", "Engineering"),
			{ ...role("board", "Board role", "2026-12-10", []), source: "board" },
			role("older", "Earlier role", "2026-12-09", []),
		];
		open();
		const button = await review();
		fireEvent.click(screen.getByRole("checkbox", { name: "Select Developer" }));
		expect(screen.getByRole("button", { name: "Track 1" })).toBeEnabled();
		fireEvent.click(button);
		expect(section(/Matching roles.*Design in Lisbon/)).toHaveFocus();
		expect(screen.queryByRole("button", { name: "Track 1" })).toBeNull();
		await waitFor(() => expect(screen.queryByText("Developer")).toBeNull());
		expect(screen.queryByText("Saved")).toBeNull();
		expect(screen.queryByText("Board role")).toBeNull();
		expect(screen.queryByText("Earlier role")).toBeNull();
		fireEvent.click(screen.getByRole("checkbox", { name: "Select all roles" }));
		expect(screen.getByRole("button", { name: "Track 1" })).toBeEnabled();
		fireEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(await screen.findByText("Board role")).toBeVisible();
		expect(screen.getByText("Earlier role")).toBeVisible();
		expect(screen.getByRole("checkbox", { name: "Select Designer" })).not.toBeChecked();
	});

	it("keeps a role's mark at full size beside its checkbox", async () => {
		api.notifications = [notice("Design")];
		api.opportunities = [match("Designer", "Design")];
		open();
		const checkbox = await screen.findByRole("checkbox", { name: "Select Designer" });
		const mark = checkbox.parentElement?.querySelector("[class~=bg-sunken]");
		expect(mark).toHaveClass("size-10");
		expect(mark?.className).not.toContain("size-8");
	});

	it("shows an AI search like the watched companies' row, and its Review opens the whole list while a read role waits", async () => {
		api.notifications = [
			{
				...notification("role-search:run", null),
				notice: { type: "opportunities", count: 2, query: "", source: "role-search", leftOut: 5 },
			},
			notice("Lisbon"),
		];
		const read = { ...role("read", "Read role", "2026-12-10", []), assessment: { status: "scored", score: 91 } };
		api.opportunities = [read, match("Designer", "Lisbon")];
		const { client } = open();
		expect(await screen.findByText("2 new roles found")).toBeVisible();
		const row = screen.getByText(/^AI search · /);
		expect(row.textContent).not.toMatch(/“|left out/);
		fireEvent.click(await review());
		await waitFor(() => expect(screen.queryByText("Read role")).toBeNull());
		fireEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(await screen.findByText("Read role")).toBeVisible();
		expect(screen.getByText("Designer")).toBeVisible();
		expect(section(/^New roles/)).toHaveFocus();

		// Tracked since: only roles nobody has read are left.
		api.opportunities = [{ ...read, trackedApplicationId: "saved" }, match("Designer", "Lisbon")];
		await act(async () => client.invalidateQueries());
		await waitFor(() => expect(screen.queryByRole("button", { name: "Review" })).toBeNull());
		expect(screen.getByText(/^AI search · /)).toBeVisible();
	});

	it.each(["Track", "Not for me"])("restores the last match and its notice on Undo after %s", async (action) => {
		const request = { send: vi.fn(), cancel: vi.fn() };
		api.prepare.mockResolvedValue(request);
		api.notifications = [notice("Lisbon")];
		api.opportunities = [match("Designer", "Lisbon"), match("Developer", "Porto")];
		open();
		fireEvent.click(await review());
		fireEvent.click(screen.getByRole("button", { name: "Designer" }));
		fireEvent.click(screen.getByRole("button", { name: action }));
		expect(await screen.findByText("No matching roles left to review.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "See matching roles" })).toBeNull();
		expect(screen.queryByText("Developer")).toBeNull();
		expect(api.prepare).toHaveBeenCalledWith(action === "Track" ? api.track : api.dismiss, { id: "Designer" });
		await act(async () => api.toast.mock.calls[0]?.[0].actionProps.onClick());
		expect(await review()).toBeEnabled();
		expect(request.cancel).toHaveBeenCalledOnce();
		expect(request.send).not.toHaveBeenCalled();
		expect(screen.getByText("Designer")).toBeVisible();
		expect(screen.queryByText("Developer")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "See all" }));
		expect(await screen.findByText("Developer")).toBeVisible();
	});

	const actOnRole = async (name: string, action: string) => {
		const button = await screen.findByRole("button", { name });
		if (button.getAttribute("aria-expanded") === "false") fireEvent.click(button);
		const index = api.toast.mock.calls.length;
		fireEvent.click(screen.getByRole("button", { name: action }));
		await waitFor(() => expect(api.toast.mock.calls[index]?.[0].actionProps.children).toBe("Undo"));
		return api.toast.mock.calls[index]?.[0];
	};

	it.each([
		["Track", "inline"],
		["Not for me", "inline"],
		["Track", "toast"],
		["Not for me", "toast"],
	])("recovers a failed %s Undo read via %s retry without releasing other Undo windows", async (action, retry) => {
		const request = { send: vi.fn(), cancel: vi.fn() };
		api.prepare.mockResolvedValue(request);
		api.notifications = [notice("Lisbon")];
		api.opportunities = [match("Designer", "Lisbon"), match("Writer", "Lisbon")];
		open();
		fireEvent.click(await review());
		const first = await actOnRole("Writer", "Track");
		await waitFor(() => expect(screen.queryByText("Writer")).toBeNull());
		const last = await actOnRole("Designer", action);
		expect(await screen.findByText("No matching roles left to review.")).toBeVisible();
		api.readRoles.mockRejectedValue(new Error("offline"));
		await act(async () => last.actionProps.onClick());
		const inline = await screen.findByRole("button", { name: "Try again" });
		const toast = api.toast.mock.calls.at(-1)?.[0].actionProps;
		expect(toast.children).toBe("Retry");
		await act(async () => fireEvent.click(inline));
		expect(screen.queryByText("Designer")).toBeNull();
		expect(screen.queryByRole("button", { name: "See matching roles" })).toBeNull();

		api.readRoles.mockImplementation(async () => api.opportunities);
		if (retry === "inline") fireEvent.click(inline);
		else await act(async () => toast.onClick());
		expect(await screen.findByText("Designer")).toBeVisible();
		expect(await review()).toBeEnabled();
		expect(screen.queryByText("Writer")).toBeNull();
		expect(request.cancel).toHaveBeenCalledOnce();

		const newer = await actOnRole("Designer", "Not for me");
		expect(await screen.findByText("No matching roles left to review.")).toBeVisible();
		await act(async () => toast.onClick());
		expect(screen.queryByRole("button", { name: "See matching roles" })).toBeNull();
		await act(async () => first.actionProps.onClick());
		expect(await screen.findByText("Writer")).toBeVisible();
		expect(screen.queryByText("Designer")).toBeNull();
		await act(async () => newer.actionProps.onClick());
		expect(await screen.findByText("Designer")).toBeVisible();
		expect(request.send).not.toHaveBeenCalled();
	});

	const failUndoRead = async () => {
		const request = { send: vi.fn(), cancel: vi.fn() };
		api.prepare.mockResolvedValue(request);
		api.notifications = [notice("Lisbon")];
		api.opportunities = [match("Designer", "Lisbon")];
		const { client, unmount } = open();
		fireEvent.click(await review());
		const first = await actOnRole("Designer", "Not for me");
		api.readRoles.mockRejectedValueOnce(new Error("offline"));
		await act(async () => first.actionProps.onClick());
		const retry = api.toast.mock.calls.at(-1)?.[0].actionProps;
		expect(retry.children).toBe("Retry");
		return { client, unmount, request, retry };
	};

	it("ignores an old Retry during a newer Undo read for the same role", async () => {
		const { client, request, retry } = await failUndoRead();
		fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
		expect(await screen.findByText("Designer")).toBeVisible();

		const second = await actOnRole("Designer", "Not for me");
		expect(await screen.findByText("No matching roles left to review.")).toBeVisible();
		let finish!: (rows: unknown[]) => void;
		const read = new Promise<unknown[]>((resolve) => {
			finish = resolve;
		});
		api.readRoles.mockClear().mockReturnValueOnce(read).mockRejectedValue(new Error("replacement failed"));
		await act(async () => second.actionProps.onClick());
		expect(api.readRoles).toHaveBeenCalledOnce();
		const cancel = vi.spyOn(client, "cancelQueries");
		await act(async () => retry.onClick());
		await act(async () => finish(api.opportunities));
		expect(cancel).not.toHaveBeenCalled();
		expect(api.readRoles).toHaveBeenCalledOnce();
		expect(await screen.findByText("Designer")).toBeVisible();
		expect(await review()).toBeEnabled();
		expect(request.cancel).toHaveBeenCalledTimes(2);
		expect(request.send).not.toHaveBeenCalled();
	});

	it.each(["unmount", "account change"])("ignores a failed Undo's Retry after %s", async (exit) => {
		const { client, unmount, request, retry } = await failUndoRead();
		if (exit === "unmount") unmount();
		else invalidateAccountScope();

		const cancel = vi.spyOn(client, "cancelQueries");
		const invalidate = vi.spyOn(client, "invalidateQueries");
		await act(async () => retry.onClick());
		expect(cancel).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
		expect(request.send).not.toHaveBeenCalled();
	});

	it("keeps an in-flight Track hidden during another Undo and respects the server's tracked role after retry", async () => {
		let finish!: () => void;
		const write = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const send = vi.fn(async () => {
			await write;
			return { applicationId: "existing" };
		});
		api.prepare.mockResolvedValue({ send, cancel: vi.fn() });
		api.notifications = [notice("Lisbon")];
		const designer = match("Designer", "Lisbon");
		const writer = match("Writer", "Lisbon");
		api.opportunities = [designer, writer];
		open();
		fireEvent.click(await review());
		const track = await actOnRole("Designer", "Track");
		await waitFor(() => expect(screen.queryByText("Designer")).toBeNull());
		act(() => track.onClose());
		const dismiss = await actOnRole("Writer", "Not for me");
		await act(async () => dismiss.actionProps.onClick());
		expect(await review()).toBeEnabled();
		expect(screen.queryByText("Designer")).toBeNull();

		api.readRoles.mockRejectedValueOnce(new Error("offline"));
		await act(async () => finish());
		const inline = await screen.findByRole("button", { name: "Try again" });
		api.opportunities = [{ ...designer, trackedApplicationId: "existing" }];
		fireEvent.click(inline);
		expect(await screen.findByText("No matching roles left to review.")).toBeVisible();
		expect(screen.queryByRole("button", { name: "See matching roles" })).toBeNull();
		expect(send).toHaveBeenCalledOnce();
	});

	it("saves only the current matches and leaves failed rows selected for retry", async () => {
		api.notifications = [notice("Lisbon")];
		api.opportunities = [match("A", "Lisbon"), match("B", "Lisbon"), match("C", "Porto")];
		api.track.mockResolvedValueOnce({ applicationId: "saved" }).mockRejectedValueOnce(new Error("offline"));
		open();
		fireEvent.click(await review());
		fireEvent.click(screen.getByRole("checkbox", { name: "Select all roles" }));
		fireEvent.click(screen.getByRole("button", { name: "Track 2" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Track 1" })).toBeEnabled());
		expect(api.track.mock.calls).toEqual([[{ id: "A" }], [{ id: "B" }]]);
		expect(screen.getByRole("checkbox", { name: "Select B" })).toBeChecked();
		expect(await review()).toBeEnabled();
		expect(section(/Matching roles.*Lisbon/)).toBeVisible();
	});
});

describe("Roles the AI search has read", () => {
	// An account with a document sees New roles, not the first steps.
	beforeEach(() => {
		api.documents = [resume];
	});
	const READ_AT = "2026-12-11T07:30:00.000Z";
	const pay = (max: number) => ({
		value: [{ min: null, max, currency: "USD", period: "year" }],
		quote: "The posting's words",
	});
	const reading = (extra: Record<string, unknown> = {}) => ({
		status: "scored",
		terms: { pay: pay(210_000) },
		openChecked: true,
		termsModel: "reader-1",
		score: 94,
		note: "A close match for the platform work.",
		strengths: [{ text: "Runs Kubernetes in production", factIds: ["f1", "f2", "f3"] }],
		gaps: ["No Rust shown", "No on-call lead shown"],
		scoreModel: "reader-1",
		scoredAt: READ_AT,
		textHash: "hash",
		tries: 0,
		at: READ_AT,
		...extra,
	});
	const read = (
		id: string,
		extra: Record<string, unknown> = {},
		notStated: string[] = ["onCall", "travelPercent"],
	) => ({
		...role(id, id, "2026-12-10T08:00:00Z", []),
		company: `${id} Co`,
		assessment: reading(extra),
		notStated,
	});
	const fact = (id: string, text: string, status = "active") => ({ id, text, status });
	const open = () => show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
	const rowOf = async (name: string) =>
		found((await screen.findByRole("button", { name })).closest("[data-slot=list-row]"));
	const openRow = async (name: string) => {
		fireEvent.click(await screen.findByRole("button", { name }));
		return found(document.getElementById(`role-detail-${name}`));
	};

	it("shows the score, the pay and the first gap on the closed row, with no words matched", async () => {
		api.opportunities = [read("Platform")];
		open();
		const row = await rowOf("Platform");
		expect(within(row).getByLabelText("Search fit 94%").textContent).toBe("Fit 94%");
		expect(row.textContent).toContain("Gap: No Rust shown");
		expect(row.textContent).toMatch(/\$210K|210,000/);
		expect(row.textContent).not.toContain("No on-call lead shown");
		expect(row.textContent).not.toContain("no preference phrase matches");
	});

	it("shows the gap on a phone's row only when the posting states no pay", async () => {
		api.opportunities = [read("Paid"), read("Unpaid", { terms: { pay: null } })];
		open();
		const phoneLine = (row: HTMLElement) => row.querySelector(".sm\\:hidden")?.textContent;
		expect(phoneLine(await rowOf("Paid"))).not.toContain("Gap");
		expect(phoneLine(await rowOf("Unpaid"))).toBe("Gap: No Rust shown");
	});

	it("opens to the note, the strengths with their facts, the gaps, what isn't stated and who read it", async () => {
		api.opportunities = [read("Platform")];
		api.facts = [fact("f1", "Ran 40 clusters"), fact("f2", "Switched off", "excluded")];
		open();
		const detail = within(await openRow("Platform"));
		expect(detail.getByText("A close match for the platform work.")).toBeVisible();
		expect(detail.getByRole("heading", { name: "Strengths" })).toBeVisible();
		expect(detail.getByText("Runs Kubernetes in production")).toBeVisible();
		const link = await detail.findByRole("link", { name: "Ran 40 clusters" });
		expect(link.getAttribute("href")).toBe("/dashboard/career/knowledge/facts?highlight=f1");
		// f2 is switched off and f3 was deleted: neither shows, not even as an id.
		expect(detail.queryByText("Switched off")).toBeNull();
		expect(detail.queryByText(/f3/)).toBeNull();
		const gaps = found(detail.getByRole("heading", { name: "Gaps" }).closest("section"));
		expect(
			within(gaps)
				.getAllByRole("listitem")
				.map((item) => item.textContent),
		).toEqual(["No Rust shown", "No on-call lead shown"]);
		expect(detail.getByText("Not stated:").closest("p")?.textContent).toBe("Not stated: on-call, travel");
		expect(detail.getByText(/^Read and scored .* by reader-1$/)).toBeVisible();
		expect(detail.queryByRole("button", { name: "Show all" })).toBeNull();
		expect(detail.queryByText(/Matches are words/)).toBeNull();
		for (const name of ["Track", "Not for me"]) expect(detail.getByRole("button", { name })).toBeVisible();
		expect(detail.getByText("Read posting")).toBeVisible();
		// Nothing to warn about: the posting was open, on the employer's own page.
		expect(detail.queryByText(/couldn't be read|wasn't found/)).toBeNull();
	});

	it("names both models when one read the terms and another scored the role", async () => {
		api.opportunities = [read("Platform", { scoreModel: "scorer-2" })];
		open();
		const detail = within(await openRow("Platform"));
		expect(detail.getByText(/^Read .* by reader-1, scored .* by scorer-2$/)).toBeVisible();
	});

	it("says when the posting couldn't be confirmed open or on the employer's own page", async () => {
		api.opportunities = [read("Platform", { openChecked: false }, ["employerPage"])];
		open();
		const detail = within(await openRow("Platform"));
		expect(detail.getByText("The posting's page couldn't be read, so it may have closed.")).toBeVisible();
		expect(detail.getByText("The employer's own page for this role wasn't found.")).toBeVisible();
		// The employer's page isn't a term, so it isn't listed as one.
		expect(detail.queryByText("Not stated:")).toBeNull();
	});

	it("shows three strengths and gaps of six until Show all, and folds them again", async () => {
		const six = (name: string) => Array.from({ length: 6 }, (_, index) => `${name} ${index + 1}`);
		api.opportunities = [
			read("Platform", {
				strengths: six("Strength").map((text) => ({ text, factIds: [] })),
				gaps: six("Gap no."),
			}),
		];
		open();
		const detail = within(await openRow("Platform"));
		expect(detail.getAllByRole("listitem")).toHaveLength(6);
		fireEvent.click(detail.getByRole("button", { name: "Show all" }));
		expect(detail.getAllByRole("listitem")).toHaveLength(12);
		expect(detail.getByText("Gap no. 6")).toBeVisible();
		fireEvent.click(detail.getByRole("button", { name: "Show less" }));
		expect(detail.getAllByRole("listitem")).toHaveLength(6);
	});

	it("shows a role with its terms read and no score like an unread one, with what isn't stated and when it was read", async () => {
		api.opportunities = [read("Terms", { status: "terms", score: undefined, strengths: undefined, gaps: undefined })];
		open();
		const row = await rowOf("Terms");
		expect(within(row).queryByText(/Fit/)).toBeNull();
		expect(row.textContent).toContain("no preference phrase matches");
		const detail = within(await openRow("Terms"));
		expect(detail.getByText(/^Terms read .* by reader-1\. The next AI search scores it\.$/)).toBeVisible();
		expect(detail.getByText("Not stated:").closest("p")?.textContent).toBe("Not stated: on-call, travel");
		expect(detail.queryByRole("heading", { name: "Strengths" })).toBeNull();
	});

	it("says a role couldn't be scored, and that the next search tries again only while one will", async () => {
		api.opportunities = [
			read("Once", { status: "failed", score: undefined, tries: 1 }),
			read("Given up", { status: "failed", score: undefined, tries: 3 }),
		];
		open();
		const again = "The AI search couldn't score this role. The next one tries again.";
		expect(within(await openRow("Once")).getByText(again)).toBeVisible();
		const detail = within(await openRow("Given up"));
		expect(detail.getByText("The AI search couldn't score this role.")).toBeVisible();
		expect(detail.queryByText(/tries again/)).toBeNull();
	});

	it("shows no score when the posting changed since it was read", async () => {
		api.opportunities = [{ ...read("Changed"), notStated: undefined }];
		open();
		expect(within(await rowOf("Changed")).queryByText(/Fit/)).toBeNull();
		expect(within(await openRow("Changed")).queryByText("A close match for the platform work.")).toBeNull();
	});

	it("leaves a role nobody read as it was", async () => {
		api.opportunities = [role("plain", "Plain", "2026-12-10T08:00:00Z", ["Platform"])];
		open();
		const row = await rowOf("Plain");
		expect(row.textContent).toContain("matches Platform");
		expect(within(row).queryByText(/Fit|Gap/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Plain" }));
		const detail = found(document.getElementById("role-detail-plain"));
		expect(detail.textContent).toContain("Matches are words your preferences share with the posting");
		expect(detail.textContent).not.toMatch(/Not stated|Terms read|scored/);
	});

	it("lists scored roles first and keeps select all, tracking and Undo working for them", async () => {
		const request = { send: vi.fn(), cancel: vi.fn() };
		api.prepare.mockResolvedValue(request);
		// A finished search's result opens the list with its checkboxes.
		api.notifications = [
			{
				...notification("role-search:run", null),
				notice: { type: "opportunities", count: 2, query: "", source: "role-search", leftOut: 0 },
			},
		];
		api.opportunities = [role("plain", "Plain", "2026-12-11T08:00:00Z", []), read("Low", { score: 61 }), read("High")];
		api.track.mockResolvedValue({ applicationId: "saved" });
		open();
		await rowOf("High");
		const names = () =>
			[...document.querySelectorAll("[data-slot=list-row] button[aria-expanded]")].map((button) => button.textContent);
		expect(names()).toEqual(["High", "Low", "Plain"]);
		await openRow("High");
		fireEvent.click(within(found(document.getElementById("role-detail-High"))).getByRole("button", { name: "Track" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "High" })).toBeNull());
		expect(api.prepare).toHaveBeenCalledWith(api.track, { id: "High" });
		await act(async () => api.toast.mock.calls[0]?.[0].actionProps.onClick());
		await waitFor(() => expect(names()).toEqual(["High", "Low", "Plain"]));
		expect(request.cancel).toHaveBeenCalledOnce();

		fireEvent.click(screen.getByRole("checkbox", { name: "Select High" }));
		fireEvent.click(screen.getByRole("checkbox", { name: "Select all roles" }));
		fireEvent.click(screen.getByRole("button", { name: "Track 3" }));
		await waitFor(() => expect(api.track.mock.calls).toEqual([[{ id: "High" }], [{ id: "Low" }], [{ id: "plain" }]]));
	});

	it("keeps the left-out list open, without the role just tracked, when a finished search changes the page", async () => {
		api.prepare.mockResolvedValue({ send: vi.fn(), cancel: vi.fn() });
		api.opportunities = [read("High")];
		const leftRole = (id: string) => ({ id, role: id, url: `https://example.com/${id}`, reasons: [] });
		api.leftOut = [{ company: "Vale", roles: [leftRole("Lead"), leftRole("Manager")] }];
		api.search = { id: "run", status: "running", display: { pause: null } };
		const { client } = open();
		fireEvent.click(await screen.findByRole("button", { name: "See why" }));
		const list = within(await screen.findByRole("dialog", { name: "Left out" }));
		fireEvent.click(list.getByRole("button", { name: "Lead" }));
		fireEvent.click(list.getByRole("button", { name: "Track" }));
		await waitFor(() => expect(list.queryByRole("button", { name: "Lead" })).toBeNull());

		api.notifications = [
			{
				...notification("role-search:run", null),
				notice: { type: "opportunities", count: 1, query: "", source: "role-search", leftOut: 2 },
			},
		];
		await act(
			async () => void client.setQueryData(["roleSearch", {}], { ...(api.search as object), status: "completed" }),
		);
		expect(await screen.findByText("1 new role found")).toBeInTheDocument();
		expect(list.getByRole("button", { name: "Manager" })).toBeVisible();
		expect(list.queryByRole("button", { name: "Lead" })).toBeNull();
		expect(screen.getByText("1 role left out")).toBeInTheDocument();
	});

	it("shows the left-out line and the running search under New roles, and neither in Matching roles", async () => {
		api.notifications = [
			{ ...notification("lisbon", null), notice: { type: "opportunities", count: 1, query: "Lisbon" } },
		];
		api.opportunities = [{ ...read("High"), discoverySource: { query: "Lisbon", checkedAt: NOW } }];
		api.leftOut = [{ company: "Vale", roles: [{ id: "v", role: "Lead", url: "https://example.com/v", reasons: [] }] }];
		api.search = { id: "run", status: "running", display: { pause: null } };
		open();
		expect(await within(await screen.findByRole("status")).findByText(/The AI search is running/)).toBeVisible();
		expect(await screen.findByText("1 role left out")).toBeVisible();
		fireEvent.click(await screen.findByRole("button", { name: "See matching roles" }));
		expect(await screen.findByRole("heading", { name: /Matching roles/ })).toBeVisible();
		expect(screen.queryByText(/role left out/)).toBeNull();
		expect(screen.queryByText(/The AI search is running/)).toBeNull();
	});
});

describe("Today on a quiet day", () => {
	/** A Saved application; built resume package unless said otherwise. */
	const savedJob = (id: string, company: string, extra: Record<string, unknown> = {}) => ({
		...application(id, company, []),
		role: `${company} role`,
		status: "saved",
		closesAt: null,
		updatedAt: new Date("2026-12-10T12:00:00Z"),
		targetingBuildStatus: "built",
		...extra,
	});
	const hrefs = (container: HTMLElement) =>
		within(container)
			.getAllByRole("link")
			.map((link) => link.getAttribute("href"));
	const open = () => show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);

	it("shows a built role closing tomorrow once, under Closing soon, and another built role under Ready to apply", async () => {
		api.applications = [
			savedJob("willow", "Willow", { closesAt: new Date("2026-12-12T17:00:00Z") }),
			savedJob("vale", "Vale", { targetingPrimaryLane: "AI agents" }),
		];
		api.documents = [resume];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Closing soon" })).toBeTruthy());

		const closing = section("Closing soon");
		expect(within(closing).getByText(/Willow.* · .*Willow role/)).toBeTruthy();
		expect(within(closing).getByText("Posting closes tomorrow")).toBeTruthy();
		expect(hrefs(closing)).toEqual(["/dashboard/applications/willow/{-$tab}"]);
		const ready = section("Ready to apply");
		expect(within(ready).getByText(/Vale.* · .*Vale role/)).toBeTruthy();
		expect(within(ready).getByText("Resume package built")).toBeTruthy();
		expect(within(ready).getByRole("img", { name: "AI agents" }).getAttribute("data-lane-mark")).toBe("nodes purple");
		expect(within(closing).getByRole("img", { name: "No lane" })).toBeTruthy();
		expect(hrefs(ready)).toEqual(["/dashboard/applications/vale/{-$tab}"]);
		// Long company names, roles and translated lines wrap instead of being cut.
		for (const text of ["Posting closes tomorrow", "Resume package built"])
			expect(screen.getByText(text).className).not.toContain("truncate");
		expect(within(ready).getByText(/Vale.* · .*Vale role/).className).toContain("[overflow-wrap:anywhere]");
		// Once on the page: Needs you, which counts it, isn't shown on a quiet day.
		expect(screen.getAllByText(/Willow/)).toHaveLength(1);
		expect(screen.queryByRole("heading", { name: /Needs you/ })).toBeNull();
		await waitFor(() => expect(screen.getByRole("heading", { name: "New roles" })).toBeTruthy());
		expect(headings()).toEqual(["Closing soon", "Ready to apply", "New roles", "Recent documents"]);
	});

	it("names a stalled application, counts it and opens its details instead of asking for a follow-up", async () => {
		const appliedOn = (id: string, company: string, day: string) => ({
			...application(id, company, []),
			status: "applied",
			appliedAt: new Date(`${day}T12:00:00Z`),
		});
		api.applications = [
			appliedOn("harbor", "Harbor Labs", "2026-11-11"),
			appliedOn("kiln", "Kiln Studio", "2026-11-26"),
			appliedOn("tide", "Tide Press", "2026-12-08"),
		];
		// With follow-up nudges on, then off: the stalled mark has its own days.
		for (const [noReplyDays, count] of [
			[7, "2 need attention"],
			[0, "1 needs attention"],
		] as const) {
			api.user = { ...api.user, noReplyDays, stalledDays: 21 };
			const { unmount } = show(
				<>
					<TodayHero now={NOW} />
					<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />
				</>,
			);
			await waitFor(() => expect(screen.getByText(count)).toBeTruthy());
			const row = found(document.querySelector('a[href="/dashboard/applications?applicationId=harbor"]'));
			expect(row.textContent).toContain("Harbor Labs");
			expect(row.textContent).toContain("Stalled · No reply in 30 days");
			expect(screen.queryAllByRole("button", { name: "Done" })).toHaveLength(noReplyDays ? 1 : 0);
			unmount();
		}
	});

	it("finishes one follow-up for a double click on Done, never the one that takes its place", async () => {
		const due = (id: string, company: string) => ({
			...application(id, company, []),
			status: "applied",
			followUpAt: new Date("2026-12-10T12:00:00Z"),
		});
		const waiting = [due("harbor", "Harbor Labs"), due("kiln", "Kiln Studio"), due("tide", "Tide Press")];
		api.applications = waiting;
		const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
		try {
			const { client } = show(<TodayPage schedule={undefined} onScheduleChange={vi.fn()} />);
			const done = () => screen.findAllByRole("button", { name: "Done" });
			const drop = async (left: number) => {
				api.applications = waiting.slice(-left);
				await act(() => client.invalidateQueries({ queryKey: ["applications"] }));
				await waitFor(async () => expect(await done()).toHaveLength(left));
			};
			// The second press lands before the list has refreshed: the same follow-up, logged once.
			fireEvent.click(found((await done())[0]));
			fireEvent.click(found((await done())[0]));
			expect(api.logFollowUp.mock.calls.map(([input]) => input)).toEqual([{ id: "harbor" }]);
			// Or right after, on the row that moved up under the pointer.
			await drop(2);
			clock.mockReturnValue(10_350);
			fireEvent.click(found((await done())[0]));
			expect(api.logFollowUp).toHaveBeenCalledTimes(1);
			// A new press is for the row it's on; one that failed can be pressed again.
			clock.mockReturnValue(10_600);
			fireEvent.click(found((await done())[0]));
			expect(api.logFollowUp.mock.calls.map(([input]) => input)).toEqual([{ id: "harbor" }, { id: "kiln" }]);
			act(() => api.logFollowUp.mock.calls[1]?.[1].onError());
			fireEvent.click(found((await done())[0]));
			expect(api.logFollowUp).toHaveBeenCalledTimes(3);
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps the brief's count: a posting closing soon still needs attention", async () => {
		api.applications = [savedJob("willow", "Willow", { closesAt: new Date("2026-12-12T17:00:00Z") })];
		show(<TodayHero now={NOW} />);
		await waitFor(() => expect(screen.getByText("1 needs attention")).toBeTruthy());
	});

	it("never shows expired, submitted, failed or later-stage roles as ready, and opens a ready row's application", async () => {
		api.applications = [
			savedJob("expired", "Expired", { closesAt: new Date("2026-12-10T23:59:00Z") }),
			savedJob("sent", "Sent", { sentResumeVersionId: "version-1" }),
			savedJob("failed", "Failed", { targetingBuildStatus: "failed" }),
			// Applied yesterday: no reply is owed yet, so the day stays quiet.
			savedJob("applied", "Applied", { status: "applied", appliedAt: new Date("2026-12-10T12:00:00Z") }),
			savedJob("vale", "Vale"),
		];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy());
		const ready = section("Ready to apply");
		expect(within(ready).getAllByRole("link")).toHaveLength(1);
		const row = within(ready).getByRole("link", { name: /Vale/ });
		expect(row.getAttribute("href")).toBe("/dashboard/applications/vale/{-$tab}");
		for (const name of ["Expired", "Sent", "Failed", "Applied"])
			expect(screen.queryByText(new RegExp(name))).toBeNull();
	});

	it("shows three rows, opens the rest with See all and folds them with Show less", async () => {
		api.applications = ["a", "b", "c", "d", "e"].map((id, index) =>
			savedJob(id, `Company ${id}`, { updatedAt: new Date(Date.UTC(2026, 11, 10 - index)) }),
		);
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: /Ready to apply/ })).toBeTruthy());
		const ready = section(/Ready to apply/);
		expect(hrefs(ready).map((href) => href?.split("/")[3])).toEqual(["a", "b", "c"]);
		within(ready).getByRole("button", { name: "See all" }).click();
		await waitFor(() => expect(hrefs(ready)).toHaveLength(5));
		expect(within(ready).getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
		within(ready).getByRole("button", { name: "Show less" }).click();
		await waitFor(() => expect(hrefs(ready)).toHaveLength(3));
	});

	it("keeps the regular flow for a due follow-up, an interview this week or unread schedule results", async () => {
		const quietRows = [
			savedJob("willow", "Willow", { closesAt: new Date("2026-12-12T17:00:00Z") }),
			savedJob("vale", "Vale"),
		];
		const cases: [string, () => void, string][] = [
			[
				"follow-up",
				() => {
					api.applications = [
						...quietRows,
						{ ...application("parcel", "Parcel", []), status: "applied", followUpAt: new Date("2026-12-10T09:00:00Z") },
					];
				},
				"Needs you",
			],
			[
				"interview",
				() => {
					api.applications = [
						...quietRows,
						application("northstar", "Northstar", [{ id: "i1", at: "2026-12-15T10:00:00Z" }]),
					];
				},
				"Next up",
			],
			[
				"unread",
				() => {
					api.applications = quietRows;
					api.notifications = [notification("n1", null)];
				},
				"From your schedules",
			],
		];
		for (const [, arrange, lead] of cases) {
			api.notifications = [];
			arrange();
			const { unmount } = open();
			await waitFor(() => expect(screen.getByRole("heading", { name: new RegExp(lead) })).toBeTruthy());
			expect(headings()[0]).toBe(lead);
			expect(screen.queryByRole("heading", { name: "Closing soon" })).toBeNull();
			expect(screen.queryByRole("heading", { name: "Ready to apply" })).toBeNull();
			unmount();
		}
	});

	it("says you're up to date with nothing to apply for, and still offers discovery and recent documents", async () => {
		api.applications = [savedJob("draft", "Draft", { targetingBuildStatus: null })];
		api.documents = [resume];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "You're up to date" })).toBeTruthy());
		expect(screen.getByText("No applications need your attention.")).toBeTruthy();
		await waitFor(() => expect(screen.getByText("Get new roles here every morning")).toBeTruthy());
		expect(screen.getByRole("button", { name: /Set up discovery/ })).toBeTruthy();
		expect(screen.getByRole("link", { name: /Platform resume/ })).toBeTruthy();
		// Coming up is left out while nothing is coming.
		expect(headings()).toEqual(["You're up to date", "New roles", "Recent documents"]);
	});

	it("keeps Show read on a quiet day with task groups, and it brings the read results back", async () => {
		api.applications = [savedJob("vale", "Vale")];
		api.notifications = [notification("n1", new Date())];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy());
		screen.getByRole("button", { name: "Show 1 read" }).click();
		await waitFor(() => expect(screen.getByRole("heading", { name: /From your schedules/ })).toBeTruthy());
		expect(screen.queryByRole("heading", { name: "Ready to apply" })).toBeNull();
	});

	it("keeps Show read with nothing to apply for too", async () => {
		api.applications = [savedJob("draft", "Draft", { targetingBuildStatus: null })];
		api.notifications = [notification("n1", new Date())];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "You're up to date" })).toBeTruthy());
		expect(screen.getByRole("button", { name: "Show 1 read" })).toBeTruthy();
	});

	it("hides the empty side column when there are no documents and nothing is coming", async () => {
		api.applications = [savedJob("vale", "Vale")];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy());
		const aside = found(document.querySelector("[data-brief=aside]"));
		expect(aside.childElementCount).toBe(0);
		expect(aside.className.split(" ")).toContain("empty:hidden");
	});

	it("follows Recent documents with Coming up when something is coming", async () => {
		// An interview ten days out: past Next up's week, so the day stays quiet.
		api.applications = [
			savedJob("vale", "Vale"),
			application("parcel", "Parcel", [{ id: "i1", at: "2026-12-21T10:00:00Z" }]),
		];
		api.documents = [resume];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: /Coming up/ })).toBeTruthy());
		const aside = found(document.querySelector("[data-brief=aside]"));
		expect([...aside.querySelectorAll("section > h2[id]")].map((heading) => heading.id)).toEqual([
			"pick-up",
			"coming-up",
		]);
		expect(within(section(/Coming up/)).getByText(/Parcel/)).toBeTruthy();
	});

	it("lists a follow-up set for later in Coming up, opening its application", async () => {
		api.applications = [
			savedJob("vale", "Vale"),
			{
				...application("parcel", "Parcel", []),
				status: "applied",
				appliedAt: new Date("2026-12-09T12:00:00Z"),
				followUpAt: new Date("2026-12-18T00:00:00Z"),
				followUpDateOnly: true,
				followUpNote: "Ask about the next round",
			},
		];
		api.documents = [resume];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: /Coming up/ })).toBeTruthy());
		expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy();
		const comingUp = section(/Coming up/);
		expect(within(comingUp).getByText(/Parcel/)).toBeTruthy();
		expect(within(comingUp).getByText("Follow up · Dec 18")).toBeTruthy();
		expect(hrefs(comingUp)).toContain("/dashboard/applications/parcel/{-$tab}");
	});

	it("keeps follow-ups set for later out of Coming up on a regular day", async () => {
		api.applications = [
			application("northstar", "Northstar", [{ id: "i1", at: "2026-12-15T10:00:00Z" }]),
			{
				...application("parcel", "Parcel", []),
				status: "applied",
				appliedAt: new Date("2026-12-09T12:00:00Z"),
				followUpAt: new Date("2026-12-18T00:00:00Z"),
				followUpDateOnly: true,
			},
		];
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: /Next up/ })).toBeTruthy());
		expect(within(section(/Coming up/)).queryByText(/Parcel/)).toBeNull();
	});

	it("keeps the regular flow when the saved offers fail to load", async () => {
		api.applications = [savedJob("willow", "Willow", { closesAt: new Date("2026-12-12T17:00:00Z") })];
		api.offersFail = true;
		open();
		await waitFor(() => expect(api.offersCalls).toBeGreaterThan(0));
		// A quiet day on a failed load mounted new readers, which fetched the offers again, back and forth for good.
		const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
		await settle();
		const calls = api.offersCalls;
		await settle();
		expect(api.offersCalls).toBe(calls);
		expect(screen.getByRole("heading", { name: /Needs you/ })).toBeTruthy();
		expect(screen.queryByRole("heading", { name: "Closing soon" })).toBeNull();
		expect(screen.queryByRole("heading", { name: "You're up to date" })).toBeNull();
	});

	it("waits for the saved offers before showing a quiet day", async () => {
		api.applications = [savedJob("vale", "Vale")];
		let release = () => {};
		api.offersGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: /Needs you/ })).toBeTruthy());
		expect(screen.queryByRole("heading", { name: "Ready to apply" })).toBeNull();
		release();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy());
	});

	it("lists roles matching more saved lanes first on a quiet day, and keeps the newest first otherwise", async () => {
		api.profile = { lanes: [" Platform engineering ", "AI agents"] };
		api.opportunities = [
			role("newest", "Newest role", "2026-12-11T08:00:00Z", ["remote"]),
			role("one", "One lane role", "2026-12-09T08:00:00Z", ["platform ENGINEERING"]),
			role("two", "Two lane role", "2026-12-01T08:00:00Z", ["Platform engineering", "ai agents"]),
		];
		api.applications = [savedJob("vale", "Vale")];
		const roleNames = () =>
			within(section(/New roles/))
				.getAllByRole("button", { expanded: false })
				.map((button) => button.textContent);
		const quiet = open();
		await waitFor(() => expect(roleNames()).toEqual(["Two lane role", "One lane role"]));
		quiet.unmount();

		// A due follow-up keeps the regular flow, and its usual order.
		api.applications = [
			savedJob("vale", "Vale"),
			{ ...application("parcel", "Parcel", []), status: "applied", followUpAt: new Date("2026-12-10T09:00:00Z") },
		];
		const busy = open();
		await waitFor(() => expect(screen.getByRole("heading", { name: /Needs you/ })).toBeTruthy());
		await waitFor(() => expect(roleNames()).toEqual(["Newest role", "One lane role"]));
		busy.unmount();

		// A quiet account without lanes keeps the usual order too.
		api.applications = [savedJob("vale", "Vale")];
		api.profile = { lanes: [] };
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy());
		await waitFor(() => expect(roleNames()).toEqual(["Newest role", "One lane role"]));
	});

	it("shows the same roles on a phone as on a desktop, in the same section order", async () => {
		api.applications = [
			savedJob("willow", "Willow", { closesAt: new Date("2026-12-12T17:00:00Z") }),
			savedJob("vale", "Vale"),
			savedJob("cairn", "Cairn", { updatedAt: new Date("2026-12-09T12:00:00Z") }),
		];
		api.documents = [resume];
		const seen: Record<string, unknown> = {};
		for (const breakpoint of ["desktop", "mobile"] as const) {
			api.breakpoint = breakpoint;
			const { unmount } = open();
			await waitFor(() => expect(screen.getByRole("heading", { name: "New roles" })).toBeTruthy());
			seen[breakpoint] = {
				headings: headings(),
				closing: hrefs(section("Closing soon")),
				ready: hrefs(section("Ready to apply")),
			};
			unmount();
		}
		expect(seen.mobile).toEqual(seen.desktop);
		expect(seen.desktop).toMatchObject({
			ready: ["/dashboard/applications/vale/{-$tab}", "/dashboard/applications/cairn/{-$tab}"],
		});
	});

	it("draws the closing day on the account's calendar", async () => {
		// 06:00 UTC on the 12th: tomorrow in UTC, but 22:00 on the 11th, today, in Los Angeles (where it's 01:00).
		api.applications = [savedJob("willow", "Willow", { closesAt: new Date("2026-12-12T06:00:00Z") })];
		const utc = open();
		await waitFor(() => expect(screen.getByText("Posting closes tomorrow")).toBeTruthy());
		utc.unmount();
		api.user = { ...api.user, timezone: "America/Los_Angeles" };
		const la = open();
		await waitFor(() => expect(screen.getByText("Posting closes today")).toBeTruthy());
		la.unmount();
		// Four days ahead in Tokyo (01:00 on the 15th) is past closing soon: the same role is ready to apply.
		api.applications = [savedJob("harbor", "Harbor", { closesAt: new Date("2026-12-14T16:00:00Z") })];
		api.user = { ...api.user, timezone: "Asia/Tokyo" };
		open();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Ready to apply" })).toBeTruthy());
		expect(screen.queryByRole("heading", { name: "Closing soon" })).toBeNull();
	});
});
