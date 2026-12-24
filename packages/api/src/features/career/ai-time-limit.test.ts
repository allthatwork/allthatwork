import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { aiLimitsSchema } from "@reactive-resume/schema/career";

// The AI SDK, the connection's transport and the callers are the real ones: only what they read and store is made up.
const limits = { ...aiLimitsSchema.parse({}), actionTimeoutSeconds: 0.3 };
const provider = {
	id: "provider",
	recipientVersion: "v1",
	label: "Local model",
	provider: "openai-compatible",
	model: "local",
	apiKey: "",
	baseURL: "",
	reasoning: null,
};
const facts = [
	{
		id: "fact",
		text: "Built things.",
		category: "experience",
		group: null,
		applicationId: null,
		status: "active",
		createdAt: new Date("2026-10-01T00:00:00Z"),
	},
];

vi.mock("@reactive-resume/env/server", () => ({ env: { FLAG_ALLOW_UNSAFE_AI_BASE_URL: true } }));
vi.mock("@reactive-resume/db/client", () => {
	const db = {
		insert: () => ({ values: async () => undefined }),
		transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
	};
	return { db };
});
vi.mock("../ai-providers/identity", async (original) => ({
	...(await original<typeof import("../ai-providers/identity")>()),
	assertProviderAvailable: async () => undefined,
}));
vi.mock("../ai-providers/service", () => ({
	aiProvidersService: { getDefaultRunnable: async () => provider, getRunnableById: async () => provider },
}));
vi.mock("../documents/ownership", () => ({ lockUser: async () => undefined }));
vi.mock("../documents/live", () => ({ isLive: () => undefined }));
vi.mock("./service", () => ({
	hasFitEvidence: () => true,
	careerService: {
		aiLimits: async () => limits,
		aiFacts: async () => facts,
		cleanDuplicates: async () => ({ updated: 0 }),
		assertMemoryVersion: async () => {},
		context: async () => ({
			limits,
			profile: {},
			application: { company: "Acme", role: "Engineer", requirements: [], contacts: [] },
			facts,
			stories: [],
			resume: null,
			letter: null,
			interview: null,
		}),
	},
}));
vi.mock("../applications/service", () => ({ applicationService: {} }));
vi.mock("../cover-letters/service", () => ({ coverLetterService: {} }));
vi.mock("../resume/service", () => ({ resumeService: {} }));

const { generateCareer } = await import("./generate");
const { knowledgeReview } = await import("./review");

const asked = vi.fn();
/** Starts its answer at once and never ends it, as a slow model does that sends its headers first. */
const server = createServer((_request, response) => {
	asked();
	response.writeHead(200, { "content-type": "application/json" });
	response.write('{"id":"reply",');
});
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	provider.baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});

describe("an answer that starts in time and doesn't finish", () => {
	it.each([
		[
			"Fit, Apply and the other actions",
			(stop: { signal?: AbortSignal }) =>
				generateCareer({ userId: "alice", applicationId: "job", locale: "en-US", task: { task: "fit" }, ...stop }),
		],
		["Knowledge review", (stop: { signal?: AbortSignal }) => knowledgeReview.run({ userId: "alice", ...stop })],
	])("names the time limit and where to raise it: %s", async (_name, run) => {
		asked.mockClear();
		await expect(run({})).rejects.toMatchObject({
			code: "GATEWAY_TIMEOUT",
			message: expect.stringMatching(
				/^The AI didn't finish within the 0\.3-second time limit\. Raise "Time limit for Fit, Apply and other actions"/,
			),
		});
		expect(asked).toHaveBeenCalledOnce();

		// The user's own stop stays theirs, and isn't told as a time limit.
		const reason = new DOMException("Stopped by the user", "AbortError");
		const stop = new AbortController();
		asked.mockImplementationOnce(() => setTimeout(() => stop.abort(reason), 30));
		await expect(run({ signal: stop.signal })).rejects.toBe(reason);
	});
});
