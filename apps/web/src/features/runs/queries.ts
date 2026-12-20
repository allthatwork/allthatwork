import type { RouterOutput } from "@/libs/orpc/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { RUN_POLL_MS } from "./limits";
import { useInvalidateApplications } from "@/features/applications/use-application-actions";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { client } from "@/libs/orpc/client";

export type Build = RouterOutput["runs"]["get"];
type Summary = RouterOutput["runs"]["forApplication"][number];
export const latestBuild = (runs: Summary[]) => runs.find((r) => r.procedure === "resume-package") ?? null;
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

export function useBuild(id: string) {
	const { accountId, generation } = useBuildScope();
	const cache = useQueryClient();
	const invalidate = useInvalidateApplications();
	const query = useQuery({
		queryKey: ["builds", generation, "detail", id],
		enabled: !!accountId,
		queryFn: ({ signal }) => client.runs.get({ id }, { signal, context: { accountId } }),
		retry: false,
		staleTime: 0,
		refetchOnMount: "always",
		refetchInterval: ({ state }) => (state.status === "success" && active(state.data?.status) ? RUN_POLL_MS : false),
	});
	const run = query.isSuccess && query.data.id === id && query.data.procedure === "resume-package" ? query.data : null;
	const previous = useRef<Build | null>(null);
	useEffect(() => {
		const last = previous.current;
		previous.current = run;
		if (run?.applicationId && last?.id === run.id && active(last.status) && !active(run.status)) {
			invalidate(run.applicationId);
			void cache.invalidateQueries({ queryKey: ["builds", generation, "latest", run.applicationId] });
		}
	}, [cache, generation, invalidate, run]);
	return { ...query, run };
}
