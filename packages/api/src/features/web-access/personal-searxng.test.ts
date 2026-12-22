import type { WebAccessConnection } from "./contracts";
import type { IncomingMessage } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fc from "fast-check";
import { isPrivateOrLoopbackHost } from "@reactive-resume/utils/url-security.node";
import { webAccessService } from "./credentials";
import { personalSearxngUrl } from "./searxng";
import { probeWebAccess, readPage, searchWeb } from "./service";

const PUBLIC = "93.184.216.34";
const world = vi.hoisted(() => ({
	port: 0,
	/** What the name resolves to when a socket connects. */
	addresses: [] as string[],
	opened: [] as string[],
	env: {} as { WEB_SEARCH_SEARXNG_URL?: string; WEB_SEARCH_BUILTIN?: boolean; FLAG_ALLOW_UNSAFE_AI_BASE_URL?: boolean },
}));
vi.mock("@reactive-resume/env/server", () => ({ env: world.env }));
vi.mock("../../redis", () => ({ createRateLimiter: () => ({ limit: async () => ({ success: true }) }) }));
vi.mock("./account-limits", () => ({
	webLimits: async () => ({ timeoutMs: 20_000, pageChars: 20_000, searchResults: 5 }),
}));
vi.mock("./credentials", () => ({
	webAccessService: { recordTest: vi.fn(async () => {}), usesBuiltInSearch: vi.fn(async () => false) },
}));
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
vi.mock("node:dns", () => ({
	lookup: (_host: string, _options: unknown, callback: (error: null, addresses: object[]) => void) =>
		callback(
			null,
			world.addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
		),
}));
// Everything up to the socket is real, the agent's DNS check included. A connection it allows reaches the stand-in.
vi.mock("node:https", async (original) => ({
	...(await original<typeof import("node:https")>()),
	request: (
		url: URL,
		options: {
			method: string;
			headers: Record<string, string>;
			signal: AbortSignal;
			agent: { options: { lookup: LookupFunction } };
		},
		callback: (response: IncomingMessage) => void,
	) => {
		const outgoing = new EventEmitter();
		const connect = () => {
			world.opened.push(url.origin);
			const { method, signal, headers } = options;
			const target = { host: "127.0.0.1", port: world.port, path: url.pathname + url.search };
			httpRequest({ ...target, method, signal, headers: { ...headers, host: url.host } }, callback)
				.on("error", (error) => outgoing.emit("error", error))
				.end();
		};
		const end = () =>
			options.agent.options.lookup(url.hostname, { all: true }, (error) =>
				error ? outgoing.emit("error", error) : connect(),
			);
		return Object.assign(outgoing, { end });
	},
}));

const recorded = readFileSync(new URL("./fixtures/searxng-results.json", import.meta.url), "utf8");
const TOKEN = "made-up-access-token";
const requests: { url: string; host: string | undefined; auth: string | undefined }[] = [];
let answer: { status: number; headers?: Record<string, string>; body: string };

const connection = (values: Partial<WebAccessConnection> = {}): WebAccessConnection => ({
	provider: "searxng",
	apiKey: TOKEN,
	apiUrl: "https://search.example.com",
	...values,
});
const context = (values?: Partial<WebAccessConnection>) => ({ userId: "alice", connection: connection(values) });

const server = createServer((request, response) => {
	requests.push({ url: request.url ?? "", host: request.headers.host, auth: request.headers.authorization });
	response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
	response.end(answer.body);
});
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	world.port = (server.address() as AddressInfo).port;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});
beforeEach(() => {
	for (const key of Object.keys(world.env)) delete world.env[key as keyof typeof world.env];
	world.addresses = [PUBLIC];
	world.opened.length = 0;
	requests.length = 0;
	answer = { status: 200, body: recorded };
	vi.mocked(webAccessService.recordTest).mockClear();
	vi.spyOn(console, "info").mockImplementation(() => {});
	// Only fetchPublic may reach a personal address.
	vi.stubGlobal("fetch", () => {
		throw new Error("Used the unguarded fetch");
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("searching with a personal SearXNG", () => {
	it("asks <address>/search?format=json with the bearer token, and maps the results", async () => {
		expect(await searchWeb("designer jobs", context())).toEqual([
			{
				url: "https://jobs.example.com/designer",
				title: "Product Designer - Harbor Labs",
				snippet: "Harbor Labs is hiring a product designer in Lisbon.",
			},
			{ url: "https://careers.example.org/roles/17", title: "Senior Designer" },
		]);
		expect(requests).toEqual([
			{ url: "/search?q=designer+jobs&format=json", host: "search.example.com", auth: `Bearer ${TOKEN}` },
		]);
	});

	it("sends no authorization without a token, and keeps the address's own path", async () => {
		await searchWeb("designer jobs", context({ apiKey: "", apiUrl: "https://example.com/searxng" }));
		expect(requests).toEqual([
			{ url: "/searxng/search?q=designer+jobs&format=json", host: "example.com", auth: undefined },
		]);
	});

	it("sends one search per region with its likely language, as the server's SearXNG gets", async () => {
		await searchWeb("designer jobs", { ...context(), regions: ["AU", "JP"] });
		expect(requests.map(({ url }) => new URL(url, "https://x.test").searchParams.get("language")).sort()).toEqual([
			"en-AU",
			"ja-JP",
		]);
	});

	it.each([
		["a loopback", ["127.0.0.1"]],
		["a private", ["192.168.1.10"]],
		["a link-local", ["169.254.169.254"]],
		["an IPv6 loopback", ["::1"]],
		["a public and a private", [PUBLIC, "10.0.0.5"]],
	])("refuses a name that resolves to %s address before connecting", async (_what, addresses) => {
		world.addresses = addresses;
		await expect(searchWeb("designer jobs", context())).rejects.toMatchObject({ reason: "unsafe-url" });
		expect(await probeWebAccess(connection(), { userId: "alice" })).toMatchObject({
			search: { success: false, error: "unsafe-url" },
		});
		expect(world.opened).toEqual([]);
	});

	it("refuses a name whose answer turned private after it worked", async () => {
		await searchWeb("designer jobs", context());
		world.addresses = ["10.0.0.5"];
		await expect(searchWeb("designer jobs", context())).rejects.toMatchObject({ reason: "unsafe-url" });
		expect(world.opened).toHaveLength(1);
	});

	it.each([
		"https://192.168.1.10",
		"https://[::1]",
		"https://localhost",
		"http://search.example.com",
		"https://user:pass@search.example.com",
		"",
	])("checks a saved address again before each request: %j", async (apiUrl) => {
		world.env.FLAG_ALLOW_UNSAFE_AI_BASE_URL = true;
		await expect(searchWeb("designer jobs", context({ apiUrl }))).rejects.toMatchObject({ reason: "unsafe-url" });
		expect(world.opened).toEqual([]);
	});

	it.each(["https://127.0.0.1/search", "https://other.example.com/search"])(
		"doesn't follow a redirect to %s, so the token stays with its address",
		async (location) => {
			answer = { status: 302, headers: { location }, body: "" };
			await expect(searchWeb("designer jobs", context())).rejects.toMatchObject({ reason: "unreachable" });
			expect(world.opened).toEqual(["https://search.example.com"]);
		},
	);

	it.each([401, 403])("records a refused search (HTTP %i) without a reading failure", async (status) => {
		answer = { status, body: "Forbidden" };
		await expect(searchWeb("designer jobs", context())).rejects.toMatchObject({ reason: "auth" });
		expect(webAccessService.recordTest).toHaveBeenCalledExactlyOnceWith("alice", connection(), {
			search: { success: false, error: "auth" },
			read: { success: false, error: "unavailable" },
		});
	});

	it("never falls back to the built-in search", async () => {
		world.env.WEB_SEARCH_BUILTIN = true;
		answer = { status: 502, body: "" };
		await expect(searchWeb("designer jobs", context())).rejects.toMatchObject({ reason: "unreachable" });
		expect(requests).toHaveLength(1);
		expect(world.opened).toEqual(["https://search.example.com"]);
	});

	it("gives way to the server's SearXNG, whose refusal isn't recorded on the account's", async () => {
		world.env.WEB_SEARCH_SEARXNG_URL = "http://searxng:8080";
		const plain = vi.fn(async () => new Response("Forbidden", { status: 403 }));
		vi.stubGlobal("fetch", plain);
		await expect(searchWeb("designer jobs", context())).rejects.toMatchObject({ reason: "auth" });
		expect(plain).toHaveBeenCalledExactlyOnceWith(
			"http://searxng:8080/search?q=designer+jobs&format=json",
			expect.objectContaining({ headers: { accept: "application/json" } }),
		);
		expect(world.opened).toEqual([]);
		expect(webAccessService.recordTest).not.toHaveBeenCalled();
	});

	it("keeps the token out of the log and the error, even one no header can carry", async () => {
		const broken = `${TOKEN}\u0000`;
		const error = await searchWeb("designer jobs", context({ apiKey: broken })).catch((error: unknown) => error);
		answer = { status: 403, body: `Bearer ${TOKEN}` };
		const refused = await searchWeb("designer jobs", context()).catch((error: unknown) => error);
		const seen = [error, refused].map((value) => `${value} ${(value as Error).stack} ${JSON.stringify(value)}`);
		expect(`${seen} ${JSON.stringify(vi.mocked(console.info).mock.calls)}`).not.toContain(TOKEN);
	});
});

describe("reading beside a personal SearXNG", () => {
	it("uses the built-in reader at once, with no failure noted or recorded", async () => {
		answer = { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Designer</h1><p>In Lisbon.</p>" };
		const page = await readPage("https://jobs.example.com/designer", context());
		expect(page).toMatchObject({ method: "builtin", content: "Designer\nIn Lisbon." });
		expect(page).not.toHaveProperty("fallbackReason");
		expect(requests).toEqual([{ url: "/designer", host: "jobs.example.com", auth: undefined }]);
		expect(webAccessService.recordTest).not.toHaveBeenCalled();
	});

	it("tests search only", async () => {
		expect(await probeWebAccess(connection(), { userId: "alice" })).toEqual({
			search: { success: true },
			read: { success: false, error: "unavailable" },
		});
		expect(requests.map(({ url }) => url)).toEqual(["/search?q=example+domain&format=json"]);
	});
});

describe("personalSearxngUrl", () => {
	it.each([
		["https://search.example.com", "https://search.example.com"],
		[" https://search.example.com/ ", "https://search.example.com"],
		["https://search.example.com/search?q=a&format=json#top", "https://search.example.com"],
		["https://example.com/searxng/search/", "https://example.com/searxng"],
		["https://example.com/research", "https://example.com/research"],
		["https://search.example.com:8443/", "https://search.example.com:8443"],
	])("saves %j as %j", (input, saved) => expect(personalSearxngUrl(input)).toBe(saved));

	it.each([
		"",
		"search.example.com",
		"http://example.com",
		"ftp://example.com",
		"https://user@example.com",
		"https://:pass@example.com",
		"https://localhost",
		"https://localhost.",
		"https://127.1",
		"https://0x7f000001",
		"https://192.168.1.10",
		"https://[fd00::1]",
		"https://[::ffff:10.0.0.1]",
	])("refuses %j", (input) => expect(() => personalSearxngUrl(input)).toThrow("unsafe-url"));

	it("refuses every IPv4 address the guard calls private, however it's written", () => {
		fc.assert(
			fc.property(fc.ipV4Extended(), (address) => {
				const { hostname } = new URL(`https://${address}`);
				const save = () => personalSearxngUrl(`https://${address}/search`);
				if (isPrivateOrLoopbackHost(hostname)) expect(save).toThrow("unsafe-url");
				else expect(save()).toBe(`https://${hostname}`);
			}),
		);
	});
});
