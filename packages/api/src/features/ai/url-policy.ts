import type { AIProvider } from "@reactive-resume/ai/types";
import { isAIProviderBaseURL } from "@reactive-resume/ai/defaults";
import { AI_PROVIDER_DEFAULT_BASE_URLS } from "@reactive-resume/ai/types";
import { env } from "@reactive-resume/env/server";
import {
	fetchPatiently,
	fetchPublic,
	isPrivateOrLoopbackHost,
	parseUrl,
} from "@reactive-resume/utils/url-security.node";

type ResolveAiBaseUrlInput = {
	provider: AIProvider;
	baseURL?: string | null;
};

function assertSafeUrl(provider: AIProvider, input: string, errorCode: string, options?: { allowUnsafe?: boolean }) {
	const parsed = parseUrl(input);
	if (!parsed || !isAIProviderBaseURL(provider, parsed)) throw new Error(errorCode);

	if (!options?.allowUnsafe) {
		if (parsed.protocol !== "https:") throw new Error(errorCode);
		if (isPrivateOrLoopbackHost(parsed.hostname)) throw new Error(errorCode);
	}

	parsed.hash = "";
	return parsed.toString();
}

export function resolveAiBaseUrl(input: ResolveAiBaseUrlInput) {
	const baseURL = input.baseURL?.trim() || AI_PROVIDER_DEFAULT_BASE_URLS[input.provider];
	if (!baseURL) throw new Error("INVALID_AI_BASE_URL");

	return assertSafeUrl(input.provider, baseURL, "INVALID_AI_BASE_URL", {
		allowUnsafe: env.FLAG_ALLOW_UNSAFE_AI_BASE_URL,
	});
}

/**
 * A personal connection's endpoint is the user's choice, so its requests may only reach public addresses, checked when
 * each connection opens, and never follow redirects. The server's own connection (`managed`) and the unsafe flag are
 * the operator's choices, so they go anywhere. Neither ends a request on its own: the call's time limit does.
 */
export function aiTransport(managed: boolean): { fetch: typeof fetch } {
	return { fetch: managed || env.FLAG_ALLOW_UNSAFE_AI_BASE_URL ? fetchPatiently : fetchPublic };
}
