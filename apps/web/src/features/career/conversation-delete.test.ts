// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { QueryClient, QueryObserver, skipToken } from "@tanstack/react-query";
import { prepareRequest } from "@reactive-resume/utils/deferred-request";
import { deleteConversation } from "./coach-thread";
import { pendingCommits } from "./pending-commits";
import { setAccountScope } from "@/libs/auth/account-scope";

const env = vi.hoisted(() => ({
	rows: [{ id: "fictional-thread" }],
	/** What a lookup by ID finds. */
	looked: [] as { id: string }[],
	first: 5000,
	deleted: vi.fn(),
	notices: [] as { actionProps: { onClick: () => void } }[],
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({
	toast: {
		add: (notice: (typeof env.notices)[number]) => {
			env.notices.push(notice);
			return env.notices.length;
		},
		close: vi.fn(),
	},
}));
vi.mock("@reactive-resume/schema/career", async (original) => ({
	...(await original<typeof import("@reactive-resume/schema/career")>()),
	get THREAD_LIST_MAX() {
		return env.first;
	},
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		agent: {
			threads: {
				list: {
					key: () => ["threads"],
					queryKey: () => ["threads"],
					queryOptions: ({ input }: { input: { id: string } }) => ({
						queryKey: ["threads", input.id],
						queryFn: async () => env.looked,
					}),
				},
			},
		},
	},
	client: { agent: { threads: { delete: env.deleted } } },
	prepareRpc: (procedure: (input: unknown) => Promise<unknown>, input: unknown) =>
		prepareRequest((defer) =>
			defer(async () => {
				await procedure(input);
				return new Response();
			}),
		),
}));
const clients: QueryClient[] = [];
beforeEach(() => {
	setAccountScope("alice");
	i18n.load("en", {});
	i18n.activate("en");
	env.rows = [{ id: "fictional-thread" }];
	env.looked = [];
	env.first = 5000;
	env.notices.length = 0;
	env.deleted.mockReset().mockImplementation(async () => {
		env.rows = [];
	});
});
afterEach(() => {
	clients.forEach((client) => client.clear());
	clients.length = 0;
	pendingCommits.clear();
});
async function scenario() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	clients.push(queryClient);
	await queryClient.fetchQuery({ queryKey: ["threads"], queryFn: async () => env.rows });
	const hide = vi.fn();
	const restore = vi.fn();
	deleteConversation(queryClient, "fictional-thread", hide, restore);
	expect(hide).not.toHaveBeenCalled();
	await vi.waitFor(() => expect(env.notices).toHaveLength(1));
	expect(hide).toHaveBeenCalledOnce();
	return { queryClient, restore };
}
it("committed conversation deletion refreshes the list without reopening the deleted thread", async () => {
	const h = await scenario();
	for (const flush of pendingCommits) flush();
	await vi.waitFor(() => expect(h.queryClient.getQueryData(["threads"])).toEqual([]));
	expect(env.deleted).toHaveBeenCalledOnce();
	expect(env.deleted).toHaveBeenCalledWith({ id: "fictional-thread" });
	expect(h.restore).not.toHaveBeenCalled();
});
for (const erasedElsewhere of [false, true])
	it(`Undo reopens only a canonical surviving conversation (erased=${erasedElsewhere})`, async () => {
		const h = await scenario();
		if (erasedElsewhere) env.rows = [];
		const notice = env.notices.at(0);
		if (!notice) throw new Error("Missing Undo notice");
		notice.actionProps.onClick();
		await vi.waitFor(() => expect(h.queryClient.getQueryState(["threads"])?.fetchStatus).toBe("idle"));
		if (erasedElsewhere) {
			await vi.waitFor(() => expect(h.queryClient.getQueryData(["threads"])).toEqual([]));
			expect(h.restore).not.toHaveBeenCalled();
		} else await vi.waitFor(() => expect(h.restore).toHaveBeenCalledOnce());
		expect(env.deleted).not.toHaveBeenCalled();
	});

it.each([
	["Undo", true],
	["Undo", false],
	["the delete", false],
] as const)("an older conversation, past a full first page: %s, still there: %s", async (action, there) => {
	env.first = 1;
	env.rows = [{ id: "newest" }];
	env.looked = there ? [{ id: "fictional-thread" }] : [];
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	clients.push(queryClient);
	await queryClient.fetchQuery({ queryKey: ["threads"], queryFn: async () => env.rows });
	// The pages "Show older conversations" loaded, which no refresh reads again.
	const older = new QueryObserver(queryClient, {
		queryKey: ["threads", "older"],
		queryFn: skipToken,
		initialData: [{ id: "fictional-thread" }, { id: "oldest" }],
	});
	onTestFinished(older.subscribe(() => {}));
	const restore = vi.fn();
	deleteConversation(queryClient, "fictional-thread", vi.fn(), restore);
	await vi.waitFor(() => expect(env.notices).toHaveLength(1));
	if (action === "Undo") env.notices[0]?.actionProps.onClick();
	else for (const flush of pendingCommits) flush();
	if (there) await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
	else await vi.waitFor(() => expect(queryClient.getQueryData(["threads", "older"])).toEqual([{ id: "oldest" }]));
	expect(restore).toHaveBeenCalledTimes(there ? 1 : 0);
	expect(env.deleted).toHaveBeenCalledTimes(action === "Undo" ? 0 : 1);
});
