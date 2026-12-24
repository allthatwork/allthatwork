import type { ReactNode } from "react";
// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { dealbreakersSchema } from "@reactive-resume/schema/role-search";

const api = vi.hoisted(() => ({ profile: {} as unknown, save: vi.fn(), toastError: vi.fn() }));

vi.mock("@/libs/orpc/client", async () => {
	const { resumeRulesSchema } = await import("@reactive-resume/schema/resume-rules");
	const endpoint = (name: string, data: () => unknown) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({ queryKey: [name], queryFn: async () => data(), retry: false }),
	});
	return {
		orpc: {
			career: {
				profile: endpoint("profile", () => api.profile),
				opportunities: endpoint("opportunities", () => []),
				leftOutRoles: endpoint("leftOutRoles", () => []),
				resumeRules: endpoint("resumeRules", () => resumeRulesSchema.parse({})),
			},
			documents: { list: endpoint("documents", () => []) },
		},
		client: { career: { updateProfile: api.save } },
	};
});
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useRouteContext: () => ({ session: { user: { id: "preferences-test-user" } } }),
	Link: ({ children }: { children: ReactNode }) => <a href="#test-link">{children}</a>,
}));
vi.mock("@/libs/error-message", () => ({ toastError: api.toastError }));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [], retry: false }),
}));
vi.mock("./frame", () => ({
	KnowledgeFrame: ({ actions, children }: { actions?: ReactNode; children: ReactNode }) => (
		<>
			{actions}
			{children}
		</>
	),
}));
vi.mock("./lane-marks-editor", () => ({ LaneMarksEditor: () => null }));
vi.mock("../role-suggestions", () => ({ RoleSuggestions: () => null }));

import { PreferencesPage } from "./preferences";

const everything = dealbreakersSchema.parse({
	employment: ["full-time", "contract"],
	seniority: ["senior", "staff"],
	noRoundTheClockOnCall: true,
	maxTravelPercent: 10,
	skipHiringSystems: ["iCIMS", "Taleo"],
	skipClearanceRequired: true,
});

let queryClient: QueryClient;

/** Opens Preferences for an account with these settings. */
async function open(profile: Record<string, unknown> = {}) {
	api.profile = careerProfileDataSchema.parse(profile);
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<I18nProvider i18n={i18n}>
				<PreferencesPage />
			</I18nProvider>
		</QueryClientProvider>,
	);
	await screen.findByText("Dealbreakers for the AI search");
}

const chip = (group: string, name: string) =>
	within(screen.getByRole("group", { name: group })).getByRole("button", { name });
const pressed = (group: string) =>
	within(screen.getByRole("group", { name: group }))
		.getAllByRole("button", { pressed: true })
		.map((button) => button.textContent);
const travel = () => screen.getByRole("spinbutton", { name: "Travel, at most" });
const score = () => screen.getByRole("spinbutton", { name: "Show roles scoring at least" });
const type = (field: HTMLElement, ...values: string[]) => {
	fireEvent.focus(field);
	for (const value of values) fireEvent.change(field, { target: { value } });
	fireEvent.blur(field);
};
/** Leaving a field saves at once, as when the page's own delay runs out. */
const leave = () => fireEvent.blur(screen.getByRole("textbox", { name: "What matters to you" }));
const lastSave = () => api.save.mock.calls.at(-1)?.[0];

beforeEach(() => {
	vi.clearAllMocks();
	api.save.mockResolvedValue(undefined);
	localStorage.clear();
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
afterEach(() => {
	cleanup();
	queryClient.clear();
});

describe("dealbreakers for the AI search", () => {
	it("starts with nothing set", async () => {
		await open();
		expect(pressed("Kind of employment")).toEqual(["Any"]);
		expect(pressed("Level")).toEqual(["Any"]);
		expect(travel()).toHaveDisplayValue("");
		expect(travel()).toHaveAttribute("placeholder", "Any");
		expect(score()).toHaveDisplayValue("80");
		expect(screen.getByRole("textbox", { name: "Hiring systems to skip" })).toHaveAttribute(
			"placeholder",
			"Add one, such as iCIMS",
		);
		for (const name of ["No round-the-clock on-call", "Skip roles that require a clearance"])
			expect(screen.getByRole("switch", { name })).not.toBeChecked();
	});

	const set: [string, () => void, Record<string, unknown>][] = [
		["employment", () => fireEvent.click(chip("Kind of employment", "Full-time")), { employment: ["full-time"] }],
		["level", () => fireEvent.click(chip("Level", "Executive")), { seniority: ["executive"] }],
		["travel", () => type(travel(), "2", "25"), { maxTravelPercent: 25 }],
		["no travel", () => type(travel(), "0"), { maxTravelPercent: 0 }],
		[
			"hiring systems",
			() => {
				const field = screen.getByRole("textbox", { name: "Hiring systems to skip" });
				fireEvent.change(field, { target: { value: "An unlisted system" } });
				fireEvent.keyDown(field, { key: "Enter" });
			},
			{ skipHiringSystems: ["An unlisted system"] },
		],
		[
			"on-call",
			() => fireEvent.click(screen.getByRole("switch", { name: "No round-the-clock on-call" })),
			{ noRoundTheClockOnCall: true },
		],
		[
			"clearance",
			() => fireEvent.click(screen.getByRole("switch", { name: "Skip roles that require a clearance" })),
			{ skipClearanceRequired: true },
		],
	];
	it.each(set)("sets %s and saves every dealbreaker with it", async (_name, act, patch) => {
		await open();
		act();
		leave();
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		expect(lastSave()).toMatchObject({ dealbreakers: dealbreakersSchema.parse(patch), minRoleScore: 80 });
	});

	const clear: [string, () => void, Record<string, unknown>][] = [
		["employment", () => fireEvent.click(chip("Kind of employment", "Any")), { employment: [] }],
		["one kind", () => fireEvent.click(chip("Kind of employment", "Contract")), { employment: ["full-time"] }],
		["level", () => fireEvent.click(chip("Level", "Any")), { seniority: [] }],
		["travel", () => type(travel(), ""), { maxTravelPercent: null }],
		[
			"one hiring system",
			() => fireEvent.click(screen.getByRole("button", { name: "Remove iCIMS" })),
			{ skipHiringSystems: ["Taleo"] },
		],
		[
			"on-call",
			() => fireEvent.click(screen.getByRole("switch", { name: "No round-the-clock on-call" })),
			{ noRoundTheClockOnCall: false },
		],
		[
			"clearance",
			() => fireEvent.click(screen.getByRole("switch", { name: "Skip roles that require a clearance" })),
			{ skipClearanceRequired: false },
		],
	];
	it.each(clear)("clears %s and keeps the other dealbreakers", async (_name, act, patch) => {
		await open({ dealbreakers: everything });
		act();
		leave();
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		expect(lastSave().dealbreakers).toEqual({ ...everything, ...patch });
	});

	it("keeps the chosen kinds in the order shown, whatever order they're chosen in", async () => {
		await open();
		fireEvent.click(chip("Kind of employment", "Contract"));
		fireEvent.click(chip("Kind of employment", "Full-time"));
		expect(pressed("Kind of employment")).toEqual(["Full-time", "Contract"]);
		leave();
		await waitFor(() => expect(lastSave()?.dealbreakers.employment).toEqual(["full-time", "contract"]));
	});

	it("saves the lowest score, and an emptied field goes back to 80", async () => {
		await open({ minRoleScore: 70 });
		type(score(), "6", "65");
		leave();
		await waitFor(() => expect(lastSave()?.minRoleScore).toBe(65));
		type(score(), "");
		leave();
		await waitFor(() => expect(lastSave()?.minRoleScore).toBe(80));
		expect(score()).toHaveDisplayValue("80");
	});

	it("cuts a hiring system's name to what can be saved", async () => {
		await open();
		const field = screen.getByRole("textbox", { name: "Hiring systems to skip" });
		fireEvent.change(field, { target: { value: "x".repeat(150) } });
		fireEvent.blur(field);
		leave();
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		expect(dealbreakersSchema.safeParse(lastSave().dealbreakers).success).toBe(true);
	});

	it.each([
		["travel", travel, ["1", "14", "140"]],
		["travel", travel, ["-5"]],
		["travel", travel, ["2.5"]],
		["score", score, ["8", "80", "800"]],
	] as const)("refuses %s out of range in the field and leaves the saved value alone", async (_name, field, values) => {
		await open({ dealbreakers: everything, minRoleScore: 70 });
		type(field(), ...values);
		expect(field()).toHaveAttribute("aria-invalid", "true");
		expect(field()).toHaveAccessibleDescription("Enter a whole number from 0 to 100.");
		expect(field()).toHaveDisplayValue(values.at(-1) ?? "");
		// The rest of the page keeps saving, with the last good values.
		fireEvent.click(chip("Level", "Any"));
		leave();
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		for (const [sent] of api.save.mock.calls)
			expect(sent).toMatchObject({ dealbreakers: { maxTravelPercent: 10 }, minRoleScore: 70 });
		type(field(), "30");
		expect(field()).not.toHaveAttribute("aria-invalid");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("goes back to the last saved number, not the one before it, when a later one is refused", async () => {
		await open({ dealbreakers: everything });
		type(travel(), "30");
		leave();
		await waitFor(() => expect(lastSave()?.dealbreakers.maxTravelPercent).toBe(30));
		type(travel(), "300");
		fireEvent.click(chip("Level", "Any"));
		leave();
		await waitFor(() => expect(lastSave()?.dealbreakers.seniority).toEqual([]));
		expect(lastSave().dealbreakers.maxTravelPercent).toBe(30);
	});

	it("saves nothing while a number is still being typed", async () => {
		await open();
		fireEvent.change(score(), { target: { value: "8" } });
		leave();
		expect(api.save).not.toHaveBeenCalled();
		type(score(), "85");
		leave();
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		expect(api.save.mock.calls.map(([sent]) => sent.minRoleScore)).toEqual([85]);
	});

	it("refuses stray characters, which the browser gives as an empty value", async () => {
		await open({ dealbreakers: everything });
		Object.defineProperty(travel(), "validity", { configurable: true, value: { badInput: true } });
		type(travel(), "");
		expect(travel()).toHaveAttribute("aria-invalid", "true");
		leave();
		expect(api.save).not.toHaveBeenCalled();
		// Deleting them leaves the field empty, which is any amount.
		Object.defineProperty(travel(), "validity", { configurable: true, value: { badInput: false } });
		fireEvent.blur(travel());
		expect(travel()).not.toHaveAttribute("aria-invalid");
		leave();
		await waitFor(() => expect(lastSave()?.dealbreakers.maxTravelPercent).toBeNull());
	});

	it("drops a refused number when the saved version is chosen over a recovered draft", async () => {
		localStorage.setItem(
			"career-draft:preferences-test-user:preferences",
			JSON.stringify(careerProfileDataSchema.parse({ minRoleScore: 60 })),
		);
		await open({ dealbreakers: everything });
		type(travel(), "140");
		expect(travel()).toHaveAttribute("aria-invalid", "true");
		fireEvent.click(screen.getByRole("button", { name: "Use saved version" }));
		expect(travel()).toHaveDisplayValue("10");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("refreshes the found roles once the change is saved, not before", async () => {
		let finish = () => {};
		api.save.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
		await open();
		queryClient.setQueryData(["opportunities"], []);
		queryClient.setQueryData(["leftOutRoles"], []);
		fireEvent.click(chip("Kind of employment", "Full-time"));
		leave();
		await waitFor(() => expect(api.save).toHaveBeenCalled());
		expect(queryClient.getQueryState(["opportunities"])?.isInvalidated).toBe(false);
		finish();
		await waitFor(() => expect(queryClient.getQueryState(["opportunities"])?.isInvalidated).toBe(true));
		expect(queryClient.getQueryState(["leftOutRoles"])?.isInvalidated).toBe(true);
	});

	it("shows the page's error after a failed save, keeps what was entered and sends it on Retry", async () => {
		api.save.mockRejectedValueOnce(new Error("Offline"));
		await open();
		fireEvent.click(chip("Kind of employment", "Full-time"));
		type(travel(), "20");
		await screen.findByText("Not saved");
		expect(api.toastError).toHaveBeenCalledWith(expect.any(Error), "Couldn't save your preferences. Try again.");
		expect(pressed("Kind of employment")).toEqual(["Full-time"]);
		expect(travel()).toHaveDisplayValue("20");
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(api.save).toHaveBeenCalledTimes(2));
		expect(lastSave().dealbreakers).toMatchObject({ employment: ["full-time"], maxTravelPercent: 20 });
	});
});
