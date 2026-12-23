// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { LeftOpen } from "./left-open";
import { setAccountScope } from "@/libs/auth/account-scope";
import { getQueryClient } from "@/libs/query/client";

const api = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { timezone: "UTC" } } }),
	Link: ({ children, params, search }: { children: ReactNode; params: object; search: object }) => (
		<a href={JSON.stringify({ ...params, ...search })}>{children}</a>
	),
}));
vi.mock("@/libs/orpc/client", () => ({ client: { runs: { get: api.get, forApplication: api.list } }, orpc: {} }));

const review = (letter: string, verdict: string | null, reason: string | null) => ({ letter, verdict, reason });
type Rounds = { review_1?: unknown; review_2?: unknown; status?: string; copyId?: string };

function show({ status = "completed", copyId = "resume", ...rounds }: Rounds) {
	api.list.mockResolvedValue([{ id: "run", procedure: "resume-package", status }]);
	api.get.mockResolvedValue({
		id: "run",
		applicationId: "job",
		procedure: "resume-package",
		status,
		display: { finishedAt: new Date("2026-12-22T06:31:00Z"), pause: null },
		steps: Object.entries({ setup: { copyId }, ...rounds }).map(([key, output]) => ({ key, output, status: "done" })),
	});
	return render(<LeftOpen applicationId="job" resumeId="resume" />, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={getQueryClient()}>
				<I18nProvider i18n={i18n}>{children}</I18nProvider>
			</QueryClientProvider>
		),
	});
}

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	setAccountScope("alice");
});
afterEach(cleanup);

it("lists what the last round's reviewers left open, with the way to the build's steps", async () => {
	show({
		review_1: { reviewers: [review("A", "no", "Too long.")] },
		review_2: {
			reviewers: [
				review("A", "yes", "Good now."),
				review("B", "maybe", "The summary could say more."),
				review("C", null, null),
				review("D", "no", " "),
			],
		},
	});
	expect(await screen.findByRole("heading", { name: "Left open by the build" })).toBeVisible();
	expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
		"Reviewer B: The summary could say more.",
	]);
	expect(screen.getByRole("link", { name: "See the steps" })).toHaveAttribute(
		"href",
		JSON.stringify({ applicationId: "job", show: "build" }),
	);
});

it("reads the first round when the second was skipped", async () => {
	show({ review_1: { reviewers: [review("A", "maybe", "Name the scale.")] }, review_2: { skipped: "No edits." } });
	expect(await screen.findByText("Reviewer A: Name the scale.")).toBeVisible();
});

it.each<[string, Rounds]>([
	["every reviewer said yes", { review_1: { reviewers: [review("A", "yes", "Good.")] } }],
	["the build made another resume", { copyId: "other", review_1: { reviewers: [review("A", "no", "Too long.")] } }],
	["a newer build is running", { status: "running", review_1: { reviewers: [review("A", "no", "Too long.")] } }],
])("shows nothing when %s", async (_name, rounds) => {
	const { container } = show(rounds);
	await waitFor(() => expect(rounds.status ? api.list : api.get).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(container).toBeEmptyDOMElement();
});
