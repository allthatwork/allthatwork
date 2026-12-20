// @vitest-environment happy-dom
import type { Application } from "../../types";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Activity } from "./activity";

const { addNote, account } = vi.hoisted(() => ({ addNote: vi.fn(), account: { timeZone: "America/Halifax" } }));

vi.mock("../../use-application-lanes", () => ({ useApplicationLanes: () => ({ lanes: [] }) }));
vi.mock("../../use-application-actions", () => ({ useInvalidateApplications: () => vi.fn() }));
vi.mock("@/features/career/shared", () => ({
	useCareerTime: () => ({
		format: (value: Date | string, options: Intl.DateTimeFormatOptions) =>
			new Intl.DateTimeFormat("en-US", { timeZone: account.timeZone, ...options }).format(new Date(value)),
		day: () => "Date",
		timeZone: account.timeZone,
		plainTime: (value: Date) =>
			new Intl.DateTimeFormat("en-GB", { timeZone: account.timeZone, hour: "2-digit", minute: "2-digit" }).format(
				value,
			),
	}),
	useNow: () => new Date(),
}));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		applications: Object.fromEntries(
			["addNote", "updateTimelineEntry", "deleteTimelineEntry"].map((name) => [
				name,
				{ mutationOptions: () => ({ mutationFn: name === "addNote" ? addNote : vi.fn() }) },
			]),
		),
	},
}));

function renderActivity(application: Application) {
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<Activity application={application} onOpenInterview={() => {}} />
			</QueryClientProvider>
		</I18nProvider>,
	);
}

it("does not repeat a localized reply label and keeps a custom note's canonical qualifier", () => {
	i18n.loadAndActivate({ locale: "fr-FR", messages: { "7KxR8x": "Réponse donnée" } });
	const application = {
		id: "app",
		status: "applied",
		laneId: null,
		activity: [
			{
				id: "translated",
				type: "note",
				at: new Date(),
				text: "Réponse donnée",
				followedUp: { kind: "reply", stageEntryId: null },
			},
			{
				id: "custom",
				type: "note",
				at: new Date(),
				text: "Custom note",
				followedUp: { kind: "reply", stageEntryId: null },
			},
			{
				id: "legacy",
				type: "note",
				at: new Date(),
				text: "Legacy note",
				followedUp: { stageEntryId: null },
			},
		],
	} as Application;
	renderActivity(application);
	expect(screen.getByText("Réponse donnée", { exact: true })).toBeVisible();
	expect(screen.getByText("Réponse donnée · Custom note", { exact: true })).toBeVisible();
	expect(screen.getByText("Followed up · Legacy note", { exact: true })).toBeVisible();
});

it("offers no options while waiting on Undo and still protects the saved move", async () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const application = {
		id: "app",
		status: "applied",
		laneId: null,
		activity: [
			// As useMoveWithUndo shows a waiting move: its stage change has no saved id yet.
			{ id: "waiting-0f1e", type: "stage", stage: "applied", writeSequence: 2, at: new Date() },
			{ id: "saved-entry", type: "stage", stage: "saved", writeSequence: 1, at: new Date(Date.now() - 86_400_000) },
		],
	} as Application;
	renderActivity(application);
	const [waiting, saved] = screen.getAllByRole("listitem");
	if (!waiting || !saved) throw new Error("Timeline entries missing");
	expect(waiting.textContent).toContain("Moved to Applied");
	expect(within(waiting).queryByRole("button", { name: "Options for this entry" })).toBeNull();
	await userEvent.click(within(saved).getByRole("button", { name: "Options for this entry" }));
	expect(await screen.findByRole("menuitem", { name: "Delete…" })).toHaveAttribute("aria-disabled", "true");
});

afterEach(() => {
	vi.useRealTimers();
	account.timeZone = "America/Halifax";
});

it("logs an update on the account's calendar day", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-11-30T01:30:00Z"));
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const application = {
		id: "app",
		status: "applied",
		laneId: null,
		activity: [
			{ id: "older", type: "note", at: new Date("2026-11-28T12:00:00Z"), text: "Older note" },
			{ id: "legacy", type: "note", at: new Date("2026-11-30T01:15:00Z"), text: "Legacy note" },
			// The API orders tied stage entries by write sequence, but returns tied notes in append order.
			{ id: "applied", type: "stage", stage: "applied", writeSequence: 2, at: new Date("2026-11-29T12:00:00Z") },
			{ id: "saved", type: "stage", stage: "saved", writeSequence: 1, at: new Date("2026-11-29T12:00:00Z") },
			{ id: "dated", type: "note", at: new Date("2026-11-29T12:00:00Z"), text: "Dated note" },
			{ id: "later", type: "note", at: new Date("2026-11-29T12:00:00Z"), text: "Second dated note" },
		],
	} as Application;

	renderActivity(application);

	fireEvent.change(screen.getByRole("textbox", { name: "Log an update" }), { target: { value: "New note" } });
	fireEvent.click(screen.getByRole("button", { name: "Log" }));
	await waitFor(() => expect(addNote.mock.calls[0]?.[0]).toEqual({ id: "app", text: "New note", date: "2026-11-29" }));

	const rows = screen.getAllByRole("listitem");
	expect(rows.map((row) => row.textContent)).toEqual([
		"Sun, Nov 29Legacy note",
		"Sun, Nov 29Second dated note",
		"Sun, Nov 29Dated note",
		"Sun, Nov 29Moved to Applied",
		"Sun, Nov 29Moved to Saved",
		"Sat, Nov 28Older note",
	]);
});

it("shows an Auckland interview after midnight above the previous day's note and keeps the latest move protected", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
	account.timeZone = "Pacific/Auckland";
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const noon = new Date("2026-12-19T12:00:00Z");
	const application = {
		id: "app",
		status: "applied",
		laneId: null,
		activity: [
			{ id: "current", type: "stage", stage: "applied", writeSequence: 2, at: noon },
			{ id: "note", type: "note", at: noon, text: "Dated note" },
			{ id: "follow", type: "note", at: noon, text: "Called", followedUp: { stageEntryId: "current" } },
			{ id: "call", type: "interview", kind: "technical", at: new Date("2026-12-19T11:30:00Z") },
			{ id: "prior", type: "stage", stage: "applied", writeSequence: 1, at: new Date("2026-12-19T11:15:00Z") },
		],
	} as Application;
	renderActivity(application);

	const rows = screen.getAllByRole("listitem");
	expect(rows.map((row) => row.textContent)).toEqual([
		"Sun, Dec 20Followed up · Called",
		"Sun, Dec 20Technical interview · 00:30",
		"Sun, Dec 20Applied",
		"Sat, Dec 19Dated note",
		"Sat, Dec 19Moved to Applied",
	]);
	expect(application.activity.map((entry) => entry.id)).toEqual(["current", "note", "follow", "call", "prior"]);
	const current = rows.at(-1);
	if (!current) throw new Error("Current stage missing");
	await userEvent.click(within(current).getByRole("button", { name: "Options for this entry" }));
	expect(await screen.findByRole("menuitem", { name: "Delete…" })).toHaveAttribute("aria-disabled", "true");
});

it("protects only the return to Applied after midnight in Auckland even when its UTC timestamp is earlier", async () => {
	account.timeZone = "Pacific/Auckland";
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const application = {
		id: "app",
		status: "applied",
		laneId: null,
		activity: [
			{ id: "prior", type: "stage", stage: "applied", writeSequence: 1, at: new Date("2026-12-19T12:00:00Z") },
			{ id: "return", type: "stage", stage: "applied", writeSequence: 3, at: new Date("2026-12-19T11:30:00Z") },
			{ id: "away", type: "stage", stage: "screening", writeSequence: 2, at: new Date("2026-12-19T11:15:00Z") },
		],
	} as Application;
	renderActivity(application);
	const [current, , prior] = screen.getAllByRole("listitem");
	if (!current || !prior) throw new Error("Expected two Applied visits");
	expect(current).toHaveTextContent("Sun, Dec 20Moved to Applied");
	expect(prior).toHaveTextContent("Sat, Dec 19Moved to Applied");
	await userEvent.click(within(current).getByRole("button", { name: "Options for this entry" }));
	expect(await screen.findByRole("menuitem", { name: "Delete…" })).toHaveAttribute("aria-disabled", "true");
	await userEvent.keyboard("{Escape}");
	await userEvent.click(within(prior).getByRole("button", { name: "Options for this entry" }));
	expect(await screen.findByRole("menuitem", { name: "Delete…" })).not.toHaveAttribute("aria-disabled", "true");
});

it("protects a lane-only move after its lane is retired, even with a tied move to the replacement", async () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const at = new Date("2026-12-19T12:00:00Z");
	const application = {
		id: "app",
		status: "applied",
		laneId: "replacement",
		activity: [
			{
				id: "current",
				type: "stage",
				stage: "applied",
				laneId: "retired",
				canonicalTransition: false,
				writeSequence: 2,
				at,
			},
			{ id: "prior", type: "stage", stage: "applied", laneId: "replacement", writeSequence: 1, at },
		],
	} as Application;
	renderActivity(application);
	const [current] = screen.getAllByRole("listitem");
	if (!current) throw new Error("Missing retired lane move");
	await userEvent.click(within(current).getByRole("button", { name: "Options for this entry" }));
	expect(await screen.findByRole("menuitem", { name: "Delete…" })).toHaveAttribute("aria-disabled", "true");
});

it("keeps an imported stage with an invalid placeholder date undated when editing", async () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const application = {
		id: "app",
		status: "applied",
		laneId: null,
		activity: [{ id: "import", type: "stage", stage: "applied", dateUnknown: true, at: new Date(Number.NaN) }],
	} as Application;
	renderActivity(application);
	expect(screen.getByText("Not recorded")).toBeVisible();
	await userEvent.click(screen.getByRole("button", { name: "Options for this entry" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "Edit date…" }));
	expect(await screen.findByLabelText("Date")).toHaveValue("");
});
