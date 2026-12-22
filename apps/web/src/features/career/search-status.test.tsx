// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({ search: null as unknown, user: { id: "u", timezone: "UTC" } }));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string) => ({
		key: () => [name],
		queryOptions: (options: object) => ({ ...options, queryKey: [name], queryFn: async () => api.search }),
	});
	return {
		orpc: {
			career: {
				roleSearch: endpoint("roleSearch"),
				opportunities: endpoint("opportunities"),
				leftOutRoles: endpoint("leftOutRoles"),
				notifications: endpoint("notifications"),
			},
		},
	};
});
vi.mock("@tanstack/react-router", () => ({ useRouteContext: () => ({ session: { user: api.user } }) }));

const { SearchStatus } = await import("./search-status");
const { OVERDUE_POLL_MS, RUN_POLL_MS } = await import("@/features/runs/limits");

const NOW = new Date("2026-12-11T09:00:00Z");
const run = (status: string, pause: unknown = null, id = "run") => ({ id, status, display: { pause } });
const limit = (until: string | null, provider: string | null = "Anthropic") => ({
	kind: "provider-limit",
	provider,
	until: until && new Date(until),
});

function show(hidden = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const invalidate = vi.spyOn(client, "invalidateQueries");
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<SearchStatus now={NOW} hidden={hidden} />
			</QueryClientProvider>
		</I18nProvider>,
	);
	return { client, invalidate };
}

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	api.user = { id: "u", timezone: "UTC" };
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("SearchStatus", () => {
	it.each(["running", "queued"])("says a %s search is running", async (status) => {
		api.search = run(status);
		show();
		expect((await screen.findByRole("status")).textContent).toBe("The AI search is running. New roles appear here.");
	});

	it.each([
		[limit("2026-12-11T14:30:00Z"), "The AI search is paused. Anthropic hit its limit. It continues at 2:30 PM."],
		[
			limit("2026-12-14T14:30:00Z"),
			"The AI search is paused. Anthropic hit its limit. It continues on Mon, Dec 14 at 2:30 PM.",
		],
		[limit(null, null), "The AI search is paused. The provider hit its limit. It continues when the limit resets."],
		// The reset time has passed and the next check hasn't come yet.
		[
			limit("2026-12-11T08:59:00Z"),
			"The AI search is paused. Anthropic hit its limit. It continues when the limit resets.",
		],
	])("says when a search paused at a provider's limit goes on: %j", async (pause, text) => {
		api.search = run("paused", pause);
		show();
		expect((await screen.findByRole("status")).textContent).toBe(text);
	});

	it("tells the reset time on the account's clock", async () => {
		api.user = { id: "u", timezone: "Asia/Tokyo" };
		api.search = run("paused", limit("2026-12-11T16:00:00Z"));
		show();
		// 01:00 the next day in Tokyo.
		expect((await screen.findByRole("status")).textContent).toMatch(/It continues on Sat, Dec 12 at 1:00 AM\.$/);
	});

	it.each([null, run("completed"), run("failed"), run("canceled"), run("paused", { kind: "budget" })])(
		"shows nothing for %j",
		async (search) => {
			api.search = search;
			const { client } = show();
			await waitFor(() => expect(client.getQueryData(["roleSearch"])).toEqual(search));
			expect(screen.queryByRole("status")).toBeNull();
		},
	);

	it("reads the roles again when a search pauses, for the ones it scored before that", async () => {
		api.search = run("running");
		const { client, invalidate } = show();
		await screen.findByRole("status");
		await act(async () => void client.setQueryData(["roleSearch"], run("paused", limit(null))));
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(3));
	});

	it("follows a search by asking again, and finds one that started since", async () => {
		vi.useFakeTimers({ now: NOW });
		const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
		api.search = null;
		show();
		await wait(0);
		expect(screen.queryByRole("status")).toBeNull();
		api.search = run("running");
		await wait(OVERDUE_POLL_MS + 100);
		expect(screen.getByRole("status")).toBeTruthy();
		api.search = run("completed");
		await wait(RUN_POLL_MS + 100);
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("reads the roles again when a search finishes, and not for one that had finished before", async () => {
		api.search = run("completed", null, "earlier");
		const { client, invalidate } = show();
		await waitFor(() => expect(client.getQueryData(["roleSearch"])).toBeTruthy());
		expect(invalidate).not.toHaveBeenCalled();
		await act(async () => void client.setQueryData(["roleSearch"], run("running", null, "next")));
		expect(await screen.findByRole("status")).toBeTruthy();
		expect(invalidate).not.toHaveBeenCalled();
		await act(async () => void client.setQueryData(["roleSearch"], run("completed", null, "next")));
		await waitFor(() =>
			expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
				["opportunities"],
				["leftOutRoles"],
				["notifications"],
			]),
		);
	});
});
