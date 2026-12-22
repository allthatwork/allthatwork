import type { RouterOutput } from "@/libs/orpc/client";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { detailKey, refreshApplication, refreshReview, useBuildUpdates } from "./build-updates";
import { RESET_CHECKS_MS, OVERDUE_POLL_MS, MAX_TIMER_MS, RUN_POLL_MS } from "./limits";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { client } from "@/libs/orpc/client";

export type Build = RouterOutput["runs"]["get"];
type Summary = RouterOutput["runs"]["forApplication"][number];
export const latestBuild = (runs: Summary[]) => runs.find((r) => r.procedure === "resume-package") ?? null;
/** An AI search, which has no application. */
export const isSearch = (run: { procedure?: string | undefined }) => run.procedure === "role-search";
/** A review of the sent resume before an interview. */
export const isReview = (run: { procedure?: string | undefined }) => run.procedure === "interview-prep";
const isCard = (run: Build) => run.procedure === "resume-package" || isSearch(run);
export const active = (status?: Build["status"]) => status === "running" || status === "queued";

export function useBuildScope() {
	const accountId = getAccountId() ?? "";
	const generation = getAccountGeneration();
	return {
		accountId,
		generation,
		current: () => !!accountId && getAccountId() === accountId && generation === getAccountGeneration(),
	};
}

export function useLatestBuild(applicationId: string, status?: string | null) {
	const { accountId, generation } = useBuildScope();
	return useQuery({
		queryKey: ["builds", generation, "latest", applicationId, status],
		enabled: !!accountId,
		queryFn: async ({ signal }) => {
			const runs = await client.runs.forApplication({ applicationId }, { signal, context: { accountId } });
			return latestBuild(runs);
		},
		retry: false,
		staleTime: 0,
		refetchOnMount: "always",
	});
}

const latestReviewKey = (generation: number, applicationId: string) =>
	["builds", generation, "latest", applicationId, "interview-prep"] as const;

/** An application's newest interview review run. Its key starts as the latest build's does, so the same refreshes reach it. */
export function useLatestReview(applicationId: string) {
	const { accountId, generation } = useBuildScope();
	return useQuery({
		queryKey: latestReviewKey(generation, applicationId),
		enabled: !!accountId,
		queryFn: async ({ signal }) => {
			const runs = await client.runs.forApplication({ applicationId }, { signal, context: { accountId } });
			return runs.find(isReview) ?? null;
		},
		retry: false,
		staleTime: 0,
		refetchOnMount: "always",
	});
}

/**
 * The run a review was just started with is the newest one, so its steps show without another read of the list. A read
 * that left before the start doesn't know it, and must not come back over it.
 */
export async function showReview(cache: QueryClient, generation: number, applicationId: string, run: Summary) {
	const queryKey = latestReviewKey(generation, applicationId);
	await cache.cancelQueries({ queryKey });
	cache.setQueryData(queryKey, run);
}

/** A review's run, followed as a build is. What it saves is read again when it ends. */
export const useReviewRun = (id: string) => useBuild(id, isReview);

// The application and its conversation can observe the same cached run at different times.
const providerChecks = new WeakMap<object, { until: number; readers: number; release: () => void }>();

export function useBuild(id: string, shown: (run: Build) => boolean = isCard) {
	const { accountId, generation } = useBuildScope();
	const cache = useQueryClient();
	useBuildUpdates({ accountId, generation });
	const query = useQuery({
		queryKey: detailKey(generation, id),
		enabled: !!accountId,
		queryFn: ({ signal }) => client.runs.get({ id }, { signal, context: { accountId } }),
		retry: false,
		staleTime: 0,
		refetchOnMount: "always",
		refetchInterval: ({ state }) => (state.status === "success" && active(state.data?.status) ? RUN_POLL_MS : false),
	});
	// A failed background read must not unmount an editor with an unsent paste. Its actions stay locked.
	const cached = query.data;
	const posting =
		cached?.status === "paused" && cached.display.pause?.kind === "needs-input" && cached.display.pause.posting;
	const run = (query.isSuccess || posting) && cached?.id === id && shown(cached) ? cached : null;
	const until =
		run?.status === "paused" && run.display.pause?.kind === "provider-limit"
			? run.display.pause.until?.getTime()
			: null;
	useEffect(() => {
		if (until == null || !Number.isFinite(until)) return;
		const queryKey = detailKey(generation, id);
		const detail = cache.getQueryCache().find<Build>({ queryKey });
		if (!detail) return;
		const shared = providerChecks.get(detail);
		if (shared?.until === until) {
			shared.readers++;
			return shared.release;
		}
		let timer: ReturnType<typeof setTimeout>;
		let stopped = false;
		const start = Math.max(until, Date.now());
		const schedule = (index: number) => {
			if (stopped || document.visibilityState === "hidden") return;
			clearTimeout(timer);
			const offset = RESET_CHECKS_MS[index];
			const due = offset === undefined ? Date.now() + OVERDUE_POLL_MS : start + offset;
			const remaining = due - Date.now();
			timer = setTimeout(
				async () => {
					if (generation !== getAccountGeneration() || accountId !== getAccountId()) return;
					if (Date.now() < due) return schedule(index);
					if (document.visibilityState === "hidden") return;

					await cache.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false });
					const result = detail.state;
					const pause = result.data?.display.pause;
					if (
						result.status === "success" &&
						result.data?.status === "paused" &&
						pause?.kind === "provider-limit" &&
						pause.until?.getTime() === until
					) {
						schedule(Math.min(index + 1, RESET_CHECKS_MS.length));
					}
				},
				Math.min(MAX_TIMER_MS, Math.max(0, remaining)),
			);
		};
		// React Query refetches stale data on visibility. Re-arm even if that read returns the same pause.
		const visibility = () => {
			clearTimeout(timer);
			if (document.visibilityState !== "hidden") schedule(until > Date.now() ? 0 : RESET_CHECKS_MS.length);
		};
		document.addEventListener("visibilitychange", visibility);
		// An expired deadline has just been read. Allow one pickup window from now.
		schedule(until <= Date.now() ? RESET_CHECKS_MS.length - 1 : 0);
		const checks = {
			until,
			readers: 1,
			release: () => {
				if (--checks.readers) return;
				if (providerChecks.get(detail) === checks) providerChecks.delete(detail);
				stopped = true;
				document.removeEventListener("visibilitychange", visibility);
				clearTimeout(timer);
			},
		};
		providerChecks.set(detail, checks);
		return checks.release;
	}, [accountId, generation, id, until, cache]);
	const previous = useRef<Build | null>(null);
	useEffect(() => {
		const last = previous.current;
		previous.current = run;
		if (
			run?.applicationId &&
			last?.id === run.id &&
			(active(last.status) || last.status === "paused") &&
			!active(run.status) &&
			run.status !== last.status
		) {
			void refreshApplication(cache, { accountId, generation }, run.applicationId);
			if (isReview(run)) void refreshReview(cache);
		}
	}, [cache, generation, accountId, run]);
	return { ...query, run };
}
