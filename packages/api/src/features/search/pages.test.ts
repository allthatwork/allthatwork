import { beforeEach, expect, it, vi } from "vite-plus/test";
import { openPage } from "./pages";

const read = vi.hoisted(() => vi.fn());
vi.mock("../applications/posting", () => ({ readPostingPage: read }));

const URL = "https://harbor.example/careers/1";
beforeEach(() => read.mockReset().mockResolvedValue("not-one"));

it.each([
	["tavily", [null, "tavily"]],
	["searxng", [null]],
] as const)("reads again through the connection only when its service reads pages: %s", async (provider, readers) => {
	await openPage(URL, { userId: "alice", connection: { provider }, signal: new AbortController().signal });
	expect(read.mock.calls.map(([, reader]) => reader.connection?.provider ?? null)).toEqual(readers);
});
