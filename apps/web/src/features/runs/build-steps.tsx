import type { Build } from "./queries";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import { BuildActions, resetTime } from "./build-actions";
import { isReview, isSearch } from "./queries";
import { reviewerNote, stepNameOf, stepSummary } from "./words";
import { List } from "@/components/calm/list-row";
import { useCareerTime } from "@/features/career/shared";

type Step = Build["steps"][number];
function duration(ms: number | null) {
	if (ms === null) return null;
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	if (hours) return t`${hours} h ${rest} min`;
	if (minutes) return t`${minutes} min`;
	return ms < 1000 ? t`Under 1 s` : t`${seconds} s`;
}

function stateOf(run: Build) {
	const search = isSearch(run);
	return {
		completed: [search || isReview(run) ? t`Finished` : t`Built`, "check-circle", "text-success-text"],
		running: [search ? t`Searching` : isReview(run) ? t`Reviewing` : t`Building`, "circle-notch", "text-accent-text"],
		paused: [t`Paused`, "pause-circle", "text-warn-text"],
		failed: [t`Failed`, "x-circle", "text-danger-text"],
		canceled: [t`Canceled`, "x-circle", "text-ink-3"],
		queued: [t`Queued`, "package", "text-ink-2"],
	} as const satisfies Record<Build["status"], readonly [string, string, string]>;
}

type BuildProgressProps = { run: Build; card?: boolean };

export function BuildProgress({ run, card }: BuildProgressProps) {
	const time = useCareerTime();
	const { durationMs, finishedAt, stoppedAt, kept } = run.display;
	const [label, icon, color] = stateOf(run)[run.status];
	const total = run.steps.length;
	const done = kept.length;
	const current = stoppedAt ?? run.steps.find((s) => s.status === "running")?.position;
	const number = current === undefined ? null : current + 1;
	const progress = number === null ? t`${done} of ${total} steps` : t`at step ${number} of ${total}`;
	// A review's own page says only where it stopped; the saved review carries its date.
	const finished = !isReview(run) && finishedAt && time.when(finishedAt);
	const at = run.steps.find((step) => step.position === stoppedAt);
	const stopped = card && stoppedAt !== null ? (at ? stepNameOf(run, at) : t`Not recorded`) : null;
	const pause = run.display.pause;
	const reset =
		card && pause?.kind === "provider-limit"
			? pause.until
				? t`goes on at ${resetTime(time, pause.until)}`
				: t`Reset time not recorded`
			: null;
	return (
		<div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]/5 text-ink-2">
			<span className={cn("inline-flex items-center gap-1 font-medium", color)}>
				<Icon
					name={icon}
					filled={run.status !== "running"}
					size={16}
					className={run.status === "running" ? "motion-safe:animate-spin" : ""}
				/>
				{label}
			</span>
			<span>
				{[progress, stopped, reset, duration(durationMs), finished && t`finished ${finished}`]
					.filter(Boolean)
					.join(" · ")}
			</span>
		</div>
	);
}

const columns =
	"grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 @min-[440px]:grid-cols-[minmax(0,1fr)_minmax(0,27%)_4.5rem]";
/** Steps of every procedure that never ask a model, and those that ask one only when the work needs it. */
const NEVER_ASK = new Set([
	"setup",
	"find",
	"read",
	"mechanical_draft",
	"mechanical_editor",
	"mechanical_triage",
	"finish",
]);
const MAY_ASK = new Set(["fit_draft", "fit_editor", "fit_triage", "shortlist", "answers"]);
const ranWithoutModel = ({ key, status, display }: Step) =>
	NEVER_ASK.has(key) || (status === "done" && (MAY_ASK.has(key) || display.summaryCode?.code === "skipped"));

type StepRowProps = { step: Step; run: Build };

function StepRow({ step, run }: StepRowProps) {
	const [opened, setOpen] = useState(false);
	const { model, durationMs, members } = step.display;
	// A review shows its reviewers while they work or where it stopped; the saved review lists them after that.
	const review = isReview(run);
	const open = review ? step.status !== "done" : opened;
	const summary = stepSummary(step.display);
	const stopped = run.display.stoppedAt === step.position;
	const state = stopped
		? run.status
		: step.status === "done"
			? "completed"
			: step.status === "pending" || step.status === "stale"
				? "queued"
				: step.status;
	const [word, icon, color] = stateOf(run)[state];
	const title = (
		<>
			<Icon
				name={icon}
				filled={review && state !== "running" && state !== "queued"}
				size={16}
				className={cn("mt-0.5 shrink-0", color)}
			/>
			<span className="text-ink-3 tabular-nums">{step.position + 1}</span>
			<span>{stepNameOf(run, step)}</span>
			<span className="sr-only">{state === "completed" ? t`Done` : word}</span>
		</>
	);
	return (
		<div role="listitem" className="border-t border-line py-2">
			<div className={columns}>
				<div className="min-w-0">
					{members.length && !review ? (
						<button
							type="button"
							className="flex items-start gap-1.5 text-start font-medium text-accent-text hover:underline"
							aria-expanded={open}
							onClick={() => setOpen(!open)}
						>
							{title}
							<Icon name={open ? "caret-up" : "caret-down"} className="mt-1 shrink-0" size={13} />
						</button>
					) : (
						<div className="flex items-start gap-1.5 font-medium">{title}</div>
					)}
					{summary && <p className="ps-6 text-ink-2">{summary}</p>}
				</div>
				<span
					className={cn(
						"col-start-1 ps-6 text-xs text-ink-2 @min-[440px]:col-start-2 @min-[440px]:ps-0",
						model && "font-mono",
					)}
				>
					<span className="sr-only">
						<Trans>Model</Trans>{" "}
					</span>
					{model ??
						(members.length
							? members.map((m) => m.letter).join(" · ")
							: ranWithoutModel(step)
								? t`No model`
								: t`Not recorded`)}
				</span>
				<span className="col-start-2 row-start-1 text-end text-ink-2 tabular-nums @min-[440px]:col-start-3">
					<span className="sr-only">
						<Trans context="How long a build step took">Time</Trans>{" "}
					</span>
					{duration(durationMs) ?? t`Unknown`}
				</span>
			</div>
			{open &&
				members.map((member) => {
					const verdict = member.verdict && { yes: t`Yes`, no: t`No`, maybe: t`Maybe` }[member.verdict];
					const score = member.score;
					const note = reviewerNote(member);
					const result =
						member.status === "limited"
							? t`Provider limit`
							: member.status === "failed"
								? t`Failed`
								: member.status === "reading"
									? t({ context: "A reviewer is reading the resume now", message: "Reading" })
									: t`Reviewed`;
					return (
						<div key={member.letter} className={cn(columns, "mt-1 rounded-sm bg-sunken py-1.5 ps-6 pe-2")}>
							<div>
								<strong>{member.letter}</strong>
								{" · "}
								{[score === null ? null : t`${score}%`, verdict ?? result].filter(Boolean).join(" · ")}
								{note &&
									(member.status !== "limited" ||
										(!review && stopped && run.display.pause?.kind === "provider-limit")) && (
										<p className="text-ink-2">{note}</p>
									)}
							</div>
							<span className="col-span-2 font-mono text-xs text-ink-2">{member.model ?? t`Not recorded`}</span>
						</div>
					);
				})}
		</div>
	);
}

type BuildStepsProps = {
	run: Build;
	inline?: boolean;
	stale?: boolean;
	/** What can be done with the run, in place of a build's own actions. */
	children?: ReactNode;
};

export function BuildSteps({ run, inline = false, stale = false, children }: BuildStepsProps) {
	const pending = run.steps.filter(
		(s) => s.status === "pending" && s.startedAt === null && s.position !== run.display.stoppedAt,
	);
	const first = (pending[0]?.position ?? 0) + 1;
	const last = (pending.at(-1)?.position ?? 0) + 1;
	const labels = pending.map((s) => stepNameOf(run, s)).join(", ");
	const actions = children ?? (
		<BuildActions
			key={run.id + run.status + (run.status === "paused" ? run.updatedAt.getTime() : "")}
			run={run}
			stale={stale}
			inline={inline}
		/>
	);
	return (
		<div className="@container grid min-w-0 gap-3 text-[13px]/5 wrap-anywhere text-ink">
			{!inline && <BuildProgress run={run} />}
			{run.status === "failed" && actions}
			<div>
				<div aria-hidden className={cn(columns, "hidden pb-1 text-xs text-ink-3 @min-[440px]:grid")}>
					<span>
						<Trans>Step</Trans>
					</span>
					<span>
						<Trans>Model</Trans>
					</span>
					<span className="text-end">
						<Trans context="How long a build step took">Time</Trans>
					</span>
				</div>
				<List
					role="list"
					aria-label={isSearch(run) ? t`Search steps` : isReview(run) ? t`Review steps` : t`Build steps`}
					tight
				>
					{run.steps
						.filter((s) => !pending.includes(s))
						.map((s) => (
							<StepRow key={s.position} step={s} run={run} />
						))}
					{pending.length > 0 && (
						<div role="listitem" className="flex items-center gap-2 border-t border-line py-2 text-ink-3">
							<Icon name="circle-dashed" size={16} className="shrink-0" />
							{pending.length > 1 && last - first + 1 === pending.length
								? t`Steps ${first} to ${last} haven't started.`
								: t`Not started: ${labels}`}
						</div>
					)}
				</List>
			</div>
			{run.status !== "failed" && actions}
		</div>
	);
}
