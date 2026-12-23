import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { RUN_REVIEWERS_MAX, RUN_STEPS_MAX } from "./limits";
import { reviewTools, runTools } from "./run-tools";

const { getRun, resumeRun, startInterviewReview } = vi.hoisted(() => ({
	getRun: vi.fn(),
	resumeRun: vi.fn(),
	startInterviewReview: vi.fn(),
}));
vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
vi.mock("../runs/service", () => ({ runsService: { getRun, resumeRun } }));
vi.mock("../interview-prep/start", () => ({ startInterviewReview }));
const latestBuild = {
	id: "build",
	attempts: 1,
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
		procedure: "resume-package",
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
	expect(recorded).toHaveBeenCalledWith({
		id: "build",
		applicationId: "job",
		company: "Grid",
		procedure: "resume-package",
	});
});

it("reads an AI search, which has no application", async () => {
	getRun.mockResolvedValueOnce({
		id: "search",
		procedure: "role-search",
		applicationId: null,
		display: { subject: null, failure: "The run could not finish." },
		steps: [],
	});
	const recorded = vi.fn();
	const read = runTools({ ...input, recordRun: recorded }).read_runs?.execute?.({ runId: "search" }, options);
	expect(await read).toMatchObject({ procedure: "role-search", failure: "The run could not finish." });
	expect(recorded).toHaveBeenCalledWith({
		id: "search",
		applicationId: null,
		company: null,
		procedure: "role-search",
	});
});

it("doesn't read an interview review as a build", async () => {
	getRun.mockResolvedValueOnce({ id: "review", procedure: "interview-prep", display: {}, steps: [] });
	const recorded = vi.fn();
	const read = runTools({ ...input, recordRun: recorded }).read_runs?.execute?.({ runId: "review" }, options);
	await expect(read).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(recorded).not.toHaveBeenCalled();
});

it.each([
	"Use the attached file",
	"I'm still looking for it",
	"Wait a minute",
	"Can you use https://example.org/jobs?",
	"https://localhost/job",
	"http://example.org/jobs",
	"https://example.org/a https://example.org/b",
	"x".repeat(119),
])("does not treat %s as a posting", async (userText) => {
	resumeRun.mockClear();
	const result = await runTools({ ...input, userText }).resume_run?.execute?.({}, options);
	expect(result).toMatchObject({ resumed: false, reason: expect.stringContaining("posting") });
	expect(resumeRun).not.toHaveBeenCalled();
});
it.each(["Who we are", "What you'll do", "Are you passionate about design?", "À propos de nous"])(
	"submits the full server-side paste opening with %s",
	async (heading) => {
		resumeRun.mockClear();
		const userText = (heading + "\nBuild accessible software. ".repeat(900)).slice(0, 20000);
		const tool = runTools({ ...input, userText }).resume_run;
		expect(await tool?.execute?.({}, options)).toMatchObject({ resumed: true });
		expect(resumeRun).toHaveBeenCalledWith("alice", "build", userText, expect.objectContaining({ attempts: 1 }));
	},
);
it("accepts a short label before one public link without taking text from the model", async () => {
	resumeRun.mockClear();
	const text = "https://example.org/jobs?id=5";
	const resume = runTools({ ...input, userText: "Emploi: " + text }).resume_run;
	expect(await resume?.execute?.({}, options)).toMatchObject({ resumed: true });
	expect(resumeRun).toHaveBeenCalledExactlyOnceWith("alice", "build", text, {
		applicationId: "job",
		threadId: "thread",
		attempts: 1,
	});
});

it("accepts exactly the minimum length of posting without reproducing it in tool input", async () => {
	const userText = "Design engineer for a team building accessible web applications. ".repeat(2).slice(0, 120);
	const resume = runTools({ ...input, userText }).resume_run;
	expect(await resume?.execute?.({}, options)).toMatchObject({ resumed: true });
	expect(resumeRun).toHaveBeenCalledWith("alice", "build", userText, expect.anything());
});

it("names the resume receipt for the paused attempt, including after another pause", async () => {
	const resume = runTools({
		...input,
		latestBuild: { ...latestBuild, attempts: 2 },
		userText: "https://example.org/jobs",
	}).resume_run;
	expect(await resume?.execute?.({}, options)).toMatchObject({
		resumed: true,
		runId: "build",
		reportId: "build:build:2:resume",
	});
});

describe("the resume review the user asks for", () => {
	const asked = {
		userId: "alice",
		applicationId: "job",
		threadId: "thread",
		userText: "Thanks!\nCan you review the resume\n I sent before Monday?",
		locale: "de-DE",
	};
	const ask = (request: string, input = asked) =>
		reviewTools(input).start_interview_review?.execute?.({ request }, options);
	beforeEach(() => {
		startInterviewReview.mockReset();
		startInterviewReview.mockResolvedValue({ id: "review" });
	});

	it("starts it on the words of the latest message, in the language the user reads", async () => {
		expect(await ask("review the resume I sent")).toEqual({ started: true, runId: "review" });
		expect(startInterviewReview).toHaveBeenCalledExactlyOnceWith({
			userId: "alice",
			applicationId: "job",
			locale: "de-DE",
		});
	});

	it("starts nothing on words the latest message doesn't have", async () => {
		const latest = { ...asked, userText: "What would a review tell me?" };
		expect(await ask("review the resume I sent", latest)).toEqual({
			started: false,
			reason: "The user didn't ask for this review in their latest message.",
		});
		expect(startInterviewReview).not.toHaveBeenCalled();
	});

	it.each([
		["no message was just sent", { userText: undefined }],
		["the message is empty", { userText: "" }],
		["the conversation is about no job", { applicationId: null }],
		["there is no conversation", { threadId: undefined }],
	])("isn't offered when %s", (_when, missing) => {
		expect(reviewTools({ ...asked, ...missing })).toEqual({});
	});

	it.each([
		[
			new ORPCError("PRECONDITION_FAILED", { message: "Add the interview first, then start the review." }),
			"Add the interview first, then start the review.",
		],
		[new ORPCError("CONFLICT"), "A review of this application is already under way."],
	])("says what is missing instead of failing the reply (%s)", async (error, reason) => {
		startInterviewReview.mockRejectedValue(error);
		expect(await ask("review the resume")).toEqual({ started: false, reason });
	});

	it("doesn't hide an unexpected failure", async () => {
		startInterviewReview.mockRejectedValue(new Error("made up"));
		await expect(ask("review the resume")).rejects.toThrow("made up");
	});
});
