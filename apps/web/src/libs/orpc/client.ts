import type { InferRouterInputs, InferRouterOutputs, RouterClient } from "@orpc/server";
import type router from "@reactive-resume/api/routers";
import type { DeferredFetch } from "@reactive-resume/utils/deferred-request";
import { createORPCClient, onError, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { BatchLinkPlugin } from "@orpc/client/plugins";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { endsWithItsRequest } from "@reactive-resume/ai/calls";
import { prepareRequest } from "@reactive-resume/utils/deferred-request";
import { rpcFetch } from "./fetch";
import { nativeSearchContext } from "./native-search";
import { getAccountId } from "@/libs/auth/account-scope";
import { reportSessionLoss } from "@/libs/auth/session-recovery";

/**
 * The account a call belongs to. Captured when the call starts (before any await, batching or body staging), so a
 * session switch during dispatch cannot relabel a payload that was built for the previous account. `bound` marks a call
 * whose caller named its account explicitly: those never batch, so a mixed batch can never hide one under another.
 * `aiDestination` and `nativeSearchFallback` name the connection allowed to use its own web search (native-search.ts).
 * The fork asks no per-request AI consent; `webDestination` stays for callers that pin a web access revision.
 * `stoppable` marks an AI call with a stop signal: it goes out alone and without `keepalive`, so Stop reaches the server.
 */
export type ClientContext = {
	defer?: DeferredFetch;
	accountId?: string;
	bound?: boolean;
	aiDestination?: string;
	webDestination?: string;
	nativeSearchFallback?: boolean;
	stoppable?: boolean;
};

/** Marks an AI call its caller can stop. */
const markStoppable = <
	Options extends { context: ClientContext; path: readonly string[]; signal?: AbortSignal | undefined },
>(
	options: Options,
): Options =>
	options.signal && endsWithItsRequest(options.path)
		? { ...options, context: { ...options.context, stoppable: true } }
		: options;

const getRpcUrl = () => `${window.location.origin}/api/rpc`;

const headers = ({ context }: { context: ClientContext }) => ({
	...(context.accountId ? { "x-account-id": context.accountId } : {}),
	...(context.aiDestination ? { "x-ai-destination": context.aiDestination } : {}),
	...(context.webDestination ? { "x-web-destination": context.webDestination } : {}),
	...(context.nativeSearchFallback ? { "x-ai-native-search": "1" } : {}),
});

export const client: RouterClient<typeof router, ClientContext> = createORPCClient(
	new RPCLink<ClientContext>({
		url: getRpcUrl,
		headers,
		fetch: rpcFetch,
		plugins: [
			new BatchLinkPlugin<ClientContext>({
				mode: "streaming",
				groups: [{ condition: () => true, context: {} }],
				// A call carrying its own AI destination and an explicitly bound call must each keep their own request envelope.
				// A batch disconnects only when every call in it is stopped, so a stoppable one goes out alone.
				exclude: ({ context }) =>
					context.bound === true ||
					context.stoppable === true ||
					Boolean(context.defer || context.aiDestination || context.webDestination || context.nativeSearchFallback),
			}),
		],
		interceptors: [
			// Runs before the request is encoded, so the header carries the account this call was made for, not whichever
			// account the tab discovered while the request was being prepared.
			(options) => {
				const bound = options.context.accountId !== undefined;
				const accountId = options.context.accountId ?? getAccountId() ?? undefined;
				return options.next({
					...options,
					context: accountId ? { ...options.context, accountId, ...(bound ? { bound: true } : {}) } : options.context,
				});
			},
			(options) => options.next(markStoppable(options)),
			async (options) => {
				const destination = await nativeSearchContext(options.path, options.input, client, options.signal);
				return options.next(destination ? { ...options, context: { ...options.context, ...destination } } : options);
			},
			onError((error, options) => {
				if (error instanceof DOMException && error.name === "AbortError") return;
				if (error instanceof ORPCError && error.code === "UNAUTHORIZED")
					void reportSessionLoss(options.context.accountId);
				console.warn("[oRPC client]", error);
			}),
		],
	}),
);

export const streamClient: RouterClient<typeof router, ClientContext> = createORPCClient(
	new RPCLink<ClientContext>({
		url: getRpcUrl,
		headers,
		fetch: rpcFetch,
		interceptors: [
			(options) => {
				const bound = options.context.accountId !== undefined;
				const accountId = options.context.accountId ?? getAccountId() ?? undefined;
				return options.next({
					...options,
					context: accountId ? { ...options.context, accountId, ...(bound ? { bound: true } : {}) } : options.context,
				});
			},
			(options) => options.next(markStoppable(options)),
			async (options) => {
				const destination = await nativeSearchContext(options.path, options.input, client, options.signal);
				return options.next(destination ? { ...options, context: { ...options.context, ...destination } } : options);
			},
			onError((error, options) => {
				if (error instanceof DOMException && error.name === "AbortError") return;
				if (error instanceof ORPCError && error.code === "UNAUTHORIZED")
					void reportSessionLoss(options.context.accountId);
				console.warn("[oRPC stream client]", error);
			}),
		],
	}),
);

/** Capture the initiating account before asynchronous request preparation. */
export function prepareRpc<Input, Output>(
	procedure: (input: Input, options: { context: ClientContext }) => Promise<Output>,
	input: Input,
) {
	const accountId = getAccountId();
	if (!accountId) return Promise.reject(new DOMException("", "AbortError"));
	return prepareRequest((defer) => procedure(input, { context: { accountId, defer } }));
}

export const orpc = createTanstackQueryUtils(client);

export type RouterOutput = InferRouterOutputs<typeof router>;
export type RouterInput = InferRouterInputs<typeof router>;
