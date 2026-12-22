import { protectedProcedure } from "../../context";
import { runsDto } from "../../dto/runs";
import { aiRequestRateLimit } from "../../middleware/rate-limit";
import { runnableProcedures } from "./resume-build";
import { runsService } from "./service";

/**
 * Runs of a procedure the server works step by step, such as a job's resume build. Every procedure reads or changes
 * only the caller's own runs; a run of another account is NOT_FOUND. The built-in assistant and outside agents (MCP)
 * use these same procedures.
 */
export const runsRouter = {
	get: protectedProcedure
		.route({
			method: "GET",
			path: "/runs/{id}",
			tags: ["Runs"],
			operationId: "getRun",
			summary: "Get a run",
			description:
				"Returns one of your runs with its steps in order. Use the run and step display fields for presentation. Only finished steps show output.",
		})
		.input(runsDto.get.input)
		.output(runsDto.get.output)
		.handler(({ context, input }) => runsService.getRun(context.user.id, input.id)),
	forApplication: protectedProcedure
		.route({
			method: "GET",
			path: "/applications/{applicationId}/runs",
			tags: ["Runs"],
			operationId: "listApplicationRuns",
			summary: "List a job's runs",
			description:
				"Returns the runs of one of your jobs, newest first, without their steps: resume builds and interview reviews, told apart by `procedure`. Read one with getRun.",
		})
		.input(runsDto.forApplication.input)
		.output(runsDto.forApplication.output)
		.handler(({ context, input }) => runsService.forApplication(context.user.id, input.applicationId)),
	resume: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/runs/{id}/resume",
			tags: ["Runs"],
			operationId: "resumeRun",
			summary: "Resume a paused run",
			description:
				"Continues a paused run at the step it waits at, giving that step `input` when it asked for something. For a missing posting, supply text or one public HTTPS link as a string, or omit input after saving it on the application. A run waiting on a provider limit goes on by itself once the limit ends; resuming it early tries the step now. At that limit, `model` switches the writer or a reviewer to another of your connections, for this run only, and continues at once.",
		})
		.input(runsDto.resume.input)
		.output(runsDto.resume.output)
		.handler(({ context, input }) =>
			runsService.resumeRun(context.user.id, input.id, input.input, undefined, input.model),
		),
	retry: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/runs/{id}/retry",
			tags: ["Runs"],
			operationId: "retryRun",
			summary: "Retry a failed run",
			description:
				"Continues a failed run at the step it failed at; finished steps keep their output. A job's build run can be retried only while the job still reads failed; otherwise queue the job for a build. When the step failed on its AI connection, `model` switches the writer or a reviewer to another of your connections, for this run only.",
		})
		.input(runsDto.retry.input)
		.output(runsDto.retry.output)
		.handler(({ context, input }) =>
			runsService.retryRun(context.user.id, input.id, runnableProcedures(), input.model),
		),
	cancel: protectedProcedure
		.route({
			method: "POST",
			path: "/runs/{id}/cancel",
			tags: ["Runs"],
			operationId: "cancelRun",
			summary: "Cancel a run",
			description:
				"Stops an active run; a step still working saves nothing more. Canceling a job's build run leaves the job not queued.",
		})
		.input(runsDto.cancel.input)
		.output(runsDto.cancel.output)
		.handler(({ context, input }) => runsService.cancelRun(context.user.id, input.id)),
};
