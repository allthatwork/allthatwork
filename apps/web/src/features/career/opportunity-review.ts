import { matchQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { pendingOpportunities } from "@reactive-resume/schema/career-schedule";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

type RoleAction = { id: string };

/** The schedule actions and the list must agree even before an undoable dismissal reaches the server. */
export function useRoleReview(enabled: boolean) {
	const {
		data: rows,
		isError,
		refetch,
	} = useQuery({ ...orpc.career.opportunities.queryOptions({ input: {} }), enabled });
	const [hidden, setHidden] = useState<string[]>([]);
	const queryClient = useQueryClient();
	const [actions, setActions] = useState<RoleAction[]>([]);
	const waiting = useRef<Set<RoleAction> | null>(null);
	// A retry belongs to the original action, even if the same role has since been hidden again.
	const hideUntilRead = (id: string) => {
		const action = { id };
		return {
			hide: () => setActions((current) => [...current, action]),
			awaitRead: () => {
				waiting.current?.add(action);
			},
			canRetry: () => waiting.current?.has(action) ?? false,
		};
	};
	useEffect(() => {
		const generation = getAccountGeneration();
		const queryKey = orpc.career.opportunities.queryKey({ input: {} });
		waiting.current = new Set();
		const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
			if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
			if (generation !== getAccountGeneration() || !matchQuery({ queryKey, exact: true }, event.query)) return;
			const recovered = waiting.current;
			if (!recovered?.size) return;
			// Retire toast callbacks immediately, before React renders the recovered rows.
			waiting.current = new Set();
			setActions((current) => current.filter((action) => !recovered.has(action)));
		});
		return () => {
			waiting.current = null;
			unsubscribe();
		};
	}, [queryClient]);

	const [{ query, revision }, setReview] = useState<{ query: string | null; revision: number }>({
		query: null,
		revision: 0,
	});
	const target = useRef<HTMLElement>(null);
	const { roles, queries, hasBoardRoles, hasAssessedRoles } = useMemo(() => {
		const result = pendingOpportunities(rows, query, new Set([...hidden, ...actions.map((item) => item.id)]));
		result.roles.sort(
			(a, b) => new Date(b.firstSeenAt).getTime() - new Date(a.firstSeenAt).getTime() || a.id.localeCompare(b.id),
		);
		return result;
	}, [rows, query, hidden, actions]);

	// Reopening the same search and clearing the filter both start a fresh selection.
	const show = (query: string | null) => setReview((current) => ({ query, revision: current.revision + 1 }));
	useEffect(() => {
		if (!revision) return;
		target.current?.focus({ preventScroll: true });
		target.current?.scrollIntoView({ block: "start" });
	}, [revision]);

	return {
		rows,
		isError,
		refetch,
		setHidden,
		hideUntilRead,
		roles,
		queries,
		hasBoardRoles,
		hasAssessedRoles,
		query,
		revision,
		show,
		target,
	};
}
