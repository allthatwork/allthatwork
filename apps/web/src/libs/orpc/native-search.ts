import type { client } from "./client";
import { aiDestination, supportsNativeWebSearch } from "@reactive-resume/ai/types";

type NativeSearchApi = Pick<typeof client, "aiProviders" | "agent" | "ai">;

export async function nativeSearchContext(
	path: readonly string[],
	input: unknown,
	api: NativeSearchApi,
	signal?: AbortSignal,
): Promise<{ aiDestination: string; nativeSearchFallback: true } | undefined> {
	const operation = path.join(".");
	const fields = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const context =
		fields.context && typeof fields.context === "object" ? (fields.context as Record<string, unknown>) : {};
	const retry = operation === "applications.ai.searchPostings" && typeof fields.aiProviderId === "string";
	const chat = operation === "agent.messages.send" && typeof fields.threadId === "string" && context.web !== false;
	if (!retry && !chat) return;

	const options = signal ? { signal } : {};
	const providers = await api.aiProviders.list({}, options);
	// Keep search on the same connection as the send. Older callers supply only a thread.
	const id = retry
		? fields.aiProviderId
		: typeof fields.expectedProviderId === "string"
			? fields.expectedProviderId
			: (await api.agent.threads.get({ id: fields.threadId as string }, options)).thread.aiProviderId;
	// With personal connections off the list has only the server's, which then answers for every saved id.
	const onlyManaged = providers.every((entry) => entry.managed);
	const provider = providers.find((entry) =>
		id && !onlyManaged ? entry.id === id && entry.enabled && entry.testStatus === "success" : entry.managed,
	);
	if (!provider?.recipientVersion || !supportsNativeWebSearch(provider)) return;
	const capabilities = await api.ai.capabilities({}, options).catch(() => null);
	if (capabilities?.nativeWebSearch !== 1) return;
	return { aiDestination: aiDestination(provider), nativeSearchFallback: true };
}
