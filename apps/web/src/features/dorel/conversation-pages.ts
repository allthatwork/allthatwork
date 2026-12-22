import type { Conversation } from "./conversations";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { THREAD_LIST_MAX } from "@reactive-resume/schema/career";
import { RUN_POLL_MS } from "../runs/limits";
import { joinPages, pushedOut, readOlder } from "./conversations";
import { OLDER_PAGE } from "./limits";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { client, orpc } from "@/libs/orpc/client";

/** One conversation's row by its ID, however old: no row when it is gone or isn't this account's. */
export const lookupOptions = (id: string) => ({
	...orpc.agent.threads.list.queryOptions({ input: { id } }),
	staleTime: 0,
});

/** The older rows, shared by the separate window's list and its open conversation. */
const olderKey = () => [...orpc.agent.threads.list.key(), "older"];

/**
 * The conversation list: its first page, read again every 10 seconds, and the older pages the user asked for, which
 * aren't. The older rows sit in the cache under the list's key, so a rename, an archive or a delete reaches them too.
 */
export function useConversationPages() {
	const queryClient = useQueryClient();
	const threads = useQuery({ ...orpc.agent.threads.list.queryOptions(), refetchInterval: RUN_POLL_MS });
	const { data: older } = useQuery<Conversation[]>({
		queryKey: olderKey(),
		queryFn: skipToken,
		initialData: [],
		gcTime: 0,
	});
	const [state, setState] = useState<"ready" | "loading" | "failed" | "end">("ready");
	const first = threads.data;
	const rows = useMemo(() => joinPages(first ?? [], older ?? []), [first, older]);

	// New messages push rows off a full first page. Keep them, or they would be on no page until a reload.
	const previous = useRef(first);
	useEffect(() => {
		const pushed = pushedOut(previous.current ?? [], first ?? []);
		previous.current = first;
		if (pushed.length > 0) queryClient.setQueryData<Conversation[]>(olderKey(), (old) => old && joinPages(pushed, old));
	}, [first, queryClient]);

	const loadOlder = async () => {
		if (state === "loading") return;
		const generation = getAccountGeneration();
		setState("loading");
		try {
			const page = await readOlder(rows, OLDER_PAGE, (offset) =>
				client.agent.threads.list({ limit: OLDER_PAGE, offset }),
			);
			if (generation !== getAccountGeneration()) return;
			queryClient.setQueryData<Conversation[]>(olderKey(), (old) => old && joinPages(old, page));
			setState(page.length < OLDER_PAGE ? "end" : "ready");
		} catch {
			setState("failed");
		}
	};
	/** An older row read again on its own (the open conversation) shows as it is now, and goes when it is gone. */
	const refresh = (id: string, row: Conversation | undefined) =>
		queryClient.setQueryData<Conversation[]>(olderKey(), (old) =>
			old?.some((item) => item.id === id) ? old.flatMap((item) => (item.id === id ? (row ?? []) : item)) : old,
		);

	return {
		threads,
		/** Every loaded row, the older ones after the first page. */
		rows,
		refresh,
		/** "Show older conversations"; null when the first page is the whole list, or its end has loaded. */
		older:
			(first?.length ?? 0) >= THREAD_LIST_MAX && state !== "end"
				? { loading: state === "loading", failed: state === "failed", load: () => void loadOlder() }
				: null,
	};
}
export type ConversationPages = ReturnType<typeof useConversationPages>;

/**
 * The open conversation's row. One that isn't on the first page (an older one, or one the page doesn't have yet) is
 * looked up by its ID, and read again with the list's refresh.
 */
export function useOpenConversation(
	id: string | null | undefined,
	{ threads, rows, refresh }: ConversationPages,
	hidden: ReadonlySet<string>,
) {
	const deleted = !!id && hidden.has(id);
	const listed = id && !deleted ? threads.data?.find((thread) => thread.id === id) : undefined;
	const wanted = !!id && !deleted && !!threads.data && !listed;
	// The row as it was last seen stands in while the lookup runs, so an open transcript stays put.
	const [last, setLast] = useState<Conversation>();
	const held = rows.find((thread) => thread.id === id) ?? (last?.id === id ? last : undefined);
	const lookup = useQuery({
		...lookupOptions(id ?? ""),
		enabled: wanted,
		// With nothing to show, a failed lookup keeps its message and waits for Retry.
		refetchInterval: ({ state }) => (state.data || held ? RUN_POLL_MS : false),
	});
	const found = wanted ? lookup.data?.find((thread) => thread.id === id) : undefined;
	const gone = wanted && lookup.isSuccess && !lookup.isFetching && !found;
	const missing = deleted || gone;
	const summary = listed ?? found ?? (missing ? undefined : held);
	if (summary && summary !== last) setLast(summary);

	useEffect(() => {
		if (id && (found || gone)) refresh(id, found);
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- `refresh` only writes the cache; the row is what changes
	}, [id, found, gone]);

	return {
		summary,
		/** Deleted, never there, or another account's. */
		missing,
		loading: wanted && !summary && !missing && !lookup.isError,
		failed: wanted && !summary && lookup.isError,
		retry: () => void lookup.refetch(),
	};
}
export type OpenConversation = ReturnType<typeof useOpenConversation>;
