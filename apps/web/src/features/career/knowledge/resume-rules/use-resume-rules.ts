import type { SaveState } from "../save-status";
import type { ResumeRules as ServerRules } from "@reactive-resume/schema/resume-rules";
import { t } from "@lingui/core/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { toast } from "@reactive-resume/ui/components/toast";
import { useNow } from "../../shared";
import { createRulesStore } from "./rules-store";
import { getAccountGeneration } from "@/libs/auth/clear-account-data";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

/** Saves and the reads between them run one after another, also when the page was left and opened again. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(task: () => Promise<T>) {
	const turn = queue.then(task);
	queue = turn.catch(() => undefined);
	return turn;
}

export type ResumeRules = ReturnType<typeof useResumeRules>;

/** The account's resume rules on this page, saved as they're edited. Nothing can be edited before they have loaded. */
export function useResumeRules() {
	const queryClient = useQueryClient();
	const { session } = useRouteContext({ strict: false });
	const now = useNow();
	const query = useQuery(orpc.career.resumeRules.queryOptions());
	const [store] = useState(() => {
		// The page belongs to the account it rendered for, also after an Undo pressed on another page.
		const generation = getAccountGeneration();
		const options = { context: session ? { accountId: session.user.id } : {} };
		async function forOwner<T>(task: () => Promise<T>) {
			if (generation !== getAccountGeneration()) throw new Error("Account changed");
			const result = await task();
			if (generation !== getAccountGeneration()) throw new Error("Account changed");
			return result;
		}
		const queryKey = orpc.career.resumeRules.queryKey();
		/** Within the turn that found out, so an older set never lands on a newer one. */
		const publish = (rules: ServerRules) =>
			forOwner(async () => {
				// A background read that started earlier would put an older copy back.
				await queryClient.cancelQueries({ queryKey });
				queryClient.setQueryData(queryKey, rules);
				return rules;
			});
		const store = createRulesStore({
			read: () => inTurn(async () => publish(await forOwner(() => client.career.resumeRules(undefined, options)))),
			save: (rules, expected) =>
				inTurn(async () => {
					await forOwner(() => client.career.saveResumeRules({ ...rules, expected }, options));
					return publish(rules);
				}),
			isGone: (id) =>
				forOwner(async () => {
					const lists = await Promise.all([
						client.documents.list({ trashed: false }, options),
						client.documents.list({ archived: true }, options),
					]);
					void queryClient.invalidateQueries({ queryKey: orpc.documents.list.key() });
					return !lists.flat().some((document) => document.type === "resume" && document.id === id);
				}),
			onFailed: (error) => {
				if (generation === getAccountGeneration()) toastError(error, t`Couldn't save your resume rules. Try again.`);
			},
			onBaseRefused: () =>
				toast.add({ type: "error", description: t`That resume is in Trash or was deleted. Pick another one.` }),
			onBlocked: () => {
				if (!store.isWatched() && generation === getAccountGeneration())
					toast.add({ type: "error", description: t`Some changes to your resume rules aren't saved.` });
			},
		});
		return store;
	});
	const state = useSyncExternalStore(store.subscribe, store.get);

	useLayoutEffect(() => {
		if (query.data) store.refresh(query.data);
	}, [query.data, store]);
	// The page's own list of resumes may still have the base that went.
	useEffect(() => {
		if (state.lostBase) void queryClient.invalidateQueries({ queryKey: orpc.documents.list.key() });
	}, [state.lostBase, queryClient]);
	// Leaving the page tries once more to store edits whose save failed.
	useEffect(() => () => void store.save(), [store]);

	const saveState: SaveState = state.failed
		? "failed"
		: state.blocked.size > 0
			? "blocked"
			: state.saving
				? "saving"
				: state.savedAt !== null && now.getTime() - state.savedAt < 60_000
					? "just-now"
					: "saved";

	return { ...state, saveState, isError: query.isError, reload: () => void query.refetch(), store };
}
