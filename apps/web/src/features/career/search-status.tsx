import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { useCareerTime } from "./shared";
import { dayDistance } from "./today-brief";
import { OVERDUE_POLL_MS, RUN_POLL_MS } from "@/features/runs/limits";
import { active } from "@/features/runs/queries";
import { orpc } from "@/libs/orpc/client";

/**
 * The account's newest AI search. When one finishes or pauses, the roles it scored, left out and announced are read
 * again.
 */
function useLatestSearch() {
	const queryClient = useQueryClient();
	const { data: run } = useQuery(
		orpc.career.roleSearch.queryOptions({
			input: {},
			// Between searches it looks for one a schedule or Run now started.
			refetchInterval: ({ state }) => (active(state.data?.status) ? RUN_POLL_MS : OVERDUE_POLL_MS),
		}),
	);
	const stopped = run === undefined ? undefined : run && !active(run.status) ? `${run.id} ${run.status}` : null;
	const before = useRef<string | null>(undefined);
	useEffect(() => {
		if (stopped === undefined) return;
		if (stopped && before.current !== undefined && before.current !== stopped)
			for (const { key } of [orpc.career.opportunities, orpc.career.leftOutRoles, orpc.career.notifications])
				void queryClient.invalidateQueries({ queryKey: key() });
		before.current = stopped;
	}, [stopped, queryClient]);
	return run;
}

const LINE = "flex gap-2 pb-2 text-[13px]/[18px] text-ink-2";

type SearchStatusProps = { now: Date; hidden: boolean };

/** One line while an AI search runs or waits at a provider's limit. */
export function SearchStatus({ now, hidden }: SearchStatusProps) {
	const run = useLatestSearch();
	const { plainTime, day, timeZone } = useCareerTime();
	if (!run || hidden) return null;
	if (active(run.status))
		return (
			<p role="status" className={`items-center ${LINE}`}>
				<Spinner decorative />
				<Trans>The AI search is running. New roles appear here.</Trans>
			</p>
		);
	const pause = run.status === "paused" ? run.display.pause : null;
	if (pause?.kind !== "provider-limit") return null;
	const { provider, until } = pause;
	const goesOn = () => {
		if (!until || until <= now) return t`It continues when the limit resets.`;
		const clock = plainTime(until);
		if (dayDistance(until, now, timeZone) === 0) return t`It continues at ${clock}.`;
		const date = day(until);
		return t`It continues on ${date} at ${clock}.`;
	};
	return (
		<p role="status" className={`items-start ${LINE}`}>
			<Icon name="pause-circle" size={18} className="shrink-0 text-warn-text" />
			<span>
				{[
					t`The AI search is paused.`,
					provider ? t`${provider} hit its limit.` : t`The provider hit its limit.`,
					goesOn(),
				].join(" ")}
			</span>
		</p>
	);
}
