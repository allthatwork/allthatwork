// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { useRoleReview } from "./opportunity-review";
import { invalidateAccountScope } from "@/libs/auth/account-scope";

const rows = [
	{ id: "first", firstSeenAt: "2026-10-01", discoverySource: { query: "Lisbon" }, trackedApplicationId: null },
	{ id: "latest", firstSeenAt: "2026-10-02", discoverySource: null, trackedApplicationId: null },
];
vi.mock("@/libs/orpc/client", () => {
	const opportunities = {
		queryKey: () => ["roles"],
		queryOptions: () => ({ queryKey: ["roles"], staleTime: Infinity, queryFn: async () => rows, initialData: rows }),
	};
	return { orpc: { career: { opportunities } } };
});

function review() {
	const client = new QueryClient();
	const { result } = renderHook(() => useRoleReview(true), {
		wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
	});
	return { result, client };
}

it("moves focus to matching roles on every request and restores the full list in newest-first order", () => {
	const { result } = review();
	const target = document.createElement("section");
	target.tabIndex = -1;
	target.scrollIntoView = vi.fn();
	document.body.append(target);
	result.current.target.current = target;
	try {
		act(() => result.current.show("Lisbon"));
		expect(document.activeElement).toBe(target);
		expect(result.current.roles.map((row) => row.id)).toEqual(["first"]);
		act(() => result.current.show("Lisbon"));
		expect(target.scrollIntoView).toHaveBeenCalledTimes(2);
		act(() => result.current.setHidden(["first"]));
		expect(result.current.queries.has("Lisbon")).toBe(false);
		expect(result.current.roles).toEqual([]);
		act(() => result.current.setHidden([]));
		expect(result.current.queries.has("Lisbon")).toBe(true);
		act(() => result.current.show(null));
		expect(result.current.roles.map((row) => row.id)).toEqual(["latest", "first"]);
	} finally {
		target.remove();
	}
});

it("puts scored roles first, the highest score first, in the full list and in one search's", async () => {
	const { result, client } = review();
	const scored = (id: string, score: number) => ({
		id,
		firstSeenAt: "2026-09-01",
		discoverySource: { query: "Lisbon" },
		trackedApplicationId: null,
		assessment: { status: "scored", score },
		notStated: [],
	});
	act(() => client.setQueryData(["roles"], [...rows, scored("low", 62), scored("high", 94)]));
	const ids = () => result.current.roles.map((row) => row.id);
	await waitFor(() => expect(ids()).toEqual(["high", "low", "latest", "first"]));
	act(() => result.current.show("Lisbon"));
	expect(ids()).toEqual(["high", "low", "first"]);
});

it("retires Retry on the server success event while another Undo window stays open", async () => {
	const { result, client } = review();
	const first = result.current.hideUntilRead("first");
	const latest = result.current.hideUntilRead("latest");
	act(() => {
		first.hide();
		first.awaitRead();
		latest.hide();
	});
	expect(first.canRetry()).toBe(true);
	const observed: boolean[] = [];
	const unsubscribe = client.getQueryCache().subscribe((event) => {
		if (event.type === "updated" && event.action.type === "success") observed.push(first.canRetry());
	});
	await act(async () => {
		await result.current.refetch();
	});
	unsubscribe();
	expect(observed).toEqual([false]);
	expect(result.current.roles.map((row) => row.id)).toEqual(["first"]);
	latest.awaitRead();
	expect(latest.canRetry()).toBe(true);
	expect(first.canRetry()).toBe(false);
});

it("ignores manual cache writes, unrelated reads and reads after an account change", async () => {
	const { result, client } = review();
	const action = result.current.hideUntilRead("first");
	act(() => {
		action.hide();
		action.awaitRead();
		client.setQueryData(["roles"], rows);
	});
	await act(async () => {
		await client.fetchQuery({ queryKey: ["roles", "other"], queryFn: async () => rows });
	});
	expect(result.current.queries.has("Lisbon")).toBe(false);
	expect(action.canRetry()).toBe(true);
	invalidateAccountScope();
	await act(async () => {
		await result.current.refetch();
	});
	expect(result.current.queries.has("Lisbon")).toBe(false);
});
