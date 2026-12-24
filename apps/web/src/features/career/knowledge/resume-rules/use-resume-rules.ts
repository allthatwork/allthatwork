import type { SaveState } from "../save-status";
import type { RulesChange } from "./changes";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import { t } from "@lingui/core/macro";
import { ORPCError } from "@orpc/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "@reactive-resume/ui/components/toast";
import { useNow } from "../../shared";
import { sameRule } from "./changes";
import { getAccountGeneration } from "@/libs/auth/clear-account-data";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

const isBadRequest = (error: unknown) => error instanceof ORPCError && error.code === "BAD_REQUEST";

/** Saves read the stored rules and write them back whole, so two of them (also from two visits) never overlap. */
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(task: () => Promise<T>) => {
	const turn = queue.then(task);
	queue = turn.catch(() => undefined);
	return turn;
};

type Held = {
	/** The set as last read or written; undefined until it has loaded. */
	stored: ResumeRules | undefined;
	/** Edits made here that aren't stored yet, oldest first. */
	pending: RulesChange[];
	/** A base resume that reads as none since this page showed it: it went to Trash or was deleted. */
	lostBase: string | null;
};

export type ResumeRulesStore = ReturnType<typeof useResumeRules>;

/**
 * The account's resume rules, saved as they're edited. The API replaces the whole set, so an edit is kept as a change
 * and applied to a fresh copy of what is stored: nothing is sent before the rules have loaded, and a save never writes
 * back a rule from this page's older copy. Edits that failed to save stay on screen and go with the next save.
 */
export function useResumeRules() {
	const queryClient = useQueryClient();
	const { session } = useRouteContext({ strict: false });
	const now = useNow();
	const query = useQuery(orpc.career.resumeRules.queryOptions());
	const [shown, setShown] = useState<Held>({ stored: undefined, pending: [], lostBase: null });
	const [status, setStatus] = useState<{ saving: boolean; failed: boolean; at: number | null }>({
		saving: false,
		failed: false,
		at: null,
	});
	// The page belongs to the account it rendered for, also after an Undo pressed on another page.
	const [owner] = useState(() => ({ id: session?.user.id, generation: getAccountGeneration() }));
	// Saves run on after the page is left, so they work from this copy, never from a render's.
	const held = useRef(shown);
	const running = useRef(false);
	/** What the last failed write sent: it may have been stored before its answer got lost. */
	const sentLast = useRef<{ rules: ResumeRules; count: number } | null>(null);

	const hold = (next: Partial<Held>) => {
		held.current = { ...held.current, ...next };
		setShown(held.current);
	};
	const adopt = (stored: ResumeRules) => {
		const before = held.current.stored?.baseResumeId;
		const lost = before && !stored.baseResumeId ? before : null;
		hold({ stored, ...(lost ? { lostBase: lost } : {}) });
		// The page's own list of resumes may still have the one that went.
		if (lost) void queryClient.invalidateQueries({ queryKey: orpc.documents.list.key() });
	};
	useLayoutEffect(() => {
		if (query.data) adopt(query.data);
		// oxlint-disable-next-line react/exhaustive-deps -- only a new server copy is taken over
	}, [query.data]);

	const checkOwner = () => {
		if (owner.generation !== getAccountGeneration()) throw new Error("Account changed");
	};

	const saveOnce = async () => {
		const queryKey = orpc.career.resumeRules.queryKey();
		const options = { context: owner.id ? { accountId: owner.id } : {} };
		const cache = async (rules: ResumeRules) => {
			// A read that started earlier would put an older copy back.
			await queryClient.cancelQueries({ queryKey });
			checkOwner();
			queryClient.setQueryData(queryKey, rules);
		};
		const finish = async (rules: ResumeRules, count: number) => {
			sentLast.current = null;
			await cache(rules);
			hold({ stored: rules, pending: held.current.pending.slice(count) });
		};

		checkOwner();
		const stored = await client.career.resumeRules(undefined, options);
		checkOwner();
		const last = sentLast.current;
		if (last && sameRule(stored, last.rules)) return finish(stored, last.count);
		adopt(stored);

		const changes = held.current.pending;
		const write = async (applied: RulesChange[]) => {
			const rules = applied.reduce((current, change) => change.apply(current), stored);
			if (sameRule(rules, stored)) return finish(stored, changes.length);
			sentLast.current = { rules, count: changes.length };
			await client.career.saveResumeRules(rules, options);
			await finish(rules, changes.length);
		};
		try {
			await write(changes);
		} catch (error) {
			const base = changes.findLast((change) => change.base)?.base;
			if (!isBadRequest(error) || !base) throw error;
			// The chosen resume went to Trash before the save reached the server: keep the other edits.
			sentLast.current = null;
			await write(changes.filter((change) => !change.base));
			hold({ lostBase: base });
			void queryClient.invalidateQueries({ queryKey: orpc.documents.list.key() });
			toast.add({ type: "error", description: t`That resume is in Trash or was deleted. Pick another one.` });
		}
	};

	const save = async () => {
		if (running.current || held.current.pending.length === 0) return;
		running.current = true;
		setStatus((current) => ({ ...current, saving: true, failed: false }));
		try {
			while (held.current.pending.length > 0) await inTurn(saveOnce);
			setStatus({ saving: false, failed: false, at: Date.now() });
		} catch (error) {
			if (owner.generation !== getAccountGeneration()) return;
			setStatus((current) => ({ ...current, saving: false, failed: true }));
			void queryClient.invalidateQueries({ queryKey: orpc.career.resumeRules.queryKey() });
			toastError(error, t`Couldn't save your resume rules. Try again.`);
		} finally {
			running.current = false;
		}
	};

	// Leaving the page tries once more to store edits whose save failed.
	const saveOnLeave = useRef(save);
	useLayoutEffect(() => {
		saveOnLeave.current = save;
	});
	useEffect(() => () => void saveOnLeave.current(), []);

	const rules = useMemo(
		() => shown.stored && shown.pending.reduce((current, change) => change.apply(current), shown.stored),
		[shown],
	);
	const saveState: SaveState = status.saving
		? "saving"
		: status.failed
			? "failed"
			: status.at !== null && now.getTime() - status.at < 60_000
				? "just-now"
				: "saved";

	return {
		/** What's on screen: the stored set with this page's edits. Undefined until it has loaded. */
		rules,
		isError: query.isError,
		reload: () => void query.refetch(),
		lostBase: shown.lostBase,
		saveState,
		retry: () => void save(),
		/** The set with the latest edits, for an action that runs later, such as Undo. */
		current: () =>
			held.current.stored && held.current.pending.reduce((all, change) => change.apply(all), held.current.stored),
		/** Applies an edit on screen and saves it. Does nothing until the rules have loaded. */
		change: (change: RulesChange) => {
			if (!held.current.stored || owner.generation !== getAccountGeneration()) return;
			hold({ pending: [...held.current.pending, change], ...("base" in change ? { lostBase: null } : {}) });
			void save();
		},
	};
}
