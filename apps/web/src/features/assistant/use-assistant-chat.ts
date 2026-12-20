import type { MessageContext } from "./chat";
import type { DocumentRef } from "./subject";
import type { AgentUIMessage } from "@reactive-resume/ai/tools/agent-tool-contracts";
import type { ChatTransport, UIMessage } from "ai";
import { useChat } from "@ai-sdk/react";
import { ORPCError, eventIteratorToUnproxiedDataStream } from "@orpc/client";
import { useQueryClient } from "@tanstack/react-query";
import {
	lastAssistantMessageIsCompleteWithApprovalResponses,
	lastAssistantMessageIsCompleteWithToolCalls,
	parseJsonEventStream,
	uiMessageChunkSchema,
} from "ai";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { agentMessageMetadataSchema } from "@reactive-resume/ai/tools/agent-tool-contracts";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { orpc, streamClient } from "@/libs/orpc/client";

// Apart from chat.ts so pages that only list conversations don't load the AI SDK.

function parseSse(stream: ReadableStream<string>) {
	return parseJsonEventStream({
		stream: stream.pipeThrough(new TextEncoderStream()),
		schema: uiMessageChunkSchema,
	}).pipeThrough(
		new TransformStream({
			transform(chunk, controller) {
				if (!chunk.success) {
					console.warn("[assistant] dropping malformed SSE frame", chunk.error);
					return;
				}
				controller.enqueue(chunk.value);
			},
		}),
	);
}

const attachmentIdsOf = (body: object | undefined) =>
	body && "attachmentIds" in body && Array.isArray(body.attachmentIds)
		? body.attachmentIds.filter((id): id is string => typeof id === "string")
		: undefined;

type UseAssistantChatInput = {
	threadId: string;
	initialMessages: UIMessage[];
	/** A reply was streaming when the conversation opened: pick it up again (needs Redis on the server). */
	resume: boolean;
	/** Read when a message is sent, so the chips always apply to the next message. */
	context: MessageContext;
	expectedProviderId?: string | undefined;
	expectedDocument?: DocumentRef;
	onDestinationConflict?: ((text: string) => void) | undefined;
	onFinish: () => void;
};

/**
 * The conversation's chat: messages stream in over oRPC, answers to the assistant's questions continue the reply,
 * and only the newest message is sent (the server keeps the transcript).
 */
export function useAssistantChat({
	threadId,
	initialMessages,
	resume,
	context,
	expectedProviderId,
	expectedDocument,
	onDestinationConflict,
	onFinish,
}: UseAssistantChatInput) {
	const queryClient = useQueryClient();
	const [generation] = useState(getAccountGeneration);
	const refreshWebAccess = () => {
		if (generation === getAccountGeneration())
			void queryClient.invalidateQueries({ queryKey: orpc.webAccess.status.key() });
	};
	const sendRef = useRef({ context, expectedProviderId, expectedDocument, onDestinationConflict });
	const [resuming, setResuming] = useState(resume);
	const resumeRequest = useRef(0);
	useLayoutEffect(() => {
		sendRef.current = { context, expectedProviderId, expectedDocument, onDestinationConflict };
	});

	const transport = useMemo<ChatTransport<AgentUIMessage>>(
		() => ({
			async sendMessages(options) {
				const message = options.messages.at(-1);
				if (!message) throw new Error("No message to send.");
				const attachmentIds = attachmentIdsOf(options.body);
				const { context, expectedProviderId, expectedDocument, onDestinationConflict } = sendRef.current;
				try {
					const response = await streamClient.agent.messages.send(
						{
							threadId,
							message,
							context,
							...(expectedProviderId ? { expectedProviderId } : {}),
							...(expectedDocument ? { expectedDocument } : {}),
							...(attachmentIds ? { attachmentIds } : {}),
						},
						options.abortSignal ? { signal: options.abortSignal } : {},
					);
					return parseSse(eventIteratorToUnproxiedDataStream(response));
				} catch (error) {
					if (
						generation === getAccountGeneration() &&
						message.role === "user" &&
						error instanceof ORPCError &&
						error.code === "CONFLICT" &&
						(error.data?.reason === "provider-changed" || error.data?.reason === "document-changed")
					) {
						onDestinationConflict?.(
							message.parts
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join(""),
						);
					}
					throw error;
				}
			},
			async reconnectToStream({ abortSignal }) {
				// The SDK takes over the busy state once this RPC returns; only the latest request can unlock it.
				const request = ++resumeRequest.current;
				setResuming(true);
				try {
					return parseSse(
						eventIteratorToUnproxiedDataStream(
							await streamClient.agent.messages.resume({ threadId }, abortSignal ? { signal: abortSignal } : {}),
						),
					);
				} finally {
					if (request === resumeRequest.current) setResuming(false);
				}
			},
		}),
		[threadId, generation],
	);

	return {
		...useChat<AgentUIMessage>({
			id: threadId,
			messages: initialMessages as AgentUIMessage[],
			resume,
			transport,
			throttle: 50,
			messageMetadataSchema: agentMessageMetadataSchema,
			sendAutomaticallyWhen: (input) => {
				if (lastAssistantMessageIsCompleteWithApprovalResponses(input)) return true;
				if (!lastAssistantMessageIsCompleteWithToolCalls(input)) return false;
				// Only question answers come from the browser. A server tool like resume_run can finish
				// the last step with its own confirmation, which the SDK would otherwise send back.
				const parts = input.messages.at(-1)?.parts ?? [];
				const step = parts.slice(parts.findLastIndex((part) => part.type === "step-start") + 1);
				return step.some((part) => part.type === "tool-ask_user_question" && part.state === "output-available");
			},
			onFinish: () => {
				refreshWebAccess();
				onFinish();
			},
			onError: refreshWebAccess,
		}),
		resuming,
	};
}
