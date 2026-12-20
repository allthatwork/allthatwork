import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { prepareApplication } from "../applications/prepare";
import { generateCareer } from "./generate";
import { suggestTargetRoles } from "./role-suggestions";

const limits = aiLimitsSchema.parse({ actionTimeoutSeconds: 601, requestTimeoutSeconds: 451 });
const signals: AbortSignal[] = [];
function record(signal: AbortSignal) {
	signals.push(signal);
	return Promise.reject(new Error("provider call"));
}

vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
vi.mock("../ai-providers/service", () => {
	const provider = { id: "provider", recipientVersion: "v1", provider: "openai-compatible", model: "local" };
	return {
		aiProvidersService: {
			getDefaultRunnable: async () => provider,
			getRunnableById: async () => provider,
		},
	};
});
vi.mock("../ai/application-generation", () => ({
	generateJson: (_model: unknown, _prompt: unknown, _schema: unknown, { signal }: { signal: AbortSignal }) =>
		record(signal),
}));
vi.mock("../ai/service", () => ({ getModel: () => ({}) }));
vi.mock("../ai/usage", () => ({ createAiUsage: () => ({ operationId: "operation" }) }));
vi.mock("../documents/live", () => ({ isLive: () => undefined }));
vi.mock("./service", () => ({
	hasFitEvidence: () => true,
	careerService: {
		aiLimits: async () => limits,
		assertMemoryVersion: async () => {},
		context: async () => ({
			limits,
			profile: {},
			application: { company: "Acme", role: "Engineer", requirements: [], contacts: [] },
			facts: [{ id: "fact", text: "Built things", category: "experience" }],
			stories: [],
			resume: null,
			letter: null,
			interview: null,
		}),
	},
}));
vi.mock("../applications/resume-review", () => ({
	reviewApplicationResume: ({ signal }: { signal: AbortSignal }) => record(signal),
}));
vi.mock("../applications/service", () => ({ applicationService: {} }));
vi.mock("../cover-letters/draft", () => ({ draftLetterBody: vi.fn() }));
vi.mock("../cover-letters/service", () => ({ coverLetterService: {} }));
vi.mock("../resume/service", () => ({ resumeService: {} }));

beforeEach(() => {
	signals.length = 0;
	vi.useFakeTimers();
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), ms);
		return controller.signal;
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("per-account AI deadlines", () => {
	const cases = [
		{
			name: "a job fit check",
			ms: 601_000,
			run: (signal: AbortSignal) =>
				generateCareer({
					userId: "user",
					applicationId: "application",
					locale: "en-US",
					task: { task: "fit" },
					signal,
				}),
		},
		{
			name: "preparing an application",
			ms: 601_000,
			run: (signal: AbortSignal) =>
				prepareApplication({ userId: "user", id: "id", questions: [], locale: "en-US", signal }),
		},
		{
			name: "target role suggestions",
			ms: 451_000,
			run: (signal: AbortSignal) =>
				suggestTargetRoles(
					"user",
					{
						providerId: "provider",
						recipientVersion: "v1",
						resumeId: null,
						includeKnowledge: true,
						locale: "en-US",
					},
					signal,
				),
		},
	];

	it.each(cases)("uses the configured deadline for $name", async ({ ms, run }) => {
		await expect(run(new AbortController().signal)).rejects.toThrow("provider call");
		const [signal] = signals;
		vi.advanceTimersByTime(ms - 1);
		expect(signal?.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(signal?.aborted).toBe(true);
	});

	it.each(cases)("forwards caller cancellation for $name", async ({ run }) => {
		const caller = new AbortController();
		await expect(run(caller.signal)).rejects.toThrow("provider call");
		caller.abort(new DOMException("Stopped", "AbortError"));
		expect(signals[0]?.reason).toBe(caller.signal.reason);
	});
});
