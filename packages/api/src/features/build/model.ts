import type { StepResult } from "../runs/procedure";
import type { BuildConnection, RunWriters } from "@reactive-resume/ai/build-models";
import type { AiTask } from "@reactive-resume/ai/task-models";
import type { AiAction } from "@reactive-resume/schema/ai-usage";
import type { RunUsage } from "@reactive-resume/schema/runs";
import type { FilePart, TextPart } from "ai";
import { ORPCError } from "@orpc/client";
import { APICallError, generateText, RetryError, UnsupportedFunctionalityError } from "ai";
import z from "zod";
import { safetySystemPrompt } from "@reactive-resume/ai/prompts";
import { aiModelForTask } from "@reactive-resume/ai/task-models";
import { secondsToMs } from "@reactive-resume/utils/time";
import { serverProviderId } from "../ai-providers/identity";
import { aiProvidersService } from "../ai-providers/service";
import { budgetErrorIn, usedUpBudget } from "../ai/budget";
import { parseJsonReply } from "../ai/generate-json";
import { sdkCallSettings } from "../ai/request-limits";
import { getModel } from "../ai/service";
import { tolerant } from "../ai/tolerant";
import { createAiUsage } from "../ai/usage";
import { careerService } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { CALL_TIMEOUT_PREFIX, CONNECTION_UNAVAILABLE, RetryBuildError } from "./errors";
import {
	IMAGE_REFUSAL_STATUSES,
	PROVIDER_LIMIT_STATUSES,
	PROVIDER_LIMIT_WAIT_MS,
	WRITER_TRANSIENT_RETRIES,
} from "./limits";

/**
 * The provider said the connection is at its limit (402 or 429), or the account's budget on the server's connection is
 * used up (`cause` is then that error); it may be called again from `until`.
 */
export class ProviderLimited extends Error {
	constructor(
		readonly until: Date,
		options?: ErrorOptions,
	) {
		super("The AI provider is at its limit.", options);
	}
}

/** One model call ran past the AI limit `buildCallTimeoutSeconds`. */
export class CallTimedOut extends RetryBuildError {
	constructor(seconds: number) {
		super(
			`${CALL_TIMEOUT_PREFIX}${seconds}-second time limit for a build step. Raise it in Settings → AI → AI limits.`,
		);
	}
}

export type ModelCall = {
	userId: string;
	/** The step's instructions, after the safety rules. Left out, the call has no system prompt at all (a reviewer). */
	system?: string;
	/** Text, and page images as image files when the step sends them. */
	content: (TextPart | FilePart)[];
	/** The same content as text only, when `content` holds page images: sent once if the connection refuses them. */
	withoutImages?: ModelCall["content"] | undefined;
	signal: AbortSignal;
	/** What the call is for, when it isn't a resume build's. */
	kind?: CallKind | undefined;
};

/** What the call is recorded as in AI usage. */
type CallKind = { action: AiAction };

/** `callModel` also takes the connection's model for a task and the caller's own limits; each left out is the build's. */
type ModelCallKind = CallKind & {
	task?: AiTask | undefined;
	timeoutSeconds?: number | undefined;
	/** Null sends no limit, as in the AI limits. */
	maxOutputTokens?: number | null | undefined;
};

export type ModelReply = {
	text: string;
	usage: RunUsage;
	/** The connection as it was called, with the model it's set to. */
	connection: BuildConnection;
	/** The model the response names, which a router or an alias can make differ from the connection's. */
	answeredModel: string;
	/** The AI request's operation id, which a resume written from the reply records as its source. */
	operationId: string;
	/** Whether this reply came from the call with the page images. Left out when there were none to send. */
	seenImages?: boolean;
};

export const addUsage = (a: RunUsage, b: RunUsage): RunUsage =>
	Object.fromEntries(
		(["inputTokens", "outputTokens", "totalTokens"] as const)
			.filter((key) => a[key] !== undefined || b[key] !== undefined)
			.map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]),
	);

const providerError = (error: unknown) => (RetryError.isInstance(error) ? error.lastError : error);

/**
 * From a `Retry-After` header (seconds or a date), else `PROVIDER_LIMIT_WAIT_MS` from now. A header of zero or in the
 * past counts as none, so a provider that keeps answering 429 with 0 can't make a run call it again in a loop.
 */
export function limitedUntil(error: APICallError, now = Date.now()) {
	const header = error.responseHeaders?.["retry-after"]?.trim();
	const at = header ? (/^\d+$/.test(header) ? now + secondsToMs(Number(header)) : Date.parse(header)) : Number.NaN;
	return new Date(at > now ? at : now + PROVIDER_LIMIT_WAIT_MS);
}

/** Whether a call with images failed because the connection doesn't take them, as far as its status tells. */
function refusesImages(error: unknown) {
	const cause = providerError(error);
	if (UnsupportedFunctionalityError.isInstance(cause)) return true;
	const status = APICallError.isInstance(cause) ? (cause.statusCode ?? 0) : 0;
	const { client, server } = IMAGE_REFUSAL_STATUSES;
	return server.includes(status) || (status >= client.first && status <= client.last && !client.never.includes(status));
}

/**
 * One call to one connection. Without a `kind` it is a resume build's: recorded under "resume-build", on the
 * connection's own model, within the build's limits. Throws `ProviderLimited` on 402, 429 and a used-up budget. A
 * connection that refuses the page images is asked once more with `withoutImages`, under a time limit of its own.
 */
export async function callModel({
	kind,
	...input
}: ModelCall & { connectionId: string; kind?: ModelCallKind | undefined }): Promise<ModelReply> {
	const [provider, limits] = await Promise.all([
		aiProvidersService.getRunnableById({ id: input.connectionId, userId: input.userId }),
		careerService.aiLimits(input.userId),
	]);
	const usage = createAiUsage(input.userId, kind?.action ?? "resume-build", provider);
	const modelId = kind?.task ? aiModelForTask(provider, kind.task) : provider.model;
	const timeoutSeconds = kind?.timeoutSeconds ?? limits.buildCallTimeoutSeconds;
	const model = getModel({
		usage,
		provider: provider.provider,
		model: modelId,
		apiKey: provider.apiKey,
		...(provider.baseURL ? { baseURL: provider.baseURL } : {}),
		reasoning: provider.reasoning,
		contextTokens: provider.contextTokens,
	});
	const send = async (content: ModelCall["content"]): Promise<ModelReply> => {
		const deadline = AbortSignal.timeout(secondsToMs(timeoutSeconds));
		try {
			const result = await generateText({
				model,
				// No SDK retries: `callWriter` decides what a failure means (wait, fall back or try once more).
				...sdkCallSettings({
					signal: AbortSignal.any([input.signal, deadline]),
					maxRetries: 0,
					maxOutputTokens: kind?.maxOutputTokens === undefined ? limits.buildOutputTokens : kind.maxOutputTokens,
				}),
				...(input.system === undefined ? {} : { system: `${safetySystemPrompt}\n\n${input.system}` }),
				messages: [{ role: "user", content }],
			});
			const { inputTokens, outputTokens, totalTokens } = result.usage;
			return {
				text: result.text,
				usage: Object.fromEntries(
					Object.entries({ inputTokens, outputTokens, totalTokens }).filter(([, tokens]) => tokens !== undefined),
				),
				connection: { id: provider.id, label: provider.label, model: modelId },
				answeredModel: result.response.modelId || modelId,
				operationId: usage.operationId,
			};
		} catch (error) {
			const refused = budgetErrorIn(error);
			if (refused) throw new ProviderLimited(new Date(refused.data.resetAt), { cause: refused });
			const cause = providerError(error);
			if (APICallError.isInstance(cause) && PROVIDER_LIMIT_STATUSES.includes(cause.statusCode ?? 0))
				throw new ProviderLimited(limitedUntil(cause));
			if (deadline.aborted && !input.signal.aborted) throw new CallTimedOut(timeoutSeconds);
			throw error;
		}
	};
	if (!input.withoutImages) return send(input.content);
	try {
		return { ...(await send(input.content)), seenImages: true };
	} catch (error) {
		if (input.signal.aborted || !refusesImages(error)) throw error;
		return { ...(await send(input.withoutImages)), seenImages: false };
	}
}

/** A reply read as JSON the way `generateJson` reads one, with over-long fields cut to fit (`tolerant`). */
export const callJson = <T extends z.ZodType>(schema: T, text: string): z.infer<T> =>
	parseJsonReply(text, tolerant(schema));

/** Who wrote a step's text: the connection and the model it answered as, and each writer passed over and why. */
export type WrittenBy = {
	connection: BuildConnection;
	model: string;
	fellBackFrom: { connection: BuildConnection; reason: "provider-limit"; until: string }[];
};

/** The pause `providerLimit` makes: the step returns it as it is. */
type Paused = Extract<StepResult, { pause: unknown }>;

const limitedConnections = z.object({
	limited: z.array(z.object({ connection: z.object({ id: z.string() }), until: z.iso.datetime() })),
});

/** The budget error behind a pause that can't end before the server's connection may be used again, or null. */
export async function budgetWaitedFor(userId: string, { pause }: Paused) {
	if (pause.kind !== "provider-limit") return null;
	const limited = limitedConnections.safeParse(pause.detail).data?.limited ?? [];
	const server = limited.find(({ connection }) => connection.id === serverProviderId(userId));
	return server && Date.parse(server.until) <= pause.until.getTime() ? await usedUpBudget(userId) : null;
}

/** Whether the same call may work when it is made again: a timeout, a lost connection or a 5xx. */
export const transient = (error: unknown) => {
	const cause = providerError(error);
	return error instanceof CallTimedOut || (APICallError.isInstance(cause) && cause.isRetryable);
};

/** The connection was removed, turned off or lost its test: `getRunnableById` refused it before any call. */
const connectionGone = (error: unknown) =>
	error instanceof ORPCError && (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST");

/**
 * The writer's reply, or the next writer's when it is at its limit, as Dorel's `claude_step.py` does. Only a provider
 * limit moves on; a transient failure is tried again on the same writer and anything else ends the call. When every
 * writer is limited, the pause until the soonest of them may go on, for the step to return. A writer the user chose for
 * the run that can't be used any more fails the step: the run never goes back to the old one on its own.
 */
export async function callWriter(
	input: ModelCall & { lineup: RunWriters },
): Promise<(ModelReply & { writtenBy: WrittenBy }) | Paused> {
	const fellBackFrom: WrittenBy["fellBackFrom"] = [];
	for (const connection of [input.lineup.writer, ...input.lineup.fallbacks]) {
		for (let retry = 0; ; retry++) {
			try {
				const reply = await callModel({ ...input, connectionId: connection.id });
				return { ...reply, writtenBy: { connection: reply.connection, model: reply.answeredModel, fellBackFrom } };
			} catch (error) {
				if (error instanceof ProviderLimited) {
					fellBackFrom.push({ connection, reason: "provider-limit", until: error.until.toISOString() });
					break;
				}
				if (input.lineup.chosen && connectionGone(error)) {
					if (connection === input.lineup.writer) throw new StepFailed(CONNECTION_UNAVAILABLE);
					// Its being gone may be why the user switched: the next one is asked, or the run waits for the limited ones.
					break;
				}
				if (input.signal.aborted || retry >= WRITER_TRANSIENT_RETRIES || !transient(error)) throw error;
			}
		}
	}
	const until = new Date(Math.min(...fellBackFrom.map((entry) => Date.parse(entry.until))));
	// The writers tried and why, as `writtenBy` would have listed them. The runner saves them with the pause, as the
	// step's and the run's `pause_reason.detail.limited`, where the build's note and its screen read who was limited.
	return { pause: { kind: "provider-limit", until, detail: { limited: fellBackFrom } } };
}
