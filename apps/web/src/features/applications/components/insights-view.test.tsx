import type { ApplicationSummary } from "../types";
// @vitest-environment happy-dom
import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";
import { ApplicationInsights } from "./insights-view";

vi.mock("@tanstack/react-router", () => ({ useRouteContext: () => ({ session: { user: { id: "user-1" } } }) }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		applications: {
			lanes: { get: { queryOptions: () => ({ queryKey: ["lanes"] }), queryKey: () => ["lanes"] } },
		},
		career: { profile: { queryOptions: () => ({ queryKey: ["profile"] }) } },
		documents: { list: { queryOptions: () => ({ queryKey: ["documents"] }) } },
	},
}));

const at = (day: number) => new Date(Date.UTC(2026, 8, day, 12));
const stage = (stage: ApplicationSummary["status"], day: number) => ({
	id: `${stage}${day}`,
	type: "stage",
	stage,
	at: at(day),
});

const application = (
	primary: string | null,
	history: ApplicationSummary["status"][] = ["saved"],
	secondary: string | null = null,
): ApplicationSummary =>
	({
		id: `${primary}-${history.join("-")}-${secondary}`,
		status: history.at(-1),
		closedReason: history.at(-1) === "closed" ? "not-selected" : null,
		appliedAt: at(1),
		activity: history.map((s, index) => stage(s, index + 1)),
		resumeId: null,
		source: null,
		targetingPrimaryLane: primary,
		targetingSecondaryLane: secondary,
	}) as unknown as ApplicationSummary;

function renderInsights(applications: ApplicationSummary[]) {
	i18n.load("en", {});
	i18n.activate("en");
	const client = new QueryClient();
	client.setQueryData(["lanes"], { lanes: createDefaultApplicationLanes(), revision: 1 });
	client.setQueryData(["profile"], { lanes: ["AI agents"] });
	client.setQueryData(["documents"], []);
	return render(
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>
				<ApplicationInsights applications={applications} />
			</I18nProvider>
		</QueryClientProvider>,
	);
}

const rowsOf = () =>
	within(screen.getByRole("table", { name: "By primary lane" }))
		.getAllByRole("row")
		.slice(1)
		.map((row) => [
			within(row).getByRole("rowheader").textContent,
			...within(row)
				.getAllByRole("cell")
				.map((cell) => cell.textContent),
		]);

it("shows each primary lane with its mark and counts, closed roles included and No lane last", () => {
	renderInsights([
		application(null, ["saved"], "AI agents"),
		application("ai agents", ["saved", "applied", "interview", "closed"]),
		application("Platform + reliability", ["saved", "applied"]),
		application("AI agents", ["saved", "applied"]),
		application("Platform + reliability", ["saved", "applied", "interview"]),
		application("Platform + reliability"),
	]);

	expect(screen.getByText("Each application counts once, including closed roles.")).toBeTruthy();
	expect(rowsOf()).toEqual([
		["Platform + reliability", "3", "2", "1"],
		["AI agents", "2", "2", "1"],
		["No lane", "1", "0", "0"],
	]);
	const marks = [...document.querySelectorAll("[data-lane-mark]")].map((mark) => mark.getAttribute("data-lane-mark"));
	expect(marks).toEqual(["layers blue", "nodes purple", "none"]);
	// The figures and the funnel stay as they were.
	expect(screen.getByText("active applications")).toBeTruthy();
	expect(screen.getByText("How far applications get")).toBeTruthy();
});

it("shows a table of No lane alone when no application has a primary lane", () => {
	renderInsights([application(null), application(null, ["saved", "applied"], "Platform")]);
	expect(rowsOf()).toEqual([["No lane", "2", "1", "0"]]);
});

it("shows no table without applications", () => {
	renderInsights([]);
	expect(screen.queryByRole("table")).toBeNull();
	expect(screen.queryByText("By primary lane")).toBeNull();
});
