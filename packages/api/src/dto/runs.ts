import z from "zod";
import {
	RUN_FAILURE_CODES,
	RUN_NOTE_CODES,
	RUN_STATUSES,
	RUN_STEP_STATUSES,
	runConnectionSchema,
	runFailureValuesSchema,
	runSummarySchema,
} from "@reactive-resume/schema/runs";

const runId = z.string().min(1).describe("The run's ID.");

const runPauseSchema = z
	.discriminatedUnion("kind", [
		z.object({
			kind: z.literal("needs-input"),
			needs: z.string().describe("What the step needs from the user before it can go on."),
			step: z.string(),
		}),
		z.object({
			kind: z.literal("provider-limit"),
			until: z.string().describe("When the AI provider's limit ends; the run goes on by itself after it."),
			step: z.string(),
		}),
	])
	.describe("Why the run waits, and the step it waits at.");

const runUsageSchema = z
	.object({
		inputTokens: z.number().optional(),
		outputTokens: z.number().optional(),
		totalTokens: z.number().optional(),
	})
	.describe("What the step's model calls used.");

const runSchema = z.object({
	id: z.string(),
	applicationId: z.string().nullable().describe("The job the run works on; null for a run that has none."),
	procedure: z
		.string()
		.describe(
			"The procedure the run follows: `resume-package` builds a resume for the job, `interview-prep` reviews the sent resume before an interview, `role-search` checks the new roles with AI.",
		),
	status: z
		.enum(RUN_STATUSES)
		.describe(
			"`queued`, `running` and `paused` are active; `completed`, `failed` and `canceled` are finished. A job's build run sets the job's build status to match: building while active, built, failed, or not queued when canceled.",
		),
	pauseReason: runPauseSchema.nullable(),
	error: z.string().nullable().describe("Why the run failed, from the step it failed at."),
	attempts: z.number().int().describe("How many times a worker has taken the run."),
	createdAt: z.date(),
	updatedAt: z.date(),
});

// The display projection is safe for the run view and reports. Keep the original fields for API clients.
export const runDisplay = z.object({
	subject: z.object({ company: z.string(), role: z.string() }).nullable(),
	startedAt: z.date().nullable().describe("Earliest recorded step start. A retry replaces that step's timestamps."),
	finishedAt: z.date().nullable().describe("When the run last entered a terminal state."),
	durationMs: z
		.number()
		.nullable()
		.describe("Elapsed wall time since the earliest recorded step start, including waits."),
	stoppedAt: z.number().int().nullable().describe("Zero-based position of the paused or failed step, when known."),
	kept: z.array(z.number().int()).describe("Zero-based positions of steps with current results."),
	failure: z.string().nullable(),
	failureCode: z
		.enum(RUN_FAILURE_CODES)
		.nullable()
		.describe("Which failure `failure` says, for showing it in another language; null unless the run failed."),
	failureValues: runFailureValuesSchema
		.nullable()
		.describe("The numbers and fixed words in `failure`; null when it has none."),
	retryable: z
		.boolean()
		.optional()
		.describe(
			"False on a failed AI search that needs a new search instead: a newer one ran, or its connection changed.",
		),
	pause: z
		.discriminatedUnion("kind", [
			z.object({ kind: z.literal("needs-input"), posting: z.boolean(), explanation: z.string() }),
			z.object({ kind: z.literal("provider-limit"), provider: z.string().nullable(), until: z.date().nullable() }),
		])
		.nullable(),
	switch: z
		.discriminatedUnion("role", [
			z.object({ role: z.literal("writer"), current: runConnectionSchema }),
			z.object({
				role: z.literal("reviewer"),
				letters: z
					.array(z.object({ letter: z.string(), current: runConnectionSchema }))
					.describe("The reviewers without an answer, and the connection each uses now."),
				usedModels: z
					.array(z.string())
					.describe(
						"The models that wrote the resume or already reviewed it. A review by one of them doesn't count as independent.",
					),
			}),
		])
		.nullable()
		.describe(
			"Which role can take another model where the run stopped, through `model` of resume or retry. Null unless a resume build failed, or waits for a provider's limit, at a step that asks a writer or reviewers.",
		),
	leftOpen: z
		.array(
			z.object({
				letter: z.string(),
				verdict: z.enum(["no", "maybe"]),
				reason: z.string().nullable().describe("In the reviewer's own words. Null when it gave none."),
			}),
		)
		.optional()
		.describe(
			"On a finished resume build: the reviewers of its last round who answered no or maybe, each with the reason it gave.",
		),
	delivered: z
		.object({ resumeId: z.string().nullable(), targetingNote: z.boolean() })
		.describe("Still available on this application. Drafted form answers are on the job's Apply tab."),
});

export const runMemberSchema = z.object({
	letter: z.string(),
	status: z
		.enum(["ran", "failed", "limited", "reading"])
		.describe("`reading` is a reviewer of an interview review that is working right now."),
	score: z.number().nullable(),
	verdict: z.enum(["yes", "no", "maybe"]).nullable(),
	model: z.string().nullable(),
	note: z.string().nullable(),
	noteCode: z.enum(RUN_NOTE_CODES).nullable().describe("Which note `note` is, for showing it in another language."),
});

const runStepSchema = z.object({
	display: z.object({
		label: z.string(),
		summary: z.string().nullable(),
		summaryCode: runSummarySchema
			.nullable()
			.describe("What `summary` says, as a code and its values, for showing it in another language."),
		model: z.string().nullable(),
		durationMs: z.number().nullable().describe("Time of the recorded attempt, when known."),
		members: z.array(runMemberSchema),
	}),
	key: z.string(),
	position: z.number().int(),
	status: z.enum(RUN_STEP_STATUSES),
	attempts: z.number().int().describe("Tries of this step since it last finished or was retried."),
	pauseReason: runPauseSchema.nullable(),
	output: z.unknown().describe("The step's saved output while the step is done; null otherwise."),
	model: z.string().nullable(),
	usage: runUsageSchema.nullable(),
	error: z.string().nullable(),
	startedAt: z.date().nullable(),
	finishedAt: z.date().nullable(),
});

const runModelFields = {
	connectionId: z.string().min(1).describe("One of your AI connections that is on and tested."),
	attempts: z.number().int().describe("The run's `attempts` as you last read it; refused when the run changed since."),
};
const runModelSchema = z
	.discriminatedUnion("role", [
		z.object({ role: z.literal("writer"), ...runModelFields }),
		z.object({
			role: z.literal("reviewer"),
			letter: z.string().min(1).describe("The reviewer to switch, one of the letters in `display.switch`."),
			...runModelFields,
		}),
	])
	.describe(
		"Continue on another connection, for this run only: the writer or the reviewer named in `display.switch`. It holds until the run ends; your AI settings and finished steps stay as they are.",
	);
export type RunModel = z.infer<typeof runModelSchema>;

export const runsDto = {
	get: {
		input: z.object({ id: runId }),
		output: runSchema.extend({
			display: runDisplay,
			steps: z.array(runStepSchema).describe("The run's steps in the procedure's order."),
		}),
	},
	forApplication: {
		input: z.object({ applicationId: z.string().min(1).describe("The job's application ID.") }),
		output: z.array(runSchema).describe("The job's runs of every procedure, newest first, without their steps."),
	},
	resume: {
		input: z.object({
			id: runId,
			input: z
				.unknown()
				.optional()
				.describe(
					"For a posting pause, supply the posting text or one public HTTPS link as a string. Omit after saving the posting on the job or for a provider limit.",
				),
			model: runModelSchema.optional(),
		}),
		output: z.void(),
	},
	retry: { input: z.object({ id: runId, model: runModelSchema.optional() }), output: z.void() },
	cancel: { input: z.object({ id: runId }), output: z.void() },
};
