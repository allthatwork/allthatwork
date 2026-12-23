import type { Fact, SavedData, SavedItem } from "../hooks";
import type { PrepareTabProps } from "./prepare";
import type { Build } from "@/features/runs/queries";
import type { InterviewTimelineEntry } from "@reactive-resume/schema/applications/data";
import type { FactCategory, InterviewReview as ReviewData } from "@reactive-resume/schema/career";
import type { RunFailureCode } from "@reactive-resume/schema/runs";
import type { ReactNode } from "react";
import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { Badge } from "@reactive-resume/ui/components/badge";
import { Button, buttonVariants } from "@reactive-resume/ui/components/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@reactive-resume/ui/components/dialog";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Label } from "@reactive-resume/ui/components/label";
import { NativeSelect } from "@reactive-resume/ui/components/native-select";
import { Skeleton } from "@reactive-resume/ui/components/skeleton";
import { Textarea } from "@reactive-resume/ui/components/textarea";
import { toast } from "@reactive-resume/ui/components/toast";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { latest, useDefaultProvider, useSavedItems } from "../hooks";
import { CATEGORIES, categoryLabel } from "../knowledge/fact-categories";
import { CareerLoadError } from "../load-state";
import { useCareerTime, useNow } from "../shared";
import { AiNotice } from "./fit";
import { List, ListRow } from "@/components/calm/list-row";
import { SectionHeading } from "@/components/calm/section-heading";
import { Combobox } from "@/components/ui/combobox";
import { applicationDetailQueryKey } from "@/features/applications/queries";
import { keptSteps, resetTime } from "@/features/runs/build-actions";
import { BuildSteps } from "@/features/runs/build-steps";
import { detailKey, refreshReports } from "@/features/runs/build-updates";
import { active, showReview, useBuildScope, useLatestReview, useReviewRun } from "@/features/runs/queries";
import { failureText, percentages, stepNameOf } from "@/features/runs/words";
import { useConfirm } from "@/hooks/use-confirm";
import { toastError } from "@/libs/error-message";
import { resolveLocale } from "@/libs/locale";
import { client, orpc } from "@/libs/orpc/client";

type Review = SavedItem & { data: SavedData<"interview-review"> };

export const isInterviewReview = (item: SavedItem | undefined): item is Review =>
	item?.data.kind === "interview-review";

type ReviewHeadingProps = { note?: ReactNode; action?: ReactNode };

function ReviewHeading({ note, action }: ReviewHeadingProps) {
	return (
		<SectionHeading id="review" className="scroll-mt-20" note={note} action={action}>
			<Trans>Resume review</Trans>
		</SectionHeading>
	);
}

type AddInterviewProps = Pick<PrepareTabProps, "go">;

/** What Interview prep shows without a round, which the plan and the review both need. */
export function AddInterview({ go }: AddInterviewProps) {
	return (
		<EmptyState
			title={t`Add an interview to plan for it`}
			description={
				<Trans>
					Once a round is scheduled, Interview prep builds a timed plan, your opening and the questions to ask, and
					reviews the resume you sent.
				</Trans>
			}
			action={
				<Button variant="secondary" onClick={() => go("prepare", { edit: "interview" })}>
					<Icon name="calendar-dot" size={18} />
					<Trans>Add an interview</Trans>
				</Button>
			}
		/>
	);
}

// ---- The section under the plan ----

type InterviewReviewProps = Pick<PrepareTabProps, "application" | "go" | "onEditDetails"> & {
	interview: InterviewTimelineEntry;
	/** Shows only a review or a run that is there, where the tab is about something else or already says what's missing. */
	existing?: boolean;
};

/** The review of the resume that was sent: how to start it, its steps while it works, and what it found. */
export function InterviewReview(props: InterviewReviewProps) {
	const newest = useLatestReview(props.application.id);
	const run = newest.data;
	// A run is followed from when it's seen unfinished until a newer one, so its end stays on screen until its review is.
	const [followed, setFollowed] = useState<string | null>(null);
	if (run && run.id !== followed && run.status !== "completed" && run.status !== "canceled") setFollowed(run.id);
	if (run && run.id === followed) return <FollowedReview key={run.id} id={run.id} {...props} />;
	// Without the list, whether a review is on its way isn't known, so none is offered.
	const unread = newest.isError && run === undefined;
	return (
		<ReviewSection
			run={null}
			checking={newest.isPending || unread}
			onRetryLoad={unread ? () => void newest.refetch() : undefined}
			{...props}
		/>
	);
}

type FollowedReviewProps = InterviewReviewProps & { id: string };

function FollowedReview({ id, ...props }: FollowedReviewProps) {
	const { run, data, dataUpdatedAt, isPending, isError, refetch } = useReviewRun(id);
	const [endedAt, setEndedAt] = useState<number | null>(null);
	if (run?.status === "completed" && endedAt === null) setEndedAt(dataUpdatedAt);
	return (
		<ReviewSection
			run={run ?? data ?? null}
			checking={isPending}
			endedAt={endedAt}
			onRetryLoad={isError ? () => void refetch() : undefined}
			{...props}
		/>
	);
}

/** Failures that trying the same run again can't fix: it keeps what it read at the start. */
const NEEDS_NEW_RUN: ReadonlySet<RunFailureCode | null> = new Set([
	"review-resume-gone",
	"review-resume-changed",
	"review-interview-gone",
	"review-no-resume",
	"procedure-changed",
	"procedure-gone",
]);
/** The interview a run reads for, once its first step has saved it. */
const interviewOf = (run: Build) => (run.steps[0]?.output as { interviewId?: unknown } | null)?.interviewId;

type Missing = "no-connection" | "no-posting" | "no-resume" | "no-interview";
const isMissing = (value: unknown): value is Missing =>
	value === "no-connection" || value === "no-posting" || value === "no-resume" || value === "no-interview";

type ReviewSectionProps = InterviewReviewProps & {
	run: Build | null;
	/** The newest run isn't read yet, so whether one is on its way isn't known. */
	checking: boolean;
	/** When this page learned that the run ended. */
	endedAt?: number | null;
	onRetryLoad?: (() => void) | undefined;
};

function ReviewSection({
	application,
	interview,
	run,
	checking,
	endedAt = null,
	onRetryLoad,
	existing,
	go,
	onEditDetails,
}: ReviewSectionProps) {
	const time = useCareerTime();
	const now = useNow();
	const saved = useSavedItems(application.id);
	const review = latest(saved.data, "interview-review", interview.id);
	const changed = useChangedSince(review, application.id);
	const connection = useDefaultProvider();
	const documents = useQuery(orpc.documents.list.queryOptions({ input: { trashed: false } }));
	const cache = useQueryClient();
	const { accountId, generation, current } = useBuildScope();
	// "Review again" with something missing asks for it above the review that is there.
	const [asking, setAsking] = useState(false);

	const sent = !!application.sentResumeVersionId;
	const pickedId = review?.data.resume.id;
	// A review of a picked resume is made again from the same one while it exists.
	const again = !sent && documents.data?.some(({ id }) => id === pickedId) ? pickedId : undefined;
	const live: Missing | null =
		!connection.isUnavailable && !connection.provider
			? "no-connection"
			: !application.jobDescription?.trim()
				? "no-posting"
				: !sent && !again
					? "no-resume"
					: null;
	// What the server refused for counts until one of the things it checks changes here.
	const checked = JSON.stringify([
		connection.provider?.id,
		application.jobDescription,
		application.sentResumeVersionId,
		interview.id,
	]);
	const [refused, setRefused] = useState<{ reason: Missing; checked: string } | null>(null);
	const missing = refused?.checked === checked ? refused.reason : live;

	const start = useMutation({
		meta: { noInvalidate: true },
		networkMode: "always",
		retry: false,
		mutationFn: (resumeId: string | undefined) =>
			client.career.startInterviewReview(
				{
					applicationId: application.id,
					interviewId: interview.id,
					locale: resolveLocale(i18n.locale),
					...(resumeId ? { resumeId } : {}),
				},
				{ context: { accountId } },
			),
		onSuccess: async (started) => {
			if (!current()) return;
			await showReview(cache, generation, application.id, started);
			setAsking(false);
			setRefused(null);
		},
		onError: (error) => {
			if (!current()) return;
			const reason = error instanceof ORPCError ? error.data?.reason : undefined;
			if (isMissing(reason)) {
				setRefused({ reason, checked });
				setAsking(true);
			} else
				toastError(error, t`Couldn't start the review. Try again.`, {
					allowServerMessage: true,
					byCode: { CONFLICT: t`A review of this application is already on its way.` },
				});
			// The page was behind: another window changed the job, a resume or a connection, or started a review.
			void Promise.all([
				cache.invalidateQueries({ queryKey: ["builds", generation, "latest", application.id] }),
				cache.invalidateQueries({ queryKey: applicationDetailQueryKey(application.id) }),
				cache.invalidateQueries({ queryKey: orpc.documents.list.key() }),
				cache.invalidateQueries({ queryKey: orpc.aiProviders.list.key() }),
			]);
		},
	});

	const inProgress = !!run && (active(run.status) || run.status === "paused");
	// The review is saved with the run's end, but this page reads it a moment later.
	const settling =
		endedAt !== null && saved.dataUpdatedAt <= endedAt && !(run && review && review.createdAt >= run.createdAt);
	const readFor = run && interviewOf(run);
	const failed = run?.status === "failed" && (!readFor || readFor === interview.id);
	const over = failed && NEEDS_NEW_RUN.has(run.display.failureCode);
	const startable = !checking && !inProgress && !settling;
	const showRun = !!run && (inProgress || settling || failed);
	if (existing && !review && !showRun) return null;

	// Where a failed run offers Retry, it goes beside it: a run keeps the resume and the connections it started with.
	const canRetry = failed && !over;
	const reviewAgain = startable && (!!review || canRetry) && live !== "no-connection" && !asking && (
		<Button
			size="sm"
			variant={changed && !canRetry ? "secondary" : "ghost"}
			loading={start.isPending}
			onClick={() => (missing ? setAsking(true) : start.mutate(again))}
		>
			<Icon name="sparkle" size={16} />
			<Trans>Review again</Trans>
		</Button>
	);
	const today = review && time.day(review.createdAt) === time.day(now);
	return (
		<section aria-labelledby="review" className="pt-4">
			<ReviewHeading
				note={review && (today ? t`today, ${time.time(review.createdAt)}` : time.date(review.createdAt))}
				action={!changed && !canRetry && reviewAgain}
			/>
			{showRun && (
				<div className={cn(review && "pb-6")}>
					<BuildSteps run={run}>
						<ReviewActions
							key={run.id + run.status}
							run={run}
							startsOver={over}
							again={canRetry && reviewAgain}
							stale={!!onRetryLoad}
						/>
					</BuildSteps>
				</div>
			)}
			{settling && saved.isError && <CareerLoadError onRetry={() => void saved.refetch()} />}
			{checking && !review && !onRetryLoad && <Skeleton className="h-40 rounded-xl" />}
			{onRetryLoad && (
				<div role="alert" className="py-2 text-sm">
					<Trans>Couldn't load the review's steps.</Trans>{" "}
					<Button size="sm" variant="link" onClick={onRetryLoad}>
						<Trans>Try again</Trans>
					</Button>
				</div>
			)}
			{startable && (asking || (!review && !canRetry)) && (
				<div className={cn(failed && "pt-4", review && "pb-6")}>
					<StartReview
						application={application}
						missing={missing}
						busy={start.isPending}
						onStart={(resumeId) => start.mutate(resumeId)}
						go={go}
						onEditDetails={onEditDetails}
					/>
				</div>
			)}
			{review && (
				<>
					{changed && <Outdated facts={changed.facts} action={!canRetry && reviewAgain} />}
					<ReviewResult review={review} application={application} go={go} onEditDetails={onEditDetails} />
				</>
			)}
		</section>
	);
}

type StartReviewProps = Pick<InterviewReviewProps, "application" | "go" | "onEditDetails"> & {
	missing: Missing | null;
	busy: boolean;
	onStart: (resumeId?: string) => void;
};

/** Nothing starts on its own: the button, or the one thing the review still needs. */
function StartReview({ application, missing, busy, onStart, go, onEditDetails }: StartReviewProps) {
	const time = useCareerTime();
	switch (missing) {
		case "no-connection":
			return <AiNotice needs={<Trans>The resume review needs AI.</Trans>} />;
		case "no-interview":
			return <AddInterview go={go} />;
		case "no-posting":
			return (
				<EmptyState
					title={t`Add the job posting first`}
					description={<Trans>The reviewers read your resume against what the posting asks for.</Trans>}
					action={
						<Button variant="secondary" onClick={onEditDetails}>
							<Trans>Add posting</Trans>
						</Button>
					}
				/>
			);
		case "no-resume":
			return <PickResume application={application} busy={busy} onStart={onStart} />;
		case null: {
			const date = application.appliedAt && time.recordedDate(application.appliedAt);
			return (
				<EmptyState
					title={t`See how the resume you sent holds up`}
					description={
						date ? (
							<Trans>
								Reviewers read it against the posting, then compare it with your Knowledge. You get talking points, the
								gaps with an honest answer, and what changed since {date}.
							</Trans>
						) : (
							<Trans>
								Reviewers read it against the posting, then compare it with your Knowledge. You get talking points, the
								gaps with an honest answer, and what changed since you sent it.
							</Trans>
						)
					}
					action={<StartButton busy={busy} onClick={() => onStart()} />}
				/>
			);
		}
	}
}

type StartButtonProps = { busy: boolean; disabled?: boolean; onClick: () => void };

function StartButton({ busy, disabled = false, onClick }: StartButtonProps) {
	return (
		<Button variant="secondary" loading={busy} disabled={disabled} onClick={onClick}>
			<Icon name="sparkle" size={18} />
			<Trans>Start the review</Trans>
		</Button>
	);
}

type PickResumeProps = Pick<StartReviewProps, "application" | "busy" | "onStart">;

function PickResume({ application, busy, onStart }: PickResumeProps) {
	const id = useId();
	const time = useCareerTime();
	const documents = useQuery(orpc.documents.list.queryOptions({ input: { trashed: false } }));
	const [chosen, setChosen] = useState<string | null>(null);
	const resumes = (documents.data ?? [])
		.filter((document) => document.type === "resume")
		.toSorted((a, b) => a.name.localeCompare(b.name, i18n.locale));
	// The resume linked to this job is the likeliest one.
	const value = resumes.find((resume) => resume.id === (chosen ?? application.resumeId))?.id ?? null;
	if (documents.isPending) return <Skeleton className="h-40 rounded-xl" />;
	if (documents.isError) return <CareerLoadError onRetry={() => void documents.refetch()} />;
	return (
		<EmptyState
			title={t`Which resume did you send?`}
			description={<Trans>No sent resume is saved for this application. Pick the resume you sent to review it.</Trans>}
			action={<StartButton busy={busy} disabled={!value} onClick={() => value && onStart(value)} />}
		>
			<div className="mt-2 grid w-full max-w-[360px] gap-1.5 text-start">
				<Label htmlFor={id}>
					<Trans>Resume you sent</Trans>
				</Label>
				<Combobox
					id={id}
					className="w-full"
					disabled={busy || !resumes.length}
					placeholder={resumes.length ? t`Choose a resume` : t`No resumes yet`}
					value={value}
					onValueChange={(next) => next && setChosen(next)}
					options={resumes.map((resume) => ({
						value: resume.id,
						textValue: resume.name,
						keywords: [resume.name],
						label: (
							<span className="flex min-w-0 flex-1 items-center gap-2.5">
								<span className="min-w-0 flex-1 truncate">{resume.name}</span>
								<span className="shrink-0 text-xs text-ink-3">{t`Edited ${time.date(resume.updatedAt)}`}</span>
							</span>
						),
					}))}
				/>
			</div>
		</EmptyState>
	);
}

// ---- While it works, waits or has failed ----

type ReviewActionsProps = {
	run: Build;
	/** Retry can't fix this failure: what starts a new review shows below instead. */
	startsOver: boolean;
	/** Starts a new review instead, beside Retry. */
	again: ReactNode;
	/** The run couldn't be read again, so what it shows may be old. */
	stale: boolean;
};

function ReviewActions({ run, startsOver, again, stale }: ReviewActionsProps) {
	const { id, applicationId, status, display } = run;
	const time = useCareerTime();
	const confirm = useConfirm();
	const cache = useQueryClient();
	const { accountId, generation, current } = useBuildScope();
	const mutation = useMutation({
		meta: { noInvalidate: true },
		networkMode: "always",
		retry: false,
		mutationFn: async (action: "retry" | "resume" | "cancel") => {
			if (
				action === "cancel" &&
				!(await confirm(t`Cancel this run?`, {
					description: t`This stops the review. What it found so far isn't saved.`,
					confirmText: t`Cancel this run`,
					cancelText: t`Keep reviewing`,
					variant: "danger",
				}))
			)
				return;
			if (current()) await client.runs[action]({ id }, { context: { accountId } });
		},
		onError: (error) => {
			if (current())
				toastError(error, t`Couldn't update the review. Try again.`, {
					byCode: { CONFLICT: t`The review changed since. Check its steps before trying again.` },
				});
		},
		onSettled: async () => {
			if (!current()) return;
			await Promise.all([
				cache.invalidateQueries({ queryKey: detailKey(generation, id) }),
				cache.invalidateQueries({ queryKey: ["builds", generation, "latest", applicationId] }),
				refreshReports(cache),
			]);
		},
	});
	const busy = stale || mutation.isPending;
	const cancel = (
		<Button size="sm" variant="link" disabled={busy} onClick={() => mutation.mutate("cancel")}>
			<Trans>Cancel this run</Trans>
		</Button>
	);
	if (active(status))
		return (
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
				<p className="text-ink-2">
					<Trans>
						You can leave this page. {ASSISTANT_NAME} posts in this job's conversation when the review is ready.
					</Trans>
				</p>
				{cancel}
			</div>
		);
	if (status === "failed") {
		const at = run.steps.find((step) => step.position === display.stoppedAt);
		const step = at && stepNameOf(run, at);
		const number = at && at.position + 1;
		return (
			<div className="grid gap-1 rounded-md border border-line bg-danger-soft p-3">
				<h4 className="font-semibold text-danger-text">{step ? t`${step} failed` : t`The review failed`}</h4>
				<p>
					{[failureText(display), ...(startsOver ? [] : [keptSteps(run), number && t`Retry starts at step ${number}.`])]
						.filter(Boolean)
						.join(" ")}
				</p>
				{!startsOver && (
					<div className="mt-1 flex flex-wrap gap-2">
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => mutation.mutate("retry")}>
							<Trans>Retry</Trans>
						</Button>
						{again}
					</div>
				)}
			</div>
		);
	}
	if (status !== "paused") return null;
	const { pause } = display;
	const limit = pause?.kind === "provider-limit" ? pause : null;
	const provider = limit?.provider;
	const until = limit?.until ? resetTime(time, limit.until) : null;
	return (
		<div className="grid gap-2 rounded-md border border-line bg-warn-soft p-3">
			<h4 className="font-semibold text-warn-text">
				{provider ? t`Waiting for ${provider}` : t`Waiting for the provider`}
			</h4>
			<p>
				{until
					? t`Nothing is needed from you. I go on at ${until} when the limit resets.`
					: t`Nothing is needed from you. I go on when the limit resets.`}
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" variant="secondary" disabled={busy} onClick={() => mutation.mutate("resume")}>
					<Trans>Resume now</Trans>
				</Button>
				{cancel}
			</div>
		</div>
	);
}

// ---- What it found ----

const useFacts = (applicationId: string) => {
	const query = useQuery(orpc.career.facts.queryOptions({ input: { applicationId } }));
	return { ...query, facts: query.data?.filter((fact) => fact.status !== "forgotten") };
};

/**
 * What changed in Knowledge since a review, or null. An outdated review can also mean that the application changed, and a
 * fact's `updatedAt` moves with its group, so facts go by when they were added and corrected.
 */
function useChangedSince(review: Review | undefined, applicationId: string) {
	const { facts = [] } = useFacts(applicationId);
	const stories = useQuery(orpc.career.stories.queryOptions({ input: { applicationId } }));
	if (!review?.outdated) return null;
	const since = (date: Date | string) => new Date(date) > review.createdAt;
	const count = facts.filter((fact) => since(fact.createdAt) || fact.revisions.some(({ at }) => since(at))).length;
	return count || stories.data?.some((story) => since(story.updatedAt)) ? { facts: count } : null;
}

type OutdatedProps = { facts: number; action: ReactNode };

function Outdated({ facts: count, action }: OutdatedProps) {
	return (
		<div className="mb-3 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-sunken py-2 ps-3.5 pe-2.5 text-[13px]/[18px] text-ink-2">
			<Icon name="clock-counter-clockwise" size={18} className="text-ink-3" />
			<span className="min-w-0 flex-1">
				{count
					? plural(count, {
							one: "# fact changed in Knowledge since this review.",
							other: "# facts changed in Knowledge since this review.",
						})
					: t`Knowledge changed since this review.`}
			</span>
			{action}
		</div>
	);
}

const quiet = "text-[13px]/[18px] text-ink-3";
const row = "border-b border-line py-2.5 last:border-b-0";

type FactLinkProps = { id: string; className?: string; children: ReactNode };

function FactLink({ id, className, children }: FactLinkProps) {
	return (
		<Link
			to="/dashboard/career/knowledge/facts"
			search={{ highlight: id }}
			className={cn("hover:underline", className)}
		>
			{children}
		</Link>
	);
}

/** An ending that is a title, an initial or an abbreviation ("Dr.", "U.S.", "vs."), not the end of a sentence. */
const ABBREVIATED = /(?:^|\s)(?:\p{Lu}\p{Ll}{0,2}|Prof|vs|approx|(?:\p{L}\.)+\p{L})\.\s*$/u;

/** Its first sentence is what to do; the rest says why. */
function pointParts(text: string) {
	const sentences = Array.from(
		new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text),
		// The segmenter takes "today. 412 robots" as one sentence.
		(part) => part.segment.split(/(?<=[.!?]\s+)(?=\p{N})/u),
	).flat();
	const end = sentences.findIndex((sentence) => !ABBREVIATED.test(sentence));
	const first = end < 0 ? text : sentences.slice(0, end + 1).join("");
	const detail = text.slice(first.length).trim();
	return { title: detail ? first.trim().replace(/\.$/u, "") : text, detail };
}

const GAP_ORDER = ["open", "narrower", "closed"] as const;

type ReviewResultProps = Pick<InterviewReviewProps, "application" | "go" | "onEditDetails"> & {
	review: Review;
	readOnly?: boolean;
};

function ReviewResult({ review, application, readOnly = false, go, onEditDetails }: ReviewResultProps) {
	const { data } = review;
	const time = useCareerTime();
	const { facts, isError, refetch } = useFacts(application.id);
	const documents = useQuery(orpc.documents.list.queryOptions({ input: { trashed: false } }));
	const { source, name, id: pickedId } = data.resume;
	const resumeId = source === "sent" ? application.resumeId : pickedId;
	const version = source === "sent" ? application.sentResumeVersionId : null;
	const linked = documents.data?.some(({ id }) => id === resumeId) && (source === "picked" || version);
	const date = time.date(data.resume.date);
	const gapLabel = {
		open: [t`Still open`, "text-warn-text"],
		narrower: [t({ context: "A gap the user has partly closed", message: "Narrower" }), "text-ink"],
		closed: [t({ context: "A gap the user has closed", message: "Closed" }), "text-ink-3"],
	} as const;
	// The notice links here: the plan above is a screen long, and the review loads after the page has opened.
	useEffect(() => {
		if (window.location.hash === "#review") document.getElementById("review")?.scrollIntoView();
	}, []);
	const gaps = GAP_ORDER.flatMap((status) => data.gaps.filter((gap) => gap.status === status));
	return (
		<>
			<p className="t-body text-ink">{data.headline}</p>
			<p className={cn("flex flex-wrap items-center gap-x-1.5 pt-1", quiet)}>
				<Icon name="file-text" size={16} />
				{linked && resumeId ? (
					<Link
						to="/builder/$resumeId"
						params={{ resumeId }}
						search={{ applicationId: application.id, ...(version ? { version } : {}) }}
						className={cn(buttonVariants({ variant: "link" }), "h-auto p-0 text-[13px]/[18px] text-accent-text")}
					>
						{name}
					</Link>
				) : (
					<span className="text-ink-2">{name}</span>
				)}
				<span>{source === "sent" ? t`sent ${date}` : t`edited ${date}`}</span>
			</p>
			{data.talkingPoints.length > 0 && (
				<>
					<h3 className="flex items-baseline gap-2 pt-6 pb-1 t-label">
						<Trans>Talking points</Trans>
					</h3>
					<ol>
						{data.talkingPoints.map((point, index) => {
							const { title, detail } = pointParts(point.text);
							return (
								<li key={point.text} className={cn("flex items-start gap-3.5", row)}>
									<span className="w-4 shrink-0 pt-[3px] text-end font-mono text-xs/4 font-medium text-ink-3">
										{i18n.number(index + 1)}
									</span>
									<div className="min-w-0 [overflow-wrap:anywhere]">
										<p className="t-row-title">{title}</p>
										{detail && <p className="text-sm/5 text-ink-2">{detail}</p>}
									</div>
								</li>
							);
						})}
					</ol>
				</>
			)}
			{gaps.length > 0 && (
				<>
					<h3 className="flex items-baseline gap-2 pt-6 pb-1 t-label">
						<Trans>Gaps and your honest answer</Trans>
					</h3>
					<ul>
						{gaps.map((gap) => {
							const [label, color] = gapLabel[gap.status];
							const cited = gap.factIds.flatMap((id) => facts?.find((fact) => fact.id === id) ?? []);
							return (
								<li
									key={gap.text}
									className={cn("grid items-start gap-x-3.5 gap-y-px @xl:grid-cols-[80px_minmax(0,1fr)]", row)}
								>
									<span className={cn("text-[13px]/[22px] font-medium", color)}>{label}</span>
									<div className="min-w-0 [overflow-wrap:anywhere]">
										<p className="t-row-title">{gap.text}</p>
										{(gap.answer || cited.length > 0) && (
											<p className="text-sm/5 text-ink-2">
												{gap.answer}
												{cited.map((fact) => (
													<span key={fact.id}>
														{" "}
														<FactLink id={fact.id} className="font-medium text-accent-text underline-offset-4">
															{fact.text}
														</FactLink>
													</span>
												))}
											</p>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				</>
			)}
			<div className="mt-6 border-t border-line">
				<Changes data={data} applicationId={application.id} facts={facts} failed={isError} onRetry={refetch} />
				<Reviewers data={data} />
				<Housekeeping
					review={review}
					application={application}
					facts={facts}
					readOnly={readOnly}
					go={go}
					onEditDetails={onEditDetails}
				/>
			</div>
		</>
	);
}

/** "7 facts and 1 story", or the one that isn't empty. */
const both = (first: string, second: string) => (first && second ? t`${first} and ${second}` : first || second);

type FoldProps = { title: string; line: string; children: ReactNode };

function Fold({ title, line, children }: FoldProps) {
	const id = useId();
	const [open, setOpen] = useState(false);
	return (
		<div className="border-b border-line">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen(!open)}
				className="group/fold relative isolate flex min-h-16 w-full items-center gap-3.5 py-2.5 text-start before:absolute before:-inset-x-3 before:inset-y-0 before:-z-10 before:rounded-md hover:before:bg-hover sm:min-h-(--row)"
			>
				<span className="flex min-w-0 flex-1 flex-col gap-px">
					<span className="t-row-title">{title}</span>
					<span className={quiet}>{line}</span>
				</span>
				<Icon
					name="caret-down"
					size={18}
					className="text-ink-3 transition-transform duration-quick group-aria-expanded/fold:rotate-180"
				/>
			</button>
			<div id={id} hidden={!open} className="pb-4">
				{open && children}
			</div>
		</div>
	);
}

/** A fact's text at a moment: what the first correction after it replaced. */
const textAt = (fact: Fact, at: string) =>
	fact.revisions
		.filter((revision) => new Date(revision.at) > new Date(at))
		.toSorted((a, b) => +new Date(a.at) - +new Date(b.at))[0]?.text ?? null;

type ChangesProps = {
	data: ReviewData;
	applicationId: string;
	facts: Fact[] | undefined;
	failed: boolean;
	onRetry: () => unknown;
};

function Changes({ data, applicationId, facts, failed, onRetry }: ChangesProps) {
	const time = useCareerTime();
	const all = useQuery(orpc.career.stories.queryOptions({ input: { applicationId } }));
	const changes = data.changes.flatMap((change) => {
		const fact = facts?.find(({ id }) => id === change.factId);
		return fact ? [{ ...change, fact }] : [];
	});
	const stories = data.storyIds.flatMap((id) => all.data?.find((story) => story.id === id) ?? []);
	if ((!facts && failed) || (!all.data && all.isError))
		return (
			<div className="border-b border-line py-4">
				<CareerLoadError onRetry={() => void Promise.all([onRetry(), all.refetch()])} />
			</div>
		);
	const more = data.changesNotShown;
	const factCount = changes.length + more;
	if (!factCount && !stories.length) return null;

	const counted = both(
		factCount ? plural(factCount, { one: "# fact", other: "# facts" }) : "",
		stories.length ? plural(stories.length, { one: "# story", other: "# stories" }) : "",
	);
	const outside = changes.filter((change) => change.quote === null).length + stories.length;
	// Whether the resume has the changes that aren't listed isn't recorded.
	const line = !outside
		? counted
		: factCount + stories.length === 1
			? t`${counted}, not in the resume`
			: more
				? t`${counted}, at least ${outside} of them not in the resume`
				: t`${counted}, ${outside} of them not in the resume`;
	const since = data.since ?? data.resume.date;
	const missing = <span className="text-[13px]/[22px] font-medium text-ink">{t`Not in the resume`}</span>;
	const changeRow = cn("grid gap-x-6 gap-y-px @xl:grid-cols-[minmax(0,1fr)_auto]", row);
	return (
		<Fold title={t`Changed since you sent it`} line={line}>
			<ul>
				{changes.map(({ fact, change, reason, quote }) => {
					const before = change === "changed" ? textAt(fact, since) : null;
					const date = time.date(change === "added" ? fact.createdAt : fact.updatedAt);
					return (
						<li key={fact.id} className={changeRow}>
							<div className="min-w-0 [overflow-wrap:anywhere]">
								<p className="t-row-title">
									<FactLink id={fact.id}>{fact.text}</FactLink>
								</p>
								<p className={quiet}>
									{before
										? t`When you sent it: “${before}”`
										: change === "added"
											? t`Added ${date}`
											: t`Changed ${date}`}
								</p>
								<p className="text-sm/5 text-ink-2">{reason}</p>
							</div>
							{quote === null ? (
								missing
							) : (
								<span className="text-[13px]/[22px] font-medium text-ink-3">
									<Trans>In the resume</Trans>
								</span>
							)}
						</li>
					);
				})}
				{stories.map((story) => {
					const title = story.data.title;
					const date = time.date(story.createdAt);
					return (
						<li key={story.id} className={changeRow}>
							<div className="min-w-0 [overflow-wrap:anywhere]">
								<p className="t-row-title">
									<Link
										to="/dashboard/career/knowledge/stories/{-$storyId}"
										params={{ storyId: story.id }}
										className="hover:underline"
									>
										{t`Story: ${title}`}
									</Link>
								</p>
								<p className={quiet}>{t`Added ${date}`}</p>
							</div>
							{missing}
						</li>
					);
				})}
			</ul>
			{more > 0 && (
				<div className="pt-1.5">
					<Link
						to="/dashboard/career/knowledge/facts"
						className={cn(buttonVariants({ variant: "link" }), "h-auto p-0 text-sm/5 text-accent-text")}
					>
						{plural(more, { one: "# more change in Knowledge", other: "# more changes in Knowledge" })}
					</Link>
				</div>
			)}
		</Fold>
	);
}

type ReviewersProps = { data: ReviewData };

function Reviewers({ data }: ReviewersProps) {
	const { reviewers, doubts } = data;
	if (!reviewers.length && !doubts.length) return null;
	const fits = reviewers.flatMap(({ fit }) => fit ?? []);
	const scores = percentages(fits);
	const verdicts = { yes: t`Yes`, no: t`No`, maybe: t`Maybe` };
	const line = [
		fits.length > 0 && t`Fit ${scores}`,
		doubts.length > 0 && plural(doubts.length, { one: "# doubt", other: "# doubts" }),
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<Fold title={t`What the reviewers said`} line={line || t`No answer`}>
			<ul>
				{reviewers.map(({ model, fit: score, verdict, independent }, index) => {
					const shared = reviewers.filter((other) => other.model === model).length > 1;
					const answered = score !== null || verdict !== null;
					return (
						<li
							// oxlint-disable-next-line react/no-array-index-key -- two reviewers can run the same model
							key={index}
							className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-1.5"
						>
							<span className="font-mono text-[13px]/[18px] [overflow-wrap:anywhere]">{model}</span>
							{answered && !independent && (
								<>
									<Badge variant="warn">
										<Icon name="warning" />
										<Trans>Not independent</Trans>
									</Badge>
									<span className={cn(quiet, "max-sm:order-last max-sm:w-full")}>
										{shared ? <Trans>Another reviewer uses it too</Trans> : <Trans>It also writes your resumes</Trans>}
									</span>
								</>
							)}
							<span className="ms-auto text-sm/5 tabular-nums">
								{answered ? (
									<>
										{score !== null && <span className="font-medium">{t`${score}%`}</span>}
										<span className="inline-block w-14 text-end text-ink-2">{verdict && verdicts[verdict]}</span>
									</>
								) : (
									<span className="text-ink-3">
										<Trans>No answer</Trans>
									</span>
								)}
							</span>
						</li>
					);
				})}
			</ul>
			{doubts.length > 0 && (
				<>
					<h4 className="pt-3.5 pb-1 text-sm/5 font-semibold">
						<Trans>Main doubts</Trans>
					</h4>
					<ul className="grid list-disc gap-1 ps-4.5 text-sm/5 text-ink-2 marker:text-ink-3">
						{doubts.map((doubt) => (
							<li key={doubt}>{doubt}</li>
						))}
					</ul>
				</>
			)}
		</Fold>
	);
}

type HousekeepingProps = Pick<ReviewResultProps, "review" | "application" | "go" | "onEditDetails"> & {
	facts: Fact[] | undefined;
	readOnly: boolean;
};

/** A fact added from this list, which then leaves it. */
const housekeepingSource = (review: Review, text: string) => `${review.id}:${review.data.missingFacts.indexOf(text)}`;

function Housekeeping({ review, application, facts, readOnly, go, onEditDetails }: HousekeepingProps) {
	const [adding, setAdding] = useState<string | null>(null);
	const { missingFacts, emptyFields } = review.data;
	const interview = application.activity.find(
		(entry): entry is InterviewTimelineEntry => entry.type === "interview" && entry.id === review.interviewId,
	);
	const missing = missingFacts.filter(
		(text) => !facts?.some(({ source }) => source.kind === "manual" && source.id === housekeepingSource(review, text)),
	);
	const fields = {
		"posting-link": [t`Posting link`, !application.sourceUrl],
		location: [t`Location`, !application.location],
		salary: [t`Salary`, !application.salary],
		interviewers: [t`Interviewers`, !!interview && !interview.participants.length],
	} as const;
	// Filled in since the review: nothing left to do.
	const empty = emptyFields.filter((field) => fields[field][1]);
	const line = both(
		missing.length ? plural(missing.length, { one: "# fact to add", other: "# facts to add" }) : "",
		empty.length ? plural(empty.length, { one: "# empty field", other: "# empty fields" }) : "",
	);
	if (!line) return null;
	const action = (label: string, name: string, onClick: () => void) =>
		readOnly ? undefined : (
			<Button
				variant="link"
				className="h-auto p-0 text-sm/5 text-accent-text"
				aria-label={`${label}: ${name}`}
				onClick={onClick}
			>
				{label}
			</Button>
		);
	return (
		<>
			<Fold title={t`Housekeeping`} line={line}>
				<List tight>
					{missing.map((text) => (
						<ListRow
							key={text}
							title={text}
							subtitle={t`On the resume, in no fact`}
							trailing={action(t`Add to Knowledge`, text, () => setAdding(text))}
						/>
					))}
					{empty.map((field) => {
						const [name] = fields[field];
						return (
							<ListRow
								key={field}
								title={name}
								subtitle={t`Empty on this application`}
								trailing={action(t`Add`, name, () =>
									field === "interviewers" ? go("prepare", { edit: "interview" }) : onEditDetails(),
								)}
							/>
						);
					})}
				</List>
			</Fold>
			<Dialog open={adding !== null} onOpenChange={(open) => !open && setAdding(null)}>
				<DialogContent closeLabel={t`Close`}>
					{adding !== null && (
						<AddToKnowledge
							text={adding}
							sourceId={housekeepingSource(review, adding)}
							onDone={() => setAdding(null)}
						/>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}

type AddToKnowledgeProps = { text: string; sourceId: string; onDone: () => void };

/** The review wrote the text, so it can be put right before it becomes a fact. */
function AddToKnowledge({ text: found, sourceId, onDone }: AddToKnowledgeProps) {
	const id = useId();
	const [text, setText] = useState(found);
	const [category, setCategory] = useState<FactCategory>("accomplishment");
	const save = useMutation({
		...orpc.career.saveFact.mutationOptions(),
		onSuccess: (fact) => {
			toast.add(
				fact
					? { type: "success", description: t`Added to Knowledge.` }
					: { description: t`You forgot this before, so it wasn't saved again.` },
			);
			onDone();
		},
		onError: (error) => toastError(error, t`Couldn't add that fact. Try again.`, { allowServerMessage: true }),
	});
	const value = text.trim();
	return (
		<form
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (!value || save.isPending) return;
				save.mutate({
					applicationId: null,
					text: value,
					category,
					source: { kind: "manual", id: sourceId, quote: found },
				});
			}}
		>
			<DialogHeader>
				<DialogTitle>
					<Trans>Add to Knowledge</Trans>
				</DialogTitle>
			</DialogHeader>
			<div className="grid gap-1.5">
				<Label htmlFor={id}>
					<Trans>New fact</Trans>
				</Label>
				<Textarea id={id} value={text} maxLength={2000} onChange={(event) => setText(event.target.value)} />
			</div>
			<NativeSelect
				aria-label={t`Fact type`}
				value={category}
				onChange={(event) => setCategory(event.target.value as FactCategory)}
			>
				{CATEGORIES.map((option) => (
					<option key={option} value={option}>
						{categoryLabel(option)}
					</option>
				))}
			</NativeSelect>
			<DialogFooter>
				<Button type="submit" loading={save.isPending} disabled={!value}>
					<Trans>Add</Trans>
				</Button>
			</DialogFooter>
		</form>
	);
}

type SavedReviewProps = Pick<ReviewResultProps, "review" | "application" | "go" | "onEditDetails">;

/** An earlier review opened from the Library, read-only. */
export function SavedReview(props: SavedReviewProps) {
	return (
		<section aria-labelledby="review" className="-mt-4">
			<ReviewHeading />
			<ReviewResult {...props} readOnly />
		</section>
	);
}
