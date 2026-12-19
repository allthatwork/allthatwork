// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Command, CommandInput, CommandList } from "@reactive-resume/ui/components/command";
import { useCommandPaletteStore } from "../store";
import { ResumesCommandGroup } from "./resumes";

type Thread = { id: string; title: string; scope: string; resumeName: string | null; coverLetterName: string | null };

const api = vi.hoisted(() => ({
	navigate: vi.fn(async () => {}),
	queries: [] as string[],
	threads: [] as (Thread & { text: string })[],
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => api.navigate,
	useRouteContext: () => ({ session: { user: { id: "account-1" } } }),
}));
vi.mock("@/features/applications/queries", () => ({
	applicationsListQueryOptions: () => ({ queryKey: ["applications"], queryFn: async () => [] }),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		documents: {
			list: {
				queryOptions: ({ input }: { input: { type: string; q: string } }) => ({
					queryKey: ["documents", input.type, input.q],
					queryFn: async () => [],
				}),
			},
		},
		agent: {
			threads: {
				list: {
					queryOptions: (options?: { input?: { query?: string } }) => ({
						queryKey: ["threads", options?.input?.query ?? ""],
						queryFn: async () => {
							const query = options?.input?.query?.toLowerCase() ?? "";
							api.queries.push(query);
							return api.threads
								.filter((thread) => `${thread.title} ${thread.text}`.toLowerCase().includes(query))
								.map(({ text: _text, ...thread }) => thread);
						},
					}),
				},
			},
		},
	},
}));

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
afterEach(() => {
	cleanup();
	useCommandPaletteStore.getState().reset();
	api.navigate.mockClear();
	api.queries = [];
});

function palette(search: string) {
	useCommandPaletteStore.setState({ search });
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<Command>
					<CommandInput value={search} />
					<CommandList>
						<ResumesCommandGroup />
					</CommandList>
				</Command>
			</QueryClientProvider>
		</I18nProvider>,
	);
}

it("finds a resume conversation and a chat by a word in their third message, and opens each where it lives", async () => {
	// The word is in neither title: only the server's search of the messages finds it.
	api.threads = [
		{
			id: "resume-thread",
			title: "Resume for Harbor Labs",
			scope: "document",
			resumeName: "Harbor Labs resume",
			coverLetterName: null,
			text: "Make the summary shorter. | Done. | Mention the Kubernetes migration.",
		},
		{
			id: "chat-thread",
			title: "Should I take the recruiter call?",
			scope: "career",
			resumeName: null,
			coverLetterName: null,
			text: "They want Friday. | Take it. | How is Kubernetes on-call shared?",
		},
		{
			id: "other-thread",
			title: "Salary bands",
			scope: "career",
			resumeName: null,
			coverLetterName: null,
			text: "What do staff engineers earn?",
		},
	];
	palette("kubernetes");
	const group = await screen.findByRole("group", { name: "Conversations with Dorel" });
	const options = await within(group).findAllByRole("option");
	expect(options.map((option) => option.textContent)).toEqual([
		"Resume for Harbor LabsHarbor Labs resume",
		"Should I take the recruiter call?Chat",
	]);
	expect(api.queries).toContain("kubernetes");
	// Only conversations matched: the palette doesn't also say nothing was found.
	expect(screen.queryByText(/Nothing found/)).toBeNull();
	expect(screen.queryByRole("group", { name: "Create" })).toBeNull();

	fireEvent.click(options[1] as HTMLElement);
	await vi.waitFor(() =>
		expect(api.navigate).toHaveBeenCalledWith({ to: "/agent/$threadId", params: { threadId: "chat-thread" } }),
	);
	// Opening one closes the palette; open it again for the other.
	cleanup();
	palette("kubernetes");
	fireEvent.click(await screen.findByRole("option", { name: /Resume for Harbor Labs/ }));
	await vi.waitFor(() =>
		expect(api.navigate).toHaveBeenCalledWith({ to: "/agent/$threadId", params: { threadId: "resume-thread" } }),
	);
});

it("says nothing was found only when no conversation matched either", async () => {
	api.threads = [];
	palette("zebra");
	expect(await screen.findByText("Nothing found for “zebra”")).toBeTruthy();
});
