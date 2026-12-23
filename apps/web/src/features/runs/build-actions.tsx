import type { Build } from "./queries";
import type { ModelChoice } from "./switch-model";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouteContext } from "@tanstack/react-router";
import { createContext, use, useId, useLayoutEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { Button, buttonVariants } from "@reactive-resume/ui/components/button";
import { Textarea } from "@reactive-resume/ui/components/textarea";
import { toast } from "@reactive-resume/ui/components/toast";
import { announceBuild, detailKey, refreshBuild, refreshReports } from "./build-updates";
import { active, isSearch, latestBuild, useBuildScope, useLatestBuild } from "./queries";
import { SwitchModel, useModelSwitch } from "./switch-model";
import { failureText, pauseText, stepNameOf } from "./words";
import { TargetingNoteButton } from "@/features/applications/components/detail/assessments";
import { applicationDetailQueryOptions } from "@/features/applications/queries";
import { useCareerTime } from "@/features/career/shared";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";
import { useConfirm } from "@/hooks/use-confirm";
import { toastError } from "@/libs/error-message";
import { client, orpc } from "@/libs/orpc/client";

type Action =
	| { kind: "retry" | "cancel" | "rebuild" | "start-over" }
	| { kind: "resume"; input?: string }
	| { kind: "switch"; choice: ModelChoice };

export function keptSteps(run: Build) {
	const kept = run.display.kept;
	if (!kept.length) return t`No steps were kept.`;
	const last = kept.length;
	if (last > 1 && kept.every((p, i) => p === i)) return t`Steps 1 to ${last} are kept.`;
	const names = run.steps
		.filter((s) => kept.includes(s.position))
		.map((s) => stepNameOf(run, s))
		.join(", ");
	return t`Kept: ${names}.`;
}

class ChangedBuild extends Error {}

/** Why the server refused a switch, or null when the request failed for another reason. */
function switchRefusal(error: unknown) {
	if (error instanceof ChangedBuild) return "changed";
	const { code, data } = (error ?? {}) as { code?: unknown; data?: { reason?: unknown } };
	if (code !== "CONFLICT" && code !== "BAD_REQUEST") return null;
	return data?.reason === "connection-unavailable" ? "connection" : "changed";
}

function actionError(error: unknown, action?: Action) {
	if ((action?.kind === "rebuild" || action?.kind === "start-over") && error instanceof ChangedBuild)
		return t`The build changed. Check the latest build before starting a new one.`;
	const code = error && typeof error === "object" && "code" in error ? error.code : null;
	const refusal = action?.kind === "switch" ? switchRefusal(error) : null;
	if (refusal === "connection") return t`That connection is no longer available. Choose another model.`;
	if (code === "BAD_REQUEST" && !refusal) return t`Paste the full posting or a public HTTPS link to one open job.`;
	if (code === "CONFLICT" || refusal)
		return t`The build or posting changed. Check the application and use the saved posting if it is current.`;
	return t`Couldn't update the build. Check the application and try again.`;
}

type BuildActionsProps = { run: Build; stale: boolean; inline: boolean };

export function BuildActions({ run, stale, inline }: BuildActionsProps) {
	if (isSearch(run)) return <SearchActions run={run} stale={stale} />;
	if (!run.applicationId || !run.display.subject || run.status === "canceled") return null;
	return <JobActions run={run} stale={stale} inline={inline} applicationId={run.applicationId} />;
}

type SearchActionsProps = Pick<BuildActionsProps, "run" | "stale">;

/** Retry for a failed AI search and Resume now for a paused one. The report above the steps says what happened. */
function SearchActions({ run: { id, status, display }, stale }: SearchActionsProps) {
	const cache = useQueryClient();
	const { accountId, generation, current } = useBuildScope();
	const mutation = useMutation({
		meta: { noInvalidate: true },
		networkMode: "always",
		retry: false,
		mutationFn: () => client.runs[status === "failed" ? "retry" : "resume"]({ id }, { context: { accountId } }),
		onError: (error) => {
			if (!current()) return;
			const reason = error instanceof ORPCError ? error.data?.reason : undefined;
			toastError(error, t`Couldn't update the AI search. Try again.`, {
				byCode: {
					CONFLICT:
						reason === "run-active"
							? t`An AI search is already running.`
							: reason === "run-superseded"
								? t`A newer AI search has run since this one.`
								: t`The AI search changed since. Check its steps before trying again.`,
				},
			});
		},
		onSettled: async () => {
			if (!current()) return;
			await Promise.all([cache.invalidateQueries({ queryKey: detailKey(generation, id) }), refreshReports(cache)]);
		},
	});
	if (status !== "paused" && (status !== "failed" || display.retryable === false)) return null;
	return (
		<div>
			<Button size="sm" disabled={stale || mutation.isPending} onClick={() => mutation.mutate()}>
				{status === "failed" ? <Trans>Retry</Trans> : <Trans>Resume now</Trans>}
			</Button>
		</div>
	);
}

type JobActionsProps = BuildActionsProps & { applicationId: string };

export function resetTime(time: ReturnType<typeof useCareerTime>, until: Date) {
	return time.day(until) === time.day(new Date()) ? time.time(until) : time.when(until);
}

function JobActions({ run, applicationId, stale, inline }: JobActionsProps) {
	const { id, status, display } = run;
	const { pause, delivered, stoppedAt } = display;
	const time = useCareerTime();
	const postingId = useId();
	const [posting, setPosting] = useState("");
	const confirm = useConfirm();
	const cache = useQueryClient();
	const { accountId, generation, current } = useBuildScope();
	const latest = useLatestBuild(applicationId);
	const job = useQuery({ ...applicationDetailQueryOptions(applicationId), retry: false, staleTime: 0 });
	const application = job.isSuccess && job.data.id === applicationId ? job.data : null;
	const newest = latest.isSuccess && latest.data?.id === id;
	const expected = status === "failed" ? "failed" : status === "completed" ? "built" : "building";
	const allowed = !stale && newest && !!application && application.targetingBuildStatus === expected && current();
	const mounted = useRef(false);
	useLayoutEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const canBuild = useCanBuild();
	const modelSwitch = useModelSwitch(run);
	const slot = use(RebuildSlot);
	const showRefusalToast = (action: Action, error: unknown) =>
		slot && action.kind === "rebuild" && error instanceof ChangedBuild;
	const mutationKey = ["build-action", generation, id];
	const mutation = useMutation({
		mutationKey,
		meta: { noInvalidate: true },
		networkMode: "always",
		retry: false,
		mutationFn: async (action: Action) => {
			if (!allowed || !current()) return;
			if (
				action.kind === "cancel" &&
				!(await confirm(t`Cancel this run?`, {
					description: t`This stops the build for this application.`,
					confirmText: t`Cancel this run`,
					cancelText: t`Keep building`,
					variant: "danger",
				}))
			)
				return;
			if (
				action.kind === "rebuild" &&
				!(await confirm(t`Build this resume again?`, {
					description: t`The new build writes over the resume this one made, with any edits you made to it. The version you have now stays in its history.`,
					confirmText: t`Rebuild`,
				}))
			)
				return;
			if (!mounted.current || !current()) return;
			const options = { context: { accountId } };
			// A second window may have resumed this step, saved a posting or queued another package.
			const [fresh, runs, card] = await Promise.all([
				client.runs.get({ id }, options),
				client.runs.forApplication({ applicationId }, options),
				client.applications.getById({ id: applicationId }, options),
			]);
			if (!mounted.current || !current()) return;
			if (
				fresh.id !== id ||
				fresh.applicationId !== applicationId ||
				fresh.procedure !== "resume-package" ||
				fresh.status !== status ||
				// A worker can renew its lease while confirmation is open.
				(!(action.kind === "cancel" && active(status)) && fresh.updatedAt.getTime() !== run.updatedAt.getTime()) ||
				latestBuild(runs)?.id !== id ||
				card.id !== applicationId ||
				card.targetingBuildStatus !== application?.targetingBuildStatus
			)
				throw new ChangedBuild();
			switch (action.kind) {
				case "cancel":
					await client.runs.cancel({ id }, options);
					break;
				case "retry":
					await client.runs.retry({ id }, options);
					break;
				case "resume":
					await client.runs.resume(action.input ? { id, input: action.input } : { id }, options);
					break;
				case "switch": {
					const model = { ...action.choice, attempts: run.attempts };
					await (status === "failed" ? client.runs.retry : client.runs.resume)({ id, model }, options);
					break;
				}
				case "rebuild":
				case "start-over": {
					const [profile, providers] = await Promise.all([
						client.career.profile(undefined, options),
						client.aiProviders.list(undefined, options),
					]);
					if (!mounted.current || !current()) return;
					if (
						card.targetingBuildStatus !== (action.kind === "rebuild" ? "built" : "failed") ||
						!profile.builtInBuilds ||
						!providers.some((p) => p.enabled && p.testStatus === "success")
					)
						throw new ChangedBuild();
					try {
						await client.applications.update(
							{
								id: applicationId,
								targetingBuildStatus: "build",
								expectedBuild: { runId: id, status: action.kind === "rebuild" ? "completed" : "failed" },
							},
							options,
						);
					} catch (error) {
						if (error && typeof error === "object" && "code" in error && error.code === "CONFLICT")
							throw new ChangedBuild();
						throw error;
					}
				}
			}
			return true;
		},
		onError: (error, action) => {
			// Refreshing the application can replace this section before it renders the refusal.
			if (current() && showRefusalToast(action, error))
				toast.add({ type: "error", description: actionError(error, action) });
		},
		onSettled: async (accepted, error, action) => {
			const refusal = action.kind === "switch" ? switchRefusal(error) : null;
			if (!current() || (!accepted && !refusal && !(error instanceof ChangedBuild))) return;
			if (refusal === "connection") modelSwitch?.retry();
			const change = { applicationId, runId: id };
			const owner = { accountId, generation };
			if (accepted) announceBuild(cache, owner, change);
			await refreshBuild(cache, owner, change);
			const changed = action.kind === "switch" ? refusal === "changed" : error instanceof ChangedBuild;
			if ((action.kind !== "start-over" && action.kind !== "switch") || !changed) return;
			// The message shows under the box. When what changed takes the box away, say it in a toast instead: the run was
			// retried, or the application moved on to a newer run or another build status.
			const options = { context: { accountId } };
			const gone = await Promise.all([
				client.runs.get({ id }, options),
				client.runs.forApplication({ applicationId }, options),
				client.applications.getById({ id: applicationId }, options),
			]).then(
				([now, runs, card]) =>
					now.status !== status ||
					// The box of a paused run is a new one each time the run changes.
					(status === "paused" && now.updatedAt.getTime() !== run.updatedAt.getTime()) ||
					(!inline && (latestBuild(runs)?.id !== id || card.targetingBuildStatus !== expected)),
				() => true,
			);
			if (gone && current()) toast.add({ type: "error", description: actionError(error, action) });
		},
	});
	const busy = useIsMutating({ mutationKey }) > 0;
	const send = (action: Action) => {
		if (allowed && !cache.isMutating({ mutationKey })) mutation.mutate(action);
	};
	const canceled = (
		<Button size="sm" variant="link" disabled={busy} onClick={() => send({ kind: "cancel" })}>
			<Trans>Cancel this run</Trans>
		</Button>
	);
	const switchModel = modelSwitch && (
		<SwitchModel from={modelSwitch} busy={busy} onChoose={(choice) => send({ kind: "switch", choice })} />
	);
	const waiting = modelSwitch?.groups.length === 1 ? modelSwitch.groups[0]?.letter : null;
	const at = run.steps.find((s) => s.position === stoppedAt);
	const step = at && stepNameOf(run, at);
	const provider = pause?.kind === "provider-limit" ? pause.provider : null;
	const until = pause?.kind === "provider-limit" && pause.until ? resetTime(time, pause.until) : null;
	const problem = job.isError || latest.isError;
	const keepDraft = (problem || stale) && !!posting && current();
	return (
		<div className="grid min-w-0 gap-2" aria-busy={busy}>
			{status === "completed" && (
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
					{delivered.resumeId && (
						<Link
							className={buttonVariants({ variant: "link", size: "sm" })}
							to="/builder/$resumeId"
							params={{ resumeId: delivered.resumeId }}
							search={{ applicationId }}
							target="_blank"
							rel="noopener"
						>
							<Trans>Open resume</Trans>
						</Link>
					)}
					{delivered.targetingNote && application?.targetingNotes && (
						<TargetingNoteButton variant="link" application={application} notes={application.targetingNotes} />
					)}
					{run.steps.some(({ display: { summaryCode: did } }) => did?.code === "answers" && did.drafted > 0) && (
						<Link
							className={buttonVariants({ variant: "link", size: "sm" })}
							to="/dashboard/applications/$applicationId/{-$tab}"
							params={{ applicationId, tab: "apply" }}
						>
							<Trans>Read the answers</Trans>
						</Link>
					)}
					{allowed && canBuild && <Rebuild busy={busy} queue={() => send({ kind: "rebuild" })} />}
				</div>
			)}
			{status === "failed" && (
				<div className="grid gap-1 rounded-md border border-line bg-danger-soft p-3">
					<h4 className="font-semibold text-danger-text">{step ? t`${step} failed` : t`Build failed`}</h4>
					<p>
						{failureText(display)} {keptSteps(run)}{" "}
						{step && allowed && t`Retry starts at ${step} with what this build read at the start.`}{" "}
						{allowed && canBuild && t`Start over reads your resume, length and facts again.`}
					</p>
					{allowed && (
						<div className="mt-1 flex flex-wrap gap-2">
							<Button size="sm" disabled={busy} onClick={() => send({ kind: "retry" })}>
								<Trans>Retry</Trans>
							</Button>
							{switchModel}
							{canBuild && (
								<Button size="sm" variant="secondary" disabled={busy} onClick={() => send({ kind: "start-over" })}>
									<Trans>Start over</Trans>
								</Button>
							)}
						</div>
					)}
				</div>
			)}
			{status === "paused" && (
				<div className="grid gap-2 rounded-md border border-line bg-warn-soft p-3">
					{pause?.kind === "provider-limit" ? (
						<>
							<h4 className="font-semibold text-warn-text">
								{provider ? t`Waiting for ${provider}` : t`Waiting for the provider`}
							</h4>
							<p>
								{until
									? t`Nothing is needed from you. I go on at ${until} when the limit resets.`
									: t`Nothing is needed from you. I go on when the limit resets.`}{" "}
								{allowed &&
									modelSwitch &&
									(waiting
										? t`To go on sooner, give reviewer ${waiting} another model.`
										: t`To go on sooner, switch the model.`)}
							</p>
							{allowed && (
								<div className="flex flex-wrap gap-2">
									<Button size="sm" disabled={busy} onClick={() => send({ kind: "resume" })}>
										<Trans>Resume now</Trans>
									</Button>
									{switchModel}
									{canceled}
								</div>
							)}
						</>
					) : (
						<>
							<h4 className="font-semibold text-warn-text">{pause?.posting ? t`Needs the posting` : t`Needs input`}</h4>
							<p>{pause && pauseText(pause)}</p>
							{(allowed || keepDraft) && pause?.posting && (
								<label htmlFor={postingId} className="grid gap-1 font-medium">
									<Trans>Posting text or link</Trans>
									<Textarea
										id={postingId}
										rows={3}
										className="bg-raised font-normal"
										placeholder={t`Paste the posting here`}
										value={posting}
										disabled={busy}
										onChange={(event) => setPosting(event.target.value)}
									/>
								</label>
							)}
							{allowed && (
								<div className="flex flex-wrap gap-2">
									{pause?.posting && (
										<Button
											size="sm"
											disabled={busy || !posting.trim()}
											onClick={() => send({ kind: "resume", input: posting.trim() })}
										>
											<Trans context="Button that goes on with a paused run">Resume</Trans>
										</Button>
									)}
									{pause?.posting && (
										<Button size="sm" variant="secondary" disabled={busy} onClick={() => send({ kind: "resume" })}>
											<Trans>Use saved posting</Trans>
										</Button>
									)}
									{canceled}
								</div>
							)}
						</>
					)}
				</div>
			)}
			{allowed && (status === "running" || status === "queued") && <div>{canceled}</div>}
			{problem && (
				<div role="alert">
					<Trans>Couldn't check this application.</Trans>{" "}
					<Button
						size="sm"
						variant="link"
						onClick={() => {
							void job.refetch();
							void latest.refetch();
						}}
					>
						<Trans>Try again</Trans>
					</Button>
				</div>
			)}
			{mutation.isError && !showRefusalToast(mutation.variables, mutation.error) && (
				<p role="alert" className="text-danger-text">
					{actionError(mutation.error, mutation.variables)}
				</p>
			)}
		</div>
	);
}

// Application builds put Rebuild beside the heading. Inline conversations keep it with the results.
export const RebuildSlot = createContext<HTMLSpanElement | null>(null);

/** Whether a new build can start here: the server and the account build, with a tested connection. */
function useCanBuild() {
	const { flags } = useRouteContext({ strict: false });
	const profile = useQuery(orpc.career.profile.queryOptions());
	const { hasUsableProvider } = useHasUsableAiProvider();
	return !!flags?.builtInBuilds && profile.isSuccess && profile.data.builtInBuilds && hasUsableProvider;
}

type RebuildProps = { busy: boolean; queue: () => void };

function Rebuild({ busy, queue }: RebuildProps) {
	const slot = use(RebuildSlot);
	if (slot)
		return createPortal(
			<button type="button" className="hover:underline disabled:opacity-50" disabled={busy} onClick={queue}>
				<Trans>Rebuild</Trans>
			</button>,
			slot,
		);
	return (
		<Button size="sm" variant="secondary" disabled={busy} onClick={queue}>
			<Trans>Rebuild</Trans>
		</Button>
	);
}
