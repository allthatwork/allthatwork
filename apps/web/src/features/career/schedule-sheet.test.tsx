// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const answers = vi.hoisted(
	() => ({ "career.profile": { targetRoles: ["Designer"], locations: [] } }) as Record<string, unknown>,
);
vi.mock("@/libs/orpc/client", () => {
	// Every procedure answers with `answers["group.name"]`, or an empty list.
	const procedure = (name: string) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: (options: object = {}) => ({
			...options,
			queryKey: [name],
			queryFn: async () => answers[name] ?? [],
		}),
		mutationOptions: () => ({ mutationFn: vi.fn() }),
	});
	const group = (name: string) => new Proxy({}, { get: (_, key) => procedure(`${name}.${String(key)}`) });
	return { orpc: new Proxy({}, { get: (_, name) => group(String(name)) }), client: {} };
});
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useRouteContext: () => ({ session: { user: { id: "made-up-user", timezone: "UTC" } } }),
	useBlocker: () => ({ status: "idle" }),
}));

i18n.loadAndActivate({ locale: "en", messages: {} });
const { ScheduleSheet } = await import("./schedule-sheet");
afterEach(cleanup);

it.each([
	["tavily", "Searches through Tavily, which may charge."],
	["exa", "Searches through Exa, which may charge."],
	["searxng", "Searches through SearXNG. Your resume"],
])("names %s as its brand, and only a paid service as one that may charge", async (provider, words) => {
	answers["webAccess.status"] = { provider, search: true, searxng: false, builtInSearch: false };
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ScheduleSheet schedule="new:discovery" onScheduleChange={vi.fn()} onDelete={vi.fn()} />
			</QueryClientProvider>
		</I18nProvider>,
	);
	expect(await screen.findByText((text) => text.startsWith(words))).toBeTruthy();
});
