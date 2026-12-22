import type { AiLimits } from "@reactive-resume/schema/career";
import { ORPCError } from "@orpc/client";
import { secondsToMs } from "@reactive-resume/utils/time";

export type ModelCallOptions = {
	signal?: AbortSignal | undefined;
	/** Retries after a failed call; the AI SDK's own default (2) when left out. */
	maxRetries?: number | undefined;
	/** The longest answer; null or left out sends no limit, so the provider's default applies. */
	maxOutputTokens?: number | null | undefined;
};

export const modelCallOptions = (limits: Pick<AiLimits, "modelRetries" | "jsonOutputTokens">): ModelCallOptions => ({
	maxRetries: limits.modelRetries,
	maxOutputTokens: limits.jsonOutputTokens,
});

export const sdkCallSettings = (options: ModelCallOptions = {}) => ({
	...(options.signal ? { abortSignal: options.signal } : {}),
	...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
	...(typeof options.maxOutputTokens === "number" ? { maxOutputTokens: options.maxOutputTokens } : {}),
});

export function actionDeadline(limits: Pick<AiLimits, "actionTimeoutSeconds">, signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(secondsToMs(limits.actionTimeoutSeconds));
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Whether a time limit aborted the signal; a user's stop aborts with an AbortError instead. */
export const isTimeLimit = (signal: AbortSignal) =>
	signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";

export const requestTimeoutError = (seconds: number) =>
	new ORPCError("GATEWAY_TIMEOUT", {
		message: `The AI didn't finish within the ${seconds}-second time limit. Raise "Time limit for other AI requests" in Settings → AI & developer → AI limits, or set a lower reasoning effort on the AI connection.`,
	});

export async function withRequestLimits<T>(
	limits: Pick<AiLimits, "requestTimeoutSeconds" | "modelRetries" | "jsonOutputTokens">,
	run: (options: ModelCallOptions & { signal: AbortSignal }) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const timeout = AbortSignal.timeout(secondsToMs(limits.requestTimeoutSeconds));
	const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
	try {
		return await run({ ...modelCallOptions(limits), signal: combined });
	} catch (error) {
		if (timeout.aborted && !signal?.aborted) throw requestTimeoutError(limits.requestTimeoutSeconds);
		throw error;
	}
}
