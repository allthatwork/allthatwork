import { expect, it, vi } from "vite-plus/test";
import { RUN_REVIEWERS_MAX, RUN_STEPS_MAX } from "./limits";
import { runTools } from "./run-tools";

const { getRun, resumeRun } = vi.hoisted(() => ({ getRun: vi.fn(), resumeRun: vi.fn() }));
vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
vi.mock("../runs/service", () => ({ runsService: { getRun, resumeRun } }));
const latestBuild = {
	id: "build",
	applicationId: "job",
	status: "paused",
	pause: { kind: "needs-input", step: "setup", needs: "posting" },
} as const;
const input = {
	userId: "alice",
	applicationId: "job",
	threadId: "thread",
	latestBuild,
	userText: "We seek a senior designer.",
};
const options = { context: {}, toolCallId: "call", messages: [] };

it("bounds both levels of a run and never passes through raw fields", async () => {
	const member = { answer: "PRIVATE", letter: "C", note: "No review was recorded." };
	const step = {
		position: 0,
		key: "PRIVATE",
		status: "done",
		output: "PRIVATE",
		input: "PRIVATE",
		display: { label: "Review", members: Array(RUN_REVIEWERS_MAX + 1).fill(member) },
	};
	getRun.mockResolvedValueOnce({
		id: "build",
		applicationId: "job",
		lease: "PRIVATE",
		error: "PRIVATE",
		pauseReason: "PRIVATE",
		display: { subject: { company: "Grid", role: "Designer" } },
		steps: Array(RUN_STEPS_MAX + 1).fill(step),
	});
	const recorded = vi.fn();
	const result = (await runTools({ ...input, recordRun: recorded }).read_runs?.execute?.(
		{ runId: "build" },
		options,
	)) as { steps: { members: unknown[] }[] };
	expect(getRun).toHaveBeenCalledWith("alice", "build");
	expect(JSON.stringify(result)).not.toContain("PRIVATE");
	expect(result.steps).toHaveLength(RUN_STEPS_MAX);
	expect(result.steps[0]?.members).toHaveLength(RUN_REVIEWERS_MAX);
	expect(recorded).toHaveBeenCalledWith({ id: "build", applicationId: "job", company: "Grid" });
});

it.each([
	["Why did you pause?", "Why did you pause?"],
	["Can you use https://example.org/jobs?", "https://example.org/jobs"],
	["Please continue", "Please continue"],
	["No thanks", "No thanks"],
	["How do I resume this", "How do I resume this"],
	["The original message", "Invented words"],
	["Please do not use this posting", "this posting"],
])("refuses a question or ungrounded input from %s", async (userText, text) => {
	const result = await runTools({ ...input, userText }).resume_run?.execute?.({ text }, options);
	expect(result).toMatchObject({ resumed: false });
	expect(resumeRun).not.toHaveBeenCalled();
});
it("forwards the user's link with the conversation and run fixed by the server", async () => {
	const text = "https://example.org/jobs?id=5";
	await runTools({ ...input, userText: "Posting: " + text }).resume_run?.execute?.({ text }, options);
	expect(resumeRun).toHaveBeenCalledExactlyOnceWith("alice", "build", text, {
		applicationId: "job",
		threadId: "thread",
	});
});
