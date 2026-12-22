import { beforeEach, expect, it, vi } from "vite-plus/test";
import { nativeSearchContext } from "./native-search";

const provider = {
	id: "provider-a",
	recipientVersion: "recipient-a",
	provider: "openai",
	baseURL: "",
	enabled: true,
	testStatus: "success",
	managed: false,
	budget: null,
};
const api = {
	ai: { capabilities: vi.fn() },
	aiProviders: { list: vi.fn() },
	agent: { threads: { get: vi.fn() } },
};
const searchApi = api as unknown as Parameters<typeof nativeSearchContext>[2];

beforeEach(() => {
	vi.clearAllMocks();
	api.ai.capabilities.mockResolvedValue({ nativeWebSearch: 1 });
	api.aiProviders.list.mockResolvedValue([provider]);
	api.agent.threads.get.mockResolvedValue({ thread: { aiProviderId: "provider-a" } });
});

it("asks nothing and adds nothing to ordinary AI requests", async () => {
	expect(await nativeSearchContext(["ai", "improve"], { line: "Fictional text" }, searchApi)).toBeUndefined();
	expect(await nativeSearchContext(["coverLetters", "draft"], {}, searchApi)).toBeUndefined();
	expect(api.aiProviders.list).not.toHaveBeenCalled();
});

it("names the chosen connection on an explicit native search retry", async () => {
	expect(
		await nativeSearchContext(["applications", "ai", "searchPostings"], { aiProviderId: "provider-a" }, searchApi),
	).toEqual({ aiDestination: JSON.stringify(["provider-a", "recipient-a"]), nativeSearchFallback: true });
	expect(
		await nativeSearchContext(["applications", "ai", "searchPostings"], { query: "x" }, searchApi),
	).toBeUndefined();
});

it("lets a chat with web research fall back to its own connection's search, and not when web research is off", async () => {
	expect(
		await nativeSearchContext(["agent", "messages", "send"], { threadId: "t1", context: { web: true } }, searchApi),
	).toEqual({ aiDestination: JSON.stringify(["provider-a", "recipient-a"]), nativeSearchFallback: true });
	expect(
		await nativeSearchContext(["agent", "messages", "send"], { threadId: "t1", context: { web: false } }, searchApi),
	).toBeUndefined();
});

it("adds nothing when the server or the connection can't search natively", async () => {
	api.ai.capabilities.mockResolvedValue({ nativeWebSearch: 0 });
	expect(
		await nativeSearchContext(["applications", "ai", "searchPostings"], { aiProviderId: "provider-a" }, searchApi),
	).toBeUndefined();
	api.ai.capabilities.mockResolvedValue({ nativeWebSearch: 1 });
	api.aiProviders.list.mockResolvedValue([{ ...provider, provider: "openai-compatible" }]);
	expect(
		await nativeSearchContext(["applications", "ai", "searchPostings"], { aiProviderId: "provider-a" }, searchApi),
	).toBeUndefined();
});

it("uses the connection the request names beside the server's, and the server's only when it names none", async () => {
	const managed = { ...provider, id: "server-ai", recipientVersion: "server", managed: true };
	const own = { ...provider, provider: "openai-compatible" };
	api.aiProviders.list.mockResolvedValue([provider, managed]);
	const search = (aiProviderId: string) =>
		nativeSearchContext(["applications", "ai", "searchPostings"], { aiProviderId }, searchApi);
	const chat = () => nativeSearchContext(["agent", "messages", "send"], { threadId: "t1" }, searchApi);
	const server = { aiDestination: JSON.stringify(["server-ai", "server"]), nativeSearchFallback: true };

	expect((await search("provider-a"))?.aiDestination).toBe(JSON.stringify(["provider-a", "recipient-a"]));
	expect((await chat())?.aiDestination).toBe(JSON.stringify(["provider-a", "recipient-a"]));
	expect(await search("server-ai")).toEqual(server);
	// One that can't search, or is gone, never becomes the server's.
	expect(await search("removed")).toBeUndefined();
	api.aiProviders.list.mockResolvedValue([own, managed]);
	expect(await search("provider-a")).toBeUndefined();
	api.agent.threads.get.mockResolvedValue({ thread: { aiProviderId: null } });
	expect(await chat()).toEqual(server);
});

it("uses the server's connection for a conversation saved with a personal one while those are switched off", async () => {
	api.aiProviders.list.mockResolvedValue([{ ...provider, id: "server-ai", recipientVersion: "server", managed: true }]);
	expect(await nativeSearchContext(["agent", "messages", "send"], { threadId: "t1" }, searchApi)).toEqual({
		aiDestination: JSON.stringify(["server-ai", "server"]),
		nativeSearchFallback: true,
	});
});

it("uses the editor's chosen connection for search even if another tab switched the thread", async () => {
	api.agent.threads.get.mockResolvedValue({ thread: { aiProviderId: "provider-b" } });
	expect(
		await nativeSearchContext(
			["agent", "messages", "send"],
			{ threadId: "t1", expectedProviderId: "provider-a" },
			searchApi,
		),
	).toEqual({ aiDestination: JSON.stringify(["provider-a", "recipient-a"]), nativeSearchFallback: true });
	expect(api.agent.threads.get).not.toHaveBeenCalled();
});
