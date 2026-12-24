import { describe, expect, it, vi } from "vite-plus/test";
import { fetchPatiently, fetchPublic } from "@reactive-resume/utils/url-security.node";

const envMock = vi.hoisted(() => ({
	FLAG_ALLOW_UNSAFE_AI_BASE_URL: false,
	AI_PROVIDER: undefined as string | undefined,
}));

vi.mock("@reactive-resume/env/server", () => ({ env: envMock }));

const { aiTransport, resolveAiBaseUrl } = await import("./url-policy");

describe("the request guard", () => {
	it.each([
		{ managed: false, unsafe: false, fetch: fetchPublic },
		{ managed: false, unsafe: true, fetch: fetchPatiently },
		{ managed: true, unsafe: false, fetch: fetchPatiently },
		{ managed: true, unsafe: true, fetch: fetchPatiently },
	])("goes by the connection, with or without the server's AI (managed: $managed, unsafe flag: $unsafe)", (row) => {
		envMock.FLAG_ALLOW_UNSAFE_AI_BASE_URL = row.unsafe;
		for (const provider of [undefined, "openai"]) {
			envMock.AI_PROVIDER = provider;
			expect(aiTransport(row.managed).fetch).toBe(row.fetch);
		}
	});
});

describe("AI provider base URL policy", () => {
	it("allows public HTTPS provider URLs", () => {
		envMock.FLAG_ALLOW_UNSAFE_AI_BASE_URL = false;

		expect(resolveAiBaseUrl({ provider: "openai", baseURL: "https://api.openai.com/v1" })).toBe(
			"https://api.openai.com/v1",
		);
	});

	it("blocks private and non-HTTPS provider URLs by default", () => {
		envMock.FLAG_ALLOW_UNSAFE_AI_BASE_URL = false;

		expect(() => resolveAiBaseUrl({ provider: "openai-compatible", baseURL: "https://localhost:11434/v1" })).toThrow(
			"INVALID_AI_BASE_URL",
		);
		expect(() => resolveAiBaseUrl({ provider: "openai-compatible", baseURL: "http://example.com/v1" })).toThrow(
			"INVALID_AI_BASE_URL",
		);
	});

	it("allows a private Responses gateway only by explicit opt-in without URL credentials", () => {
		const provider = "openai-responses-compatible";
		const baseURL = "http://localhost:11434/v1";
		envMock.FLAG_ALLOW_UNSAFE_AI_BASE_URL = false;
		expect(() => resolveAiBaseUrl({ provider, baseURL })).toThrow("INVALID_AI_BASE_URL");
		envMock.FLAG_ALLOW_UNSAFE_AI_BASE_URL = true;
		expect(resolveAiBaseUrl({ provider, baseURL })).toBe(baseURL);
		expect(() => resolveAiBaseUrl({ provider, baseURL: "http://user@localhost/v1" })).toThrow("INVALID_AI_BASE_URL");
	});

	it("rejects non-HTTP schemes even when unsafe provider URLs are enabled", () => {
		envMock.FLAG_ALLOW_UNSAFE_AI_BASE_URL = true;

		expect(() => resolveAiBaseUrl({ provider: "openai-compatible", baseURL: "file:///etc/passwd" })).toThrow(
			"INVALID_AI_BASE_URL",
		);
		expect(() => resolveAiBaseUrl({ provider: "openai-compatible", baseURL: "ftp://example.com/v1" })).toThrow(
			"INVALID_AI_BASE_URL",
		);
	});
});
