// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
	applications: [] as unknown[],
	notifications: [] as unknown[],
	documents: [] as unknown[],
	briefings: [] as unknown[],
	offers: [] as unknown[],
	opportunities: [] as unknown[],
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
				delete: endpoint("deleteApplication"),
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
				opportunities: endpoint("opportunities", async () => api.opportunities),
				profile: endpoint("profile", async () => api.profile),
				schedules: endpoint("schedules"),
				trackOpportunity: endpoint("track"),
				saveSchedule: endpoint("saveSchedule"),
				runSchedule: endpoint("runSchedule"),
			},
		},
		client: { career: {} },
		prepareRpc: vi.fn(),
	};
});
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to, params }: { children?: ReactNode; to: string; params?: Record<string, string> }) => (
		<a
			href={Object.entries(params ?? {}).reduce(
				(href, [key, value]) => href.replace(`{-$${key}}`, value).replace(`$${key}`, value),
				to,
			)}
		>
			{children}
		</a>
	),
	useRouteContext: () => ({ session: { user: api.user } }),
	useRouter: () => ({ history: { push: vi.fn() } }),
}));
vi.mock("@reactive-resume/ui/hooks/use-breakpoint", () => ({ useBreakpoint: () => api.breakpoint }));
vi.mock("@/features/applications/use-application-actions", () => ({
	useApplicationActions: () => ({ logFollowUp: { isPending: false, mutate: vi.fn() } }),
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
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		</I18nProvider>,
	);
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
		).toBe("/dashboard/applications/northstar/prepare");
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
		expect(within(aside).getByRole("heading", { name: /Schedules/ })).toBeTruthy();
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
		["en-US", "05:30 PM"],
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
		expect(within(section(/Coming up/)).getByText("Offer deadline · 05:00 PM")).toBeTruthy();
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
	const role = (id: string, title: string, firstSeenAt: string, matches: string[]) => ({
		id,
		company: `${title} Co`,
		role: title,
		url: `https://example.com/jobs/${id}`,
		location: "",
		pay: [],
		matches,
		unknowns: [],
		source: "discovery",
		discoverySource: null,
		firstSeenAt: new Date(firstSeenAt),
		lastSeenAt: new Date(firstSeenAt),
		trackedApplicationId: null,
		contacts: [],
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
