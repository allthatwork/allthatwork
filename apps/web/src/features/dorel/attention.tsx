import type { Conversation } from "./conversations";
import { t, plural } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { createContext, use, Fragment, type ReactNode } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import { refreshReports, useBuildUpdates } from "../runs/build-updates";
import { RUN_POLL_MS } from "../runs/limits";
import { useCareerTime } from "@/features/career/shared";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

type Run = NonNullable<Conversation["run"]>;
export const needsYou = (run: Conversation["run"]) =>
	run?.status === "failed" || (run?.status === "paused" && run.pause?.kind === "needs-input");

// One polling observer per surface, even when multiple responsive headers share the shell.
const AttentionContext = createContext<ReturnType<typeof useWaitingRuns> | null>(null);
export const useAttention = () => use(AttentionContext);
type AttentionProps = { children: ReactNode };
export function ReportAttention({ children }: AttentionProps) {
	const inherited = useAttention();
	return inherited === null ? <ReportObserver>{children}</ReportObserver> : children;
}
function ReportObserver({ children }: AttentionProps) {
	const attention = useWaitingRuns();
	return <AttentionContext value={attention}>{children}</AttentionContext>;
}
function useWaitingRuns() {
	useBuildUpdates({ accountId: getAccountId() ?? "", generation: getAccountGeneration() });
	const result = useQuery({
		...orpc.agent.threads.attention.queryOptions({ input: {} }),
		refetchInterval: RUN_POLL_MS,
		retry: false,
	});
	return result.isSuccess ? result.data : undefined;
}

type WaitingLineProps = { short?: boolean; onOpen?: (id: string) => void };
export function WaitingLine({ short, onOpen }: WaitingLineProps) {
	const attention = useAttention();
	const runs = attention?.runs;
	const navigate = useNavigate();
	const cache = useQueryClient();
	const accountId = getAccountId() ?? "";
	const generation = getAccountGeneration();
	const start = useMutation({
		mutationFn: (applicationId: string) =>
			client.agent.threads.start({ scope: "application", applicationId }, { context: { accountId } }),
		onSuccess: async (thread) => {
			if (accountId !== getAccountId() || generation !== getAccountGeneration()) return;
			await refreshReports(cache);
			if (accountId !== getAccountId() || generation !== getAccountGeneration()) return;
			if (onOpen) onOpen(thread.id);
			else void navigate({ to: "/dashboard/dorel/{-$conversationId}", params: { conversationId: thread.id } });
		},
		onError: (error) => toastError(error, t`Couldn't open the conversation. Try again.`),
	});
	if (!attention || !runs?.length) return null;
	const more = attention.total - runs.length;
	const count = plural(attention.total, { one: "# run is waiting for you", other: "# runs are waiting for you" });
	return (
		<p
			role="status"
			className="flex max-h-[25dvh] shrink-0 items-start gap-2.5 overflow-y-auto border-b border-line px-4 py-[11px] text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-2 lg:px-7"
		>
			<Icon name="pause-circle" filled size={18} className="shrink-0 text-warn-mark" />
			<span>
				<strong className="font-semibold text-ink">
					{count}
					{short ? ":" : "."}
				</strong>{" "}
				{runs.map(({ applicationId, threadId, company, role, run }, index) => {
					const name = company || role || t`Application`;
					const style = "font-medium text-accent-text hover:underline";
					const link = !threadId ? (
						<button
							type="button"
							className={style}
							disabled={start.isPending}
							onClick={() => start.mutate(applicationId)}
						>
							{name}
						</button>
					) : onOpen ? (
						<button type="button" className={style} onClick={() => onOpen(threadId)}>
							{name}
						</button>
					) : (
						<Link className={style} to="/dashboard/dorel/{-$conversationId}" params={{ conversationId: threadId }}>
							{name}
						</Link>
					);
					return (
						<Fragment key={run.id}>
							{short ? (
								<>
									{index === 0 ? (
										""
									) : index === runs.length - 1 && !more ? (
										<>
											{" "}
											<Trans>and</Trans>{" "}
										</>
									) : (
										", "
									)}
									{link}
								</>
							) : (
								<>
									{index > 0 && " "}
									{link} <WaitingReason run={run} />
								</>
							)}
						</Fragment>
					);
				})}
				{more > 0 && (
					<>
						{" "}
						<Trans>and {more} more</Trans>
					</>
				)}
				{(short || more > 0) && "."}
			</span>
		</p>
	);
}

function WaitingReason({ run }: RunProps) {
	if (run.status === "failed") return run.step ? <Trans>failed at {run.step}.</Trans> : <Trans>failed.</Trans>;
	return run.pause?.kind === "needs-input" && run.pause.posting ? (
		<Trans>needs the posting.</Trans>
	) : (
		<Trans>needs input.</Trans>
	);
}

type RunProps = { run: Run };
export function RunStatus({ run }: RunProps) {
	const { time } = useCareerTime();
	const { status, pause, step, stoppedAt } = run;
	const failed = status === "failed";
	const paused = status === "paused";
	const built = status === "completed";
	if (!failed && !paused && !built) return run.summary;
	const until = pause?.kind === "provider-limit" && pause.until ? time(pause.until) : null;
	const word = failed ? t`Failed` : built ? t`Built` : until ? t`Paused until ${until}` : t`Paused`;
	const note =
		failed && step && stoppedAt !== null
			? t`at step ${stoppedAt + 1}, ${step}`
			: pause?.kind === "needs-input"
				? pause.posting
					? t`needs the posting`
					: t`needs input`
				: run.summary;
	const color = failed ? "text-danger-text" : built ? "text-success-text" : "text-warn-text";
	return (
		<span className="flex items-center gap-1">
			<Icon
				name={failed ? "x-circle" : built ? "check-circle" : "pause-circle"}
				size={16}
				filled
				className={cn("shrink-0", color)}
			/>
			<span className="min-w-0 [overflow-wrap:anywhere]" title={word + " · " + note}>
				<b className={cn("font-semibold", color)}>{word}</b> · {note}
			</span>
			{needsYou(run) && (
				<span className="ms-auto shrink-0 rounded-sm bg-warn-soft px-1.5 text-xs font-semibold text-warn-text">
					<Trans>Needs you</Trans>
				</span>
			)}
		</span>
	);
}
