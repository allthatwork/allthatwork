import z from "zod";
import { protectedProcedure } from "../../context";
import { agentThreadSchema, agentConversationSchema } from "../../dto/agent";
import { paginate, paginationShape } from "../../pagination";
import { THREAD_TEXT_MAX } from "./limits";
import { mapAgentEnvironmentError } from "./routing";
import { agentService } from "./service";

export const threadsRouter = {
	list: protectedProcedure
		.route({
			method: "GET",
			path: "/agent/threads",
			tags: ["Agent"],
			operationId: "listAgentThreads",
			summary: "List agent threads",
			description:
				"Every conversation, archived ones included, newest first. `query` keeps only those whose title or any message contains it, ignoring case.",
		})
		.use(mapAgentEnvironmentError)
		.output(z.array(agentThreadSchema))
		.input(
			z
				.object({
					...paginationShape,
					query: z
						.string()
						.trim()
						.min(1)
						.max(THREAD_TEXT_MAX)
						.optional()
						.describe("Words to find in a title or any message."),
				})
				.default({}),
		)
		.handler(async ({ context, input }) =>
			paginate(
				await agentService.threads.list({ userId: context.user.id, query: input.query }),
				input,
				context.resHeaders,
			),
		),

	start: protectedProcedure
		.route({
			method: "POST",
			path: "/agent/threads",
			tags: ["Agent"],
			operationId: "startAgentThread",
			summary: "Start a document, application or career conversation",
			description:
				"Starts an assistant conversation about one resume or cover letter, using the given tested provider or the default one. The assistant reads the document and proposes edits; it never changes the document itself. An application, a resume and a letter each have one live conversation: when it exists it is returned on its own model, and one without a model (its connection was deleted, or it was imported) takes the given provider or the default one.",
		})
		.input(
			z
				.object({
					resumeId: z.string().min(1).optional(),
					coverLetterId: z.string().min(1).optional(),
					aiProviderId: z.string().optional(),
					scope: z.enum(["document", "application", "career"]).default("document"),
					applicationId: z.string().min(1).optional(),
				})
				.refine(
					(input) =>
						input.scope === "document"
							? Boolean(input.resumeId) !== Boolean(input.coverLetterId) && !input.applicationId
							: !input.resumeId &&
								!input.coverLetterId &&
								(input.scope === "application") === Boolean(input.applicationId),
					{
						message: "Choose one document, one application, or general career context.",
					},
				),
		)
		.use(mapAgentEnvironmentError)
		.output(agentThreadSchema)
		.handler(({ context, input }) => agentService.threads.start({ userId: context.user.id, ...input })),

	get: protectedProcedure
		.route({
			method: "GET",
			path: "/agent/threads/{id}",
			tags: ["Agent"],
			operationId: "getAgentThread",
			summary: "Get agent thread",
		})
		.input(z.object({ id: z.string() }))
		.use(mapAgentEnvironmentError)
		.output(agentConversationSchema)
		.handler(({ context, input }) => agentService.threads.get({ id: input.id, userId: context.user.id })),

	update: protectedProcedure
		.route({
			method: "PATCH",
			path: "/agent/threads/{id}",
			tags: ["Agent"],
			operationId: "updateAgentThread",
			summary: "Switch a conversation's model, rename it, archive it, or move it to a copy",
			description:
				"`workingResumeId` moves a resume conversation once, from the resume it started on to a copy of it: another of your resumes, not in Trash, with the same content and no live conversation of its own. Its edits are then accepted on the copy and the original stays unchanged. `archived: true` stops any reply and makes the conversation read-only; its pending edits can still be accepted or rejected. `archived: false` brings it back, unless its application, resume or letter has another live conversation.",
		})
		.input(
			z
				.object({
					id: z.string(),
					aiProviderId: z.string().min(1).optional(),
					title: z.string().trim().min(1).max(THREAD_TEXT_MAX).optional(),
					workingResumeId: z.string().min(1).optional(),
					archived: z.boolean().optional(),
				})
				.refine((input) => input.aiProviderId || input.title || input.workingResumeId || input.archived !== undefined, {
					message: "Give a model, a title, a copy to work on, or archive or unarchive it.",
				}),
		)
		.use(mapAgentEnvironmentError)
		.output(agentThreadSchema)
		.handler(({ context, input }) => agentService.threads.update({ ...input, userId: context.user.id })),

	delete: protectedProcedure
		.route({
			method: "DELETE",
			path: "/agent/threads/{id}",
			tags: ["Agent"],
			operationId: "deleteAgentThread",
			summary: "Delete agent thread",
		})
		.input(z.object({ id: z.string() }))
		.output(z.void())
		.use(mapAgentEnvironmentError)
		.handler(({ context, input }) => agentService.threads.delete({ id: input.id, userId: context.user.id })),
};
