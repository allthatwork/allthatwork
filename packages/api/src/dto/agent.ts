import type { UIMessage } from "ai";
import z from "zod";
import { runDisplay, runsDto } from "./runs";

// AI SDK message parts are an extensible protocol (including dynamic tools and provider metadata).
// Preserve their fields while documenting the stable envelope.
export const uiMessageSchema = z.object({
	id: z.string(),
	role: z.enum(["system", "user", "assistant"]),
	parts: z.array(z.looseObject({ type: z.string() })),
	metadata: z.unknown().optional(),
}) as z.ZodType<UIMessage>;

export const agentThreadSchema = z.object({
	id: z.string(),
	title: z.string(),
	/** Opening-message preview in history; older servers and non-list responses may omit it. */
	firstMessage: z.string().nullable().optional(),
	/** User and assistant messages, in list rows; older servers and non-list responses may omit it. */
	messageCount: z.number().optional(),
	/** A Prepare resume review, which has a conversation of its own each time; older servers omit it. */
	review: z.boolean().optional(),
	/** `role-search` for the conversation the assistant reports AI searches in; older servers omit it. */
	procedure: z.string().nullable().optional(),
	status: z.string(),
	scope: z.enum(["document", "application", "career"]),
	applicationId: z.string().nullable(),
	sourceResumeId: z.string().nullable(),
	workingResumeId: z.string().nullable(),
	coverLetterId: z.string().nullable(),
	aiProviderId: z.string().nullable(),
	resumeName: z.string().nullable(),
	coverLetterName: z.string().nullable(),
	providerLabel: z.string().nullable(),
	editsProposed: z.number(),
	editsAccepted: z.number(),
	activeRunId: z.string().nullable(),
	lastMessageAt: z.date(),
	lastReadAt: z.date().nullable().optional(),
	archivedAt: z.date().nullable(),
	deletedAt: z.date().nullable(),
	createdAt: z.date(),
	updatedAt: z.date(),
});
const conversationRunSchema = runsDto.forApplication.output.element
	.pick({ id: true, procedure: true, status: true })
	.extend({
		pause: runDisplay.shape.pause,
		stoppedAt: runDisplay.shape.stoppedAt,
		step: z.string().nullable().describe("Display name of the stopped step, when known."),
		stepKey: z.string().nullable().describe("The stopped step's key, when known."),
		failureCode: runDisplay.shape.failureCode,
		failureValues: runDisplay.shape.failureValues,
		scores: z.array(z.number()).describe("The last review round's scores in percent, in order, once a build is done."),
		summary: z
			.string()
			.describe("A one-line description of the latest package build, or of the AI search that stopped."),
	});
export const threadListRowSchema = agentThreadSchema.extend({
	unread: z.boolean(),
	run: conversationRunSchema.nullable(),
});
export const threadAttentionSchema = z.object({
	unread: z.number().int(),
	total: z.number().int().describe("Number of builds, and the AI search, needing the user across all pages."),
	runs: z.array(
		z.object({
			applicationId: z
				.string()
				.nullable()
				.describe("The build's application; null for a failed AI search, whose company and role are empty."),
			threadId: z.string().nullable(),
			company: z.string(),
			role: z.string(),
			run: conversationRunSchema,
		}),
	),
});
export const agentAttachmentSchema = z.object({
	id: z.string(),
	threadId: z.string(),
	messageId: z.string().nullable(),
	filename: z.string(),
	mediaType: z.string(),
	size: z.number(),
	storagePath: z.string().optional(),
	createdAt: z.date(),
});
export const agentConversationSchema = z.object({
	thread: agentThreadSchema,
	messages: z.array(uiMessageSchema),
	attachments: z.array(agentAttachmentSchema),
	document: z
		.object({ kind: z.enum(["resume", "letter"]), id: z.string(), name: z.string(), locked: z.boolean() })
		.nullable(),
	isReadOnly: z.boolean(),
	/** Messages no longer sent to the AI because Knowledge changed after they were written. */
	history: z.object({ cutoffAt: z.date().nullable(), withheld: z.array(z.string()) }).optional(),
	/** Replies that ended before they finished: stopped, timed out, failed or cut off by a restart. */
	interrupted: z.array(z.string()).optional(),
});
