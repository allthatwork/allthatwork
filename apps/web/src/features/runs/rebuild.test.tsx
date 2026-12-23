// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCanBuild } from "./rebuild";

const api = vi.hoisted(() => ({ profile: vi.fn(), providers: vi.fn(), server: true }));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ flags: { builtInBuilds: api.server } }),
}));
vi.mock("@/hooks/use-confirm", () => ({ useConfirm: () => vi.fn() }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		career: { profile: { queryOptions: () => ({ queryKey: ["profile"], queryFn: api.profile }) } },
		aiProviders: { list: { queryOptions: () => ({ queryKey: ["providers"], queryFn: api.providers }) } },
	},
}));

const never = () => new Promise(() => {});
const tested = { enabled: true, testStatus: "success" };

function canBuild() {
	const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(useCanBuild, {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queries}>{children}</QueryClientProvider>
		),
	});
	const settled = () => waitFor(() => expect(queries.isFetching()).toBe(0));
	return { result, settled };
}

beforeEach(() => {
	api.server = true;
	api.profile.mockReset().mockResolvedValue({ builtInBuilds: true });
	api.providers.mockReset().mockResolvedValue([tested]);
});

it("is on with the account's setting and a tested connection", async () => {
	const { result } = canBuild();
	await waitFor(() => expect(result.current).toBe(true));
});

it.each<[string, () => void]>([
	["the server doesn't build", () => (api.server = false)],
	["the account's setting is off", () => api.profile.mockResolvedValue({ builtInBuilds: false })],
	["no connection is tested", () => api.providers.mockResolvedValue([{ ...tested, testStatus: "failure" }])],
])("is off when %s", async (_name, set) => {
	set();
	const { result, settled } = canBuild();
	await settled();
	await waitFor(() => expect(result.current).toBe(false));
});

it.each<[string, () => void]>([
	["the profile loads", () => api.profile.mockImplementation(never)],
	["the connections load", () => api.providers.mockImplementation(never)],
])("isn't known while %s", async (_name, set) => {
	set();
	const { result } = canBuild();
	await waitFor(() => expect(api.profile).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(result.current).toBeUndefined();
});

it.each<[string, () => void]>([
	["the profile", () => api.profile.mockRejectedValue(new Error("Down"))],
	["the connections", () => api.providers.mockRejectedValue(new Error("Down"))],
])("isn't known when %s can't be read", async (_name, set) => {
	set();
	const { result, settled } = canBuild();
	await settled();
	expect(result.current).toBeUndefined();
});
