import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { ORPCError } from "@orpc/client";
import { hashKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

export const isNameTaken = (error: unknown) => error instanceof ORPCError && error.code === "CONFLICT";

/** Calls `onRead` with each list the server sends for `queryKey`; the cache writes mutations make (`manual`) don't count. */
export function onServerRead<T>(queryClient: QueryClient, queryKey: QueryKey, onRead: (data: T) => void) {
	const hash = hashKey(queryKey);
	return queryClient.getQueryCache().subscribe((event) => {
		if (event.type !== "updated" || event.query.queryHash !== hash) return;
		if (event.action.type === "success" && !event.action.manual) onRead(event.action.data as T);
	});
}

export function useSavedViews() {
	const queryClient = useQueryClient();
	const listKey = orpc.applications.views.list.queryKey({});
	const { data, isError } = useQuery(orpc.applications.views.list.queryOptions({}));
	const [read, setRead] = useState<ApplicationView[]>();
	useEffect(() => onServerRead(queryClient, orpc.applications.views.list.queryKey({}), setRead), [queryClient]);
	const settled = { onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.applications.views.key() }) };

	const setList = (change: (views: ApplicationView[]) => ApplicationView[]) =>
		queryClient.setQueryData<ApplicationView[]>(listKey, (current) => (current ? change(current) : current));
	const create = useMutation(
		orpc.applications.views.create.mutationOptions({
			...settled,
			onSuccess: (created) =>
				setList((views) => [
					...views.map((view) => (created.isDefault ? { ...view, isDefault: false } : view)),
					created,
				]),
		}),
	);
	const update = useMutation({
		...orpc.applications.views.update.mutationOptions(),
		onMutate: () => getAccountGeneration(),
		onSuccess: (updated, _input, generation) => {
			if (generation !== getAccountGeneration()) return;
			setList((views) =>
				views.map((view) =>
					view.id === updated.id ? updated : updated.isDefault ? { ...view, isDefault: false } : view,
				),
			);
		},
		onSettled: (_data, _error, _input, generation) => {
			if (generation === getAccountGeneration()) return settled.onSettled();
		},
	});
	const remove = useMutation(
		orpc.applications.views.delete.mutationOptions({
			...settled,
			onSuccess: (deleted) => setList((views) => views.filter((view) => view.id !== deleted.id)),
		}),
	);
	const reorder = useMutation(
		orpc.applications.views.reorder.mutationOptions({
			...settled,
			onMutate: async ({ ids }) => {
				await queryClient.cancelQueries({ queryKey: listKey });
				setList((current) =>
					ids.flatMap((id, position) => {
						const found = current.find((view) => view.id === id);
						return found ? [{ ...found, position }] : [];
					}),
				);
			},
		}),
	);

	return {
		views: data ?? (isError ? [] : undefined),
		// The last full list the server sent since the page opened; never a cached copy or a mutation's local update.
		loaded: read,
		current: () => queryClient.getQueryData<ApplicationView[]>(listKey) ?? [],
		create: create.mutateAsync,
		update: update.mutateAsync,
		remove: remove.mutateAsync,
		reorder: reorder.mutateAsync,
	};
}
