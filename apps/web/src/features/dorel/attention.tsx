import type { Conversation } from "./conversations";
import { t, plural } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createContext, use, Fragment, type ReactNode } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import { resetTime } from "../runs/build-actions";
import { useBuildUpdates } from "../runs/build-updates";
import { RUN_POLL_MS } from "../runs/limits";
import { failureText, stepName } from "../runs/words";
import { useCareerTime } from "@/features/career/shared";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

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

type WaitingLineProps = {
	short?: boolean;
	/** Opens a run's conversation; without it, a link to Dorel's page. */
	onOpen?: (id: string) => void;
	/** A run without a live conversation is on its way to Build. */
	onBuild?: () => void;
};
export function WaitingLine({ short, onOpen, onBuild }: WaitingLineProps) {
	const attention = useAttention();
	const runs = attention?.runs;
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
					const name = company || role || (applicationId ? t`Application` : t`AI search`);
					const style = "font-medium text-accent-text hover:underline";
					const link = !threadId ? (
						applicationId && (
							// Its conversation was archived or deleted: the application's Build section has the run and its Retry.
							<Link
								className={style}
								to="/dashboard/applications/$applicationId/{-$tab}"
								params={{ applicationId, tab: undefined }}
								search={{ show: "build" }}
								onClick={onBuild}
							>
								{name}
							</Link>
						)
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
	const step = stoppedStep(run);
	// The call stays inside the message: naming its value would change the message id and drop the translations.
	if (run.status === "failed") return step ? <Trans>failed at {stoppedStep(run)}.</Trans> : <Trans>failed.</Trans>;
	return run.pause?.kind === "needs-input" && run.pause.posting ? (
		<Trans>needs the posting.</Trans>
	) : (
		<Trans>needs input.</Trans>
	);
}

type RunProps = { run: Run };

function stoppedStep({ procedure, step: label, stepKey: key, stoppedAt: position }: Run) {
	return label && position !== null ? stepName(procedure, { key, position, label }) : null;
}

/** What a row says about its run after the status word, or instead of one while the run is active or canceled. */
function runNote(run: Run) {
	const { status, pause, scores, stoppedAt, summary } = run;
	switch (status) {
		case "queued":
			return t`Queued`;
		case "running":
			return t`Building the package`;
		case "canceled":
			return t`Canceled`;
		case "completed": {
			const reviewers = scores.map((score) => t`${score}%`).join(", ");
			return reviewers ? t`Reviewers ${reviewers}` : t`Resume package`;
		}
		case "failed": {
			const step = stoppedStep(run);
			return step && stoppedAt !== null
				? t`at step ${stoppedAt + 1}, ${step}`
				: failureText({ ...run, failure: summary });
		}
		case "paused":
			if (pause?.kind === "needs-input") return pause.posting ? t`needs the posting` : t`needs input`;
			if (pause?.kind === "provider-limit") {
				const { provider } = pause;
				return provider ? t`${provider} hit its limit` : t`The provider hit its limit`;
			}
			return summary;
		default:
			return summary;
	}
}

export function RunStatus({ run }: RunProps) {
	const time = useCareerTime();
	const { status, pause } = run;
	const failed = status === "failed";
	const paused = status === "paused";
	const built = status === "completed";
	const note = runNote(run);
	if (!failed && !paused && !built) return note;
	const until = pause?.kind === "provider-limit" && pause.until ? resetTime(time, pause.until) : null;
	const word = failed ? t`Failed` : built ? t`Built` : until ? t`Paused until ${until}` : t`Paused`;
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
