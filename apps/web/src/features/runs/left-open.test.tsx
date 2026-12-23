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

type Reviewer = { letter: string; verdict: "no" | "maybe"; reason: string | null };
type Finished = { leftOpen?: Reviewer[]; status?: string; copyId?: string };

function show({ leftOpen, status = "completed", copyId = "resume" }: Finished) {
	api.list.mockResolvedValue([{ id: "run", procedure: "resume-package", status }]);
	api.get.mockResolvedValue({
		id: "run",
		applicationId: "job",
		procedure: "resume-package",
		status,
		display: { finishedAt: new Date("2026-12-22T06:31:00Z"), pause: null, leftOpen },
		steps: [{ key: "setup", output: { copyId }, status: "done" }],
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

const leftOpen: Reviewer[] = [
	{ letter: "B", verdict: "maybe", reason: "The summary could say more." },
	{ letter: "C", verdict: "no", reason: null },
];

it("lists what the last round's reviewers left open, or their answer alone without a reason, with the way to the build's steps", async () => {
	show({ leftOpen });
	expect(await screen.findByRole("heading", { name: "Left open by the build" })).toBeVisible();
	expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
		"Reviewer B: The summary could say more.",
		"Reviewer C: No",
	]);
	expect(screen.getByRole("link", { name: "See the steps" })).toHaveAttribute(
		"href",
		JSON.stringify({ applicationId: "job", show: "build" }),
	);
});

it.each<[string, Finished]>([
	["the build left nothing open", {}],
	["the build made another resume", { copyId: "other", leftOpen }],
	["a newer build is running", { status: "running", leftOpen }],
])("shows nothing when %s", async (_name, finished) => {
	const { container } = show(finished);
	await waitFor(() => expect(finished.status ? api.list : api.get).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(container).toBeEmptyDOMElement();
});
