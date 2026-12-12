import { describe, expect, it, vi } from "vite-plus/test";
import { QueryClient } from "@tanstack/react-query";
import { onServerRead } from "./use-saved-views";

describe("onServerRead", () => {
	it("passes on lists the server sent, never a mutation's local cache write", async () => {
		const queryClient = new QueryClient();
		const onRead = vi.fn();
		const stop = onServerRead(queryClient, ["views"], onRead);

		queryClient.setQueryData(["views"], ["a"]);
		queryClient.setQueryData(["other"], ["b"]);
		expect(onRead).not.toHaveBeenCalled();

		await queryClient.fetchQuery({ queryKey: ["views"], queryFn: () => ["a", "b"] });
		expect(onRead).toHaveBeenCalledTimes(1);
		expect(onRead).toHaveBeenCalledWith(["a", "b"]);

		await queryClient
			.fetchQuery({ queryKey: ["views"], queryFn: () => Promise.reject(new Error("offline")), staleTime: 0 })
			.catch(() => {});
		expect(onRead).toHaveBeenCalledTimes(1);

		stop();
		queryClient.clear();
	});
});
