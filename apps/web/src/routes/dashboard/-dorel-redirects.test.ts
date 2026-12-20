import { describe, expect, it, vi } from "vite-plus/test";
import { QueryClient } from "@tanstack/react-query";
import { isRedirect } from "@tanstack/react-router";

vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		agent: {
			threads: {
				get: {
					queryOptions: ({ input }: { input: { id: string } }) => ({
						queryKey: ["thread", input.id],
						queryFn: async () => ({ document: { kind: "resume", id: "copy" } }),
					}),
				},
			},
		},
	},
}));

type Options = {
	validateSearch?: { parse: (search: unknown) => Record<string, unknown> };
	beforeLoad?: (context: never) => unknown;
	loader?: (context: never) => Promise<unknown>;
};

const optionsOf = async (load: () => Promise<{ Route: unknown }>) =>
	((await load()).Route as { options: Options }).options;

/** Where a route sends an address: the redirect it throws, or null when it renders. */
async function sent(run: () => unknown) {
	try {
		await run();
	} catch (thrown) {
		if (!isRedirect(thrown)) throw thrown;
		const { to, params, search, replace } = thrown.options;
		return { to, params, search, replace };
	}
	return null;
}

describe("Coach's old address", () => {
	const coach = () => optionsOf(() => import("./career/coach.{-$conversationId}"));

	it("opens the same conversation on Dorel's page", async () => {
		const { beforeLoad, validateSearch } = await coach();
		const search = validateSearch?.parse({}) ?? {};
		expect(await sent(() => beforeLoad?.({ params: { conversationId: "thread-1" }, search } as never))).toEqual({
			to: "/dashboard/dorel/{-$conversationId}",
			params: { conversationId: "thread-1" },
			search: {},
			replace: true,
		});
	});

	it("keeps the offers being planned, and opens Dorel's page itself without a conversation", async () => {
		const { beforeLoad, validateSearch } = await coach();
		const search = validateSearch?.parse({ offers: ["offer-1", "offer-2"] }) ?? {};
		expect(await sent(() => beforeLoad?.({ params: { conversationId: undefined }, search } as never))).toEqual({
			to: "/dashboard/dorel/{-$conversationId}",
			params: { conversationId: undefined },
			search: { offers: ["offer-1", "offer-2"] },
			replace: true,
		});
	});
});

describe("/agent/new", () => {
	it("opens the resume's editor with Dorel's panel on This resume", async () => {
		const { beforeLoad, validateSearch } = await optionsOf(() => import("../agent/new"));
		const search = validateSearch?.parse({ resumeId: "resume-1" }) ?? {};
		expect(await sent(() => beforeLoad?.({ search } as never))).toEqual({
			to: "/builder/$resumeId",
			params: { resumeId: "resume-1" },
			search: { assistant: "new" },
			replace: true,
		});
	});
});

describe("a conversation's own address, /agent/<id>", () => {
	const agent = () => optionsOf(() => import("../agent/$threadId"));
	const load = async (detail: unknown) => {
		const { loader } = await agent();
		const queryClient = { fetchQuery: async () => detail };
		return sent(() => loader?.({ params: { threadId: "thread-1" }, context: { queryClient } } as never));
	};
	const thread = (scope: string, applicationId: string | null = null) => ({
		document: null,
		thread: { id: "thread-1", scope, applicationId },
	});

	it("checks the destination again after a move within the one-minute cache window", async () => {
		const { loader } = await agent();
		const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
		queryClient.setQueryData(["thread", "thread-1"], { document: { kind: "resume", id: "original" } });
		expect(
			await sent(() => loader?.({ params: { threadId: "thread-1" }, context: { queryClient } } as never)),
		).toMatchObject({ to: "/builder/$resumeId", params: { resumeId: "copy" }, search: { assistant: "thread-1" } });
		queryClient.clear();
	});

	it("sends a career conversation to Dorel's page", async () => {
		expect(await load(thread("career"))).toMatchObject({
			to: "/dashboard/dorel/{-$conversationId}",
			params: { conversationId: "thread-1" },
			replace: true,
		});
	});

	it("sends an application's to its application with Dorel's panel open on it, and a resume's to its editor", async () => {
		expect(await load(thread("application", "app-1"))).toMatchObject({
			to: "/dashboard/applications/$applicationId/{-$tab}",
			params: { applicationId: "app-1" },
			// The coach link the workspace turns into the panel (its tests: shell.test.tsx, an old link to the coach).
			search: { coach: "thread-1" },
		});
		expect(await load({ document: { kind: "resume", id: "resume-1" }, thread: { scope: "document" } })).toMatchObject({
			to: "/builder/$resumeId",
			params: { resumeId: "resume-1" },
		});
	});
});
