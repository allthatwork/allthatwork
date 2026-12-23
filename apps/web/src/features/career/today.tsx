import type { Kind, Lead, Schedule } from "./schedule-sheet";
import type { ShownStep } from "@/features/applications/next-step";
import type { ApplicationSummary } from "@/features/applications/types";
import type { RouterOutput } from "@/libs/orpc/client";
import type { IconName } from "@reactive-resume/ui/components/icon";
import type { ReactElement, ReactNode } from "react";
import { i18n } from "@lingui/core";
import { ph, plural, t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouteContext, useRouter } from "@tanstack/react-router";
import { AnimatePresence } from "motion/react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { latestOfferHints } from "@reactive-resume/schema/applications/next-step";
import { applicationSentAt } from "@reactive-resume/schema/applications/outcomes";
import { upcomingApplicationEvents } from "@reactive-resume/schema/applications/upcoming";
import { BOARD_ATS_NAMES, boardFromUrl, formatBoardPay } from "@reactive-resume/schema/boards";
import { ROLE_TRIES } from "@reactive-resume/schema/role-search";
import { Button } from "@reactive-resume/ui/components/button";
import { Checkbox } from "@reactive-resume/ui/components/checkbox";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { Skeleton } from "@reactive-resume/ui/components/skeleton";
import { Switch } from "@reactive-resume/ui/components/switch";
import { toast } from "@reactive-resume/ui/components/toast";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { getInitials, isolate } from "@reactive-resume/utils/string";
import { cn } from "@reactive-resume/utils/style";
import { notStatedText, readingOf, scoreOf, type RoleReading } from "./found-role";
import { LeftOutLine, LeftOutSheet, useLeftOutReview } from "./left-out";
import { CareerLoadError } from "./load-state";
import { useApplicationsNeedingAttention } from "./needs-you";
import { useRoleReview } from "./opportunity-review";
import { isQuietDay, quietTasks, rankRolesByLanes } from "./quiet-today";
import { RoleActions, useRoleActions } from "./role-actions";
import { RoleScoreDetails, RoleWarnings } from "./role-reading";
import {
	canRunNow,
	isRepeating,
	KIND_ORDER,
	ScheduleSheetFor,
	searchNotStarted,
	searchStarting,
} from "./schedule-shared";
import { rollForward, scheduleKind } from "./schedule-sheet";
import { SearchStatus } from "./search-status";
import { CollapseRow, isEndOfDay, useCareerTime, useNow, withQueryUndo } from "./shared";
import { briefSummary, dayDistance, dayPeriod, featuredInterview, interviewsToday } from "./today-brief";
import { TodayScene } from "./today-scene";
import { DocumentThumb } from "@/components/calm/document-thumb";
import { HeroCard } from "@/components/calm/hero-card";
import { DateColumn, IconTile, List, ListRow, rowLinkClassName } from "@/components/calm/list-row";
import { Columns } from "@/components/calm/page";
import { SectionHeading } from "@/components/calm/section-heading";
import { interviewCalendarAction } from "@/features/applications/calendar";
import { LaneIcon } from "@/features/applications/components/lane-icon";
import { closingTitle, describeNextStepBrief, interviewStepTitle } from "@/features/applications/next-step";
import { applicationsListQueryOptions, savedOffersQueryOptions } from "@/features/applications/queries";
import { useApplicationActions } from "@/features/applications/use-application-actions";
import { DocumentStatusBadge } from "@/features/documents/document-status";
import { DropToImport } from "@/features/documents/documents-page";
import { formatEdited } from "@/features/documents/filter";
import { useStartDocument } from "@/features/documents/use-start-document";
import { useShortcutsPage } from "@/features/keyboard-shortcuts/store";
import { useSaveTimezone } from "@/features/settings/use-save-timezone";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { toastError } from "@/libs/error-message";
import { client, orpc, prepareRpc } from "@/libs/orpc/client";

type Notification = RouterOutput["career"]["notifications"][number];
type Opportunity = RouterOutput["career"]["opportunities"][number];
type RoleReview = ReturnType<typeof useRoleReview>;

type TodayPageProps = { schedule: string | undefined; onScheduleChange: (schedule: string | undefined) => void };

/** Calendar days from `now` to `value` in the account's timezone: 0 today, 1 tomorrow, -1 yesterday. */
function useDayDistance() {
	const { timeZone } = useCareerTime();
	return (value: Date | string, now: Date) => dayDistance(value, now, timeZone);
}

/** "today, 07:00", "yesterday, 18:02", else "Wed 4 Nov": when a schedule's result arrived. */
function useStamp() {
	const { time, day, locale } = useCareerTime();
	const distance = useDayDistance();
	return (value: Date | string, now: Date) => {
		const days = distance(value, now);
		if (days !== 0 && days !== -1) return day(value);
		return `${new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day")}, ${time(value)}`;
	};
}

/**
 * Every dated step ahead on open applications, for the count line, Next up and Coming up alike. `ready` once the
 * applications and the saved offers (or their error) are in: offers add reply deadlines and change what's due.
 * `loaded` only once both have loaded: a failed offers query leaves what's owed unknown.
 */
function useUpcomingEvents(now: Date) {
	const { timeZone } = useCareerTime();
	const applications = useQuery(applicationsListQueryOptions());
	const offers = useQuery(savedOffersQueryOptions());
	const events = upcomingApplicationEvents(
		applications.data ?? [],
		offers.data ? latestOfferHints(offers.data) : undefined,
		now,
		timeZone,
	);
	return {
		events,
		ready: Boolean(applications.data) && !offers.isPending,
		loaded: applications.isSuccess && offers.isSuccess,
	};
}

/** Today's interviews, Needs you and the unread schedule results, counted for the line under the date. */
function useBriefCounts(now: Date) {
	const { session } = useRouteContext({ strict: false });
	const { timeZone } = useCareerTime();
	const reminders = session?.user.interviewReminders ?? true;
	const notifications = useQuery(orpc.career.notifications.queryOptions({ input: {} }));
	const { attention } = useApplicationsNeedingAttention(now);
	const { events, ready } = useUpcomingEvents(now);
	// Nothing until every count is in: the line never shows a zero that's only loading. Saved offers decide whether an
	// application at Offer needs a reply now, so the count waits for them too.
	if (!ready || !notifications.data) return undefined;
	return {
		interviews: reminders ? interviewsToday(events, now, timeZone) : 0,
		attention: attention.length,
		unread: notifications.data.filter((row) => !row.readAt).length,
	};
}

type TodayHeroProps = { now: Date };

/**
 * The top of the daily brief: the date and what's due on the account's day, beside a landscape that follows the time
 * of day there (beside the text from 640px, below it on phones). The page's `h1` (Today) comes before it.
 */
export function TodayHero({ now }: TodayHeroProps) {
	const { i18n } = useLingui();
	const { timeZone } = useCareerTime();
	const period = dayPeriod(now, timeZone);
	const summary = briefSummary(useBriefCounts(now));
	const phone = useBreakpoint() === "mobile";

	return (
		<section
			aria-label={t`Daily brief`}
			data-today-period={period}
			className="relative isolate overflow-hidden bg-(--scene-wash) text-(--scene-ink)"
		>
			<div className="relative z-10 flex flex-col justify-center gap-2 px-4 py-4 sm:min-h-[clamp(140px,15vw,190px)] sm:max-w-[62%] sm:px-8 lg:px-10">
				<p className="font-display text-[33px]/[1.05] tracking-[-0.015em] [overflow-wrap:anywhere] sm:text-[clamp(38px,5vw,69px)]">
					{i18n.date(now, { weekday: "long", month: "long", day: "numeric", timeZone })}
				</p>
				<p className="min-h-[22px] text-[15px]/[22px] font-medium text-(--scene-ink-2)">{summary}</p>
				<TodayTimezoneNote />
			</div>
			{/* One picture per page: beside the date from 640px, under it on phones. */}
			{phone ? (
				<TodayScene period={period} placement="below" className="relative h-28" />
			) : (
				<TodayScene period={period} placement="beside" className="absolute inset-y-0 end-0 w-[70%]" />
			)}
		</section>
	);
}

/**
 * Today, the home page, under the brief. Resting (T1): Next up (the next interview), Needs you and New roles on the
 * left; Coming up and Recent documents on the right. When schedules have produced something unread (C11), those
 * results lead instead, with Needs you, Coming up and the schedules beside them. A new account (E1) gets the first-run hero.
 * Two columns, about 63/37, once the page is 1024px wide; one under that, left then right.
 */
export function TodayPage({ schedule, onScheduleChange }: TodayPageProps) {
	useShortcutsPage(t`Today`);
	const { session } = useRouteContext({ strict: false });
	const now = useNow();
	const interviewReminders = session?.user.interviewReminders ?? true;
	const featured = useFeaturedInterview(now);
	const queryClient = useQueryClient();
	const notifications = useQuery(orpc.career.notifications.queryOptions({ input: {} }));
	const documents = useQuery(orpc.documents.list.queryOptions({ input: { sort: "edited", limit: 2 } }));
	const applications = useQuery(applicationsListQueryOptions());
	const { timeZone } = useCareerTime();
	const { attention } = useApplicationsNeedingAttention(now);
	const upcoming = useUpcomingEvents(now);
	const [showRead, setShowRead] = useState(false);
	const [pending, setPending] = useState<string[]>([]);
	const inUse = Boolean(notifications.data?.length || documents.data?.length || applications.data?.length);
	const review = useRoleReview(inUse);
	const leftOut = useLeftOutReview(inUse);
	// Deleted schedules stay hidden locally until the Undo toast closes; any mutation refetches every query.
	const [deleted, setDeleted] = useState<string[]>([]);

	const deleteSchedule = (id: string) => {
		withQueryUndo({
			queryClient,
			queryKey: orpc.career.schedules.key(),
			description: t`Schedule deleted`,
			errorMessage: t`Couldn't delete this schedule. Try again.`,
			prepare: () => prepareRpc(client.career.deleteSchedule, { id }),
			hide: () => setDeleted((current) => [...current, id]),
			restore: () => setDeleted((current) => current.filter((item) => item !== id)),
		});
	};

	const sheet = (
		<>
			<ScheduleSheetFor schedule={schedule} onScheduleChange={onScheduleChange} onDelete={deleteSchedule} />
			<LeftOutSheet leftOut={leftOut} />
		</>
	);

	if (notifications.isError || documents.isError || applications.isError)
		return (
			<div className="pt-5">
				<CareerLoadError
					onRetry={() => {
						void notifications.refetch();
						void documents.refetch();
						void applications.refetch();
					}}
				/>
				{sheet}
			</div>
		);
	if (!notifications.data || !documents.data || !applications.data)
		return (
			<div className="flex flex-col gap-4 pt-5">
				<Skeleton className="h-50 rounded-xl" />
				<Skeleton className="h-64 rounded-xl xl:me-[408px]" />
				{sheet}
			</div>
		);

	const isUnread = (row: Notification) => !row.readAt && !pending.includes(row.id);
	const unread = notifications.data.filter(isUnread);
	const results = showRead ? notifications.data.filter((row) => !pending.includes(row.id)) : unread;
	const readCount = notifications.data.length - unread.length;

	if (documents.data.length === 0 && applications.data.length === 0 && notifications.data.length === 0)
		return (
			<>
				<FirstRun />
				{sheet}
			</>
		);

	const resultsLead = results.length > 0;
	// The featured interview leads the left column, so Coming up doesn't list it again.
	const next = !resultsLead && interviewReminders ? featured : undefined;
	// Only once saved offers have loaded too (they decide what's owed): nothing to read, no interview near, only postings
	// closing. A failed load keeps the regular flow.
	const quiet =
		upcoming.loaded &&
		isQuietDay({
			resultsLead,
			interviewsToday: interviewsToday(upcoming.events, now, timeZone),
			hasFeaturedInterview: Boolean(featured),
			attention,
		});

	if (quiet) {
		const tasks = quietTasks(applications.data, attention, now);
		return (
			<>
				<Brief
					main={
						<>
							<QuietTasks
								closing={tasks.closing}
								ready={tasks.ready}
								readCount={readCount}
								onShowRead={() => setShowRead(true)}
							/>
							<NewRoles
								now={now}
								review={review}
								leftOut={leftOut}
								selecting={false}
								accent={false}
								byLanes
								onOpenSchedule={onScheduleChange}
							/>
						</>
					}
					aside={
						<>
							<PickUp documents={documents.data} first />
							<ComingUp now={now} first={documents.data.length === 0} quiet />
						</>
					}
				/>
				{sheet}
			</>
		);
	}

	return (
		<>
			<Brief
				main={
					resultsLead ? (
						<>
							<ScheduleResults
								review={review}
								rows={results}
								unread={unread.length}
								readCount={readCount}
								showRead={showRead}
								onShowRead={setShowRead}
								isUnread={isUnread}
								now={now}
								onHide={(id) => setPending((current) => [...current, id])}
								onRestore={(id) => setPending((current) => current.filter((item) => item !== id))}
							/>
							<NewRoles
								now={now}
								review={review}
								leftOut={leftOut}
								selecting
								accent
								onOpenSchedule={onScheduleChange}
							/>
						</>
					) : (
						<>
							{next && <NextUp next={next} now={now} />}
							<NeedsYou now={now} first={!next} readCount={readCount} onShowRead={() => setShowRead(true)} />
							<NewRoles
								now={now}
								review={review}
								leftOut={leftOut}
								selecting={false}
								accent={false}
								onOpenSchedule={onScheduleChange}
							/>
						</>
					)
				}
				aside={
					resultsLead ? (
						<>
							<NeedsYou now={now} compact first="aside" />
							<ComingUp now={now} first={false} besideResults />
							<SchedulesPanel deleted={deleted} onOpenSchedule={onScheduleChange} />
						</>
					) : (
						<>
							<ComingUp now={now} omit={next?.key} />
							<PickUp documents={documents.data} />
						</>
					)
				}
			/>
			{sheet}
		</>
	);
}

/** The aside's first heading sits at the top once the columns are side by side, and after the main column before. */
const ASIDE_FIRST = "@min-[1024px]/today:pt-2";
/** The aside's smaller mark; once the aside stacks under the main column, its text lines up with the rows above. */
const ASIDE_ICON = "@min-[1024px]/today:size-8";

type BriefProps = { main: ReactNode; aside: ReactNode };

/** The brief's two columns: about 63/37 with a rule between them once the page is 1024px wide, stacked below that. */
function Brief({ main, aside }: BriefProps) {
	return (
		<div className="grid items-start gap-x-16 @min-[1024px]/today:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
			<div data-brief="main" className="min-w-0">
				{main}
			</div>
			{/* A quiet day with no documents and nothing coming leaves the aside empty: no rule beside nothing. */}
			<aside
				data-brief="aside"
				className="min-w-0 empty:hidden @min-[1024px]/today:min-h-full @min-[1024px]/today:border-s @min-[1024px]/today:border-line @min-[1024px]/today:ps-12"
			>
				{aside}
			</aside>
		</div>
	);
}

/** "times in Lisbon · this device is on Berlin time · Use Berlin time": said once, under the date, when they differ. */
function TodayTimezoneNote() {
	const { timeZone, deviceTimeZone } = useCareerTime();
	const save = useSaveTimezone();
	const [saving, setSaving] = useState(false);
	if (!deviceTimeZone) return null;
	const city = (zone: string) => zone.split("/").at(-1)?.replaceAll("_", " ") ?? zone;
	const account = city(timeZone);
	const device = city(deviceTimeZone);
	return (
		<p className="text-[13px]/[18px] text-(--scene-ink-2)">
			<Trans>
				times in {account} · this device is on {device} time
			</Trans>
			{" · "}
			<button
				type="button"
				disabled={saving}
				className="touch-target relative font-medium text-(--scene-ink) underline underline-offset-2 hover:no-underline disabled:opacity-50"
				onClick={() => {
					setSaving(true);
					void save(deviceTimeZone).finally(() => setSaving(false));
				}}
			>
				<Trans>Use {device} time</Trans>
			</button>
		</p>
	);
}

// ---- Next up: the next interview ----

// calm: request to lead — Button size="lg" sets no line height; the boards draw its label on a 20px line.
const LG = "leading-5";

/** The interview Next up shows: within a week, the one with a briefing leads, else the soonest. */
function useFeaturedInterview(now: Date) {
	const { timeZone } = useCareerTime();
	const { events } = useUpcomingEvents(now);
	const briefings = useQuery(orpc.career.savedItems.queryOptions({ input: { kind: "briefing" } }));
	const ready = (id: string) => briefings.data?.some((item) => item.interviewId === id) ?? false;
	const next = featuredInterview(events, now, timeZone, ready);
	return next ? { ...next, hasBriefing: ready(next.interview.id) } : undefined;
}

type NextUpProps = { next: NonNullable<ReturnType<typeof useFeaturedInterview>>; now: Date };

function NextUp({ next, now }: NextUpProps) {
	const { format, plainTime, locale } = useCareerTime();
	const distance = useDayDistance();
	const { application, interview, at, hasBriefing } = next;
	const days = distance(at, now);
	const kind = interviewStepTitle(interview.kind);
	const inDays = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
	// Today needs only the time; a later day says which, and how far off it is.
	const when =
		days === 0
			? plainTime(at)
			: `${format(at, { weekday: "long", day: "numeric", month: "short" })}, ${plainTime(at)} · ${inDays}`;
	const calendar = interviewCalendarAction(application, interview, "PUBLISH", getAccountGeneration());

	return (
		<section aria-labelledby="next-up">
			<SectionHeading id="next-up" first>
				<Trans>Next up</Trans>
			</SectionHeading>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-2">
				{/* The primary lane's mark, as at the head of the application's details. */}
				<LaneIcon lane={application.targetingPrimaryLane} size={44} />
				<div className="flex min-w-[10em] flex-1 flex-col gap-0.5">
					<span className="text-[17px]/[24px] font-semibold [overflow-wrap:anywhere]">
						{isolate(application.company)}
					</span>
					<span className="text-[13px]/[18px] text-ink-3">{`${kind} · ${when}`}</span>
				</div>
				{/* The actions share a line while they fit and wrap when they don't (German, M4). */}
				<div className="flex flex-wrap items-center gap-2">
					<Button
						size="lg"
						className={LG}
						nativeButton={false}
						render={
							<Link
								to="/dashboard/applications/$applicationId/{-$tab}"
								params={{ applicationId: application.id, tab: "prepare" }}
								search={{ round: interview.id }}
							/>
						}
					>
						{hasBriefing ? <Trans>Open briefing</Trans> : <Trans>Prepare</Trans>}
						<Icon name="arrow-right" className="rtl:-scale-x-100" />
					</Button>
					<Button size="lg" variant="secondary" className={LG} onClick={calendar.onClick}>
						<Icon name="calendar-plus" />
						<Trans>Add to calendar</Trans>
					</Button>
				</div>
			</div>
		</section>
	);
}

// ---- Needs you ----

/** What the next step asks of you, in Today's words: "Reply to Parcel & Co." / "Offer · by Friday 13 Nov". */
function useNeedLine() {
	const { format, recordedDate, locale, timeZone } = useCareerTime();
	return (application: ApplicationSummary, step: ShownStep, compact: boolean) => {
		const company = isolate(application.company);
		const sentAt = applicationSentAt(application);
		const sent = sentAt ? recordedDate(sentAt) : null;
		const long = (value: Date) => format(value, { weekday: "long", day: "numeric", month: "short" });
		if (step.kind === "offer") {
			const by = step.respondBy ? long(step.respondBy) : null;
			return {
				title: t`Reply to ${company}`,
				subtitle: !by ? t`Offer` : step.overdue ? t`Offer · was due ${by}` : t`Offer · by ${by}`,
			};
		}
		if (step.kind === "closing") return { title: t`Apply to ${company}`, subtitle: closingTitle(step.days) };
		if (step.kind === "no-reply" && step.stalled)
			return { title: company, subtitle: describeNextStepBrief(step, application, locale, timeZone) };
		if (step.kind === "follow-up" || step.kind === "no-reply") {
			const overdue = step.kind === "no-reply" || step.overdue;
			const due = step.kind === "follow-up" ? long(step.at) : "";
			return {
				title: compact ? t`Follow up with ${company}` : t`Send a follow-up to ${company}`,
				subtitle: !overdue
					? due
					: !sent
						? t`Overdue`
						: compact
							? t`Overdue · applied ${sent}`
							: t`Overdue · applied ${sent}, no reply yet`,
			};
		}
		return { title: company, subtitle: isolate(application.role) };
	};
}

type NeedsYouProps = {
	now: Date;
	compact?: boolean;
	/** It opens a column: the main one, or the aside (which follows the main column on narrow pages). */
	first?: boolean | "aside";
	/** Resting Today with nothing owed and nothing new: the caught-up block offers the read results back. */
	readCount?: number;
	onShowRead?: () => void;
};

/** Two presses closer than this are one double click. */
const DOUBLE_CLICK_MS = 500;
const keyOf = ({ application, step }: { application: { id: string }; step: ShownStep }) =>
	`${application.id} ${step.kind} ${"at" in step ? step.at.getTime() : ""}`;

/**
 * Done takes its row away and the next one slides under the pointer. Each step is finished once, and a press right
 * after a row left is the end of a double click on it, never meant for the row that took its place.
 */
function useFinishFollowUp(shown: string[]) {
	const { logFollowUp } = useApplicationActions();
	const finished = useRef(new Set<string>());
	const movedAt = useRef(-Infinity);
	useLayoutEffect(() => {
		for (const key of finished.current) {
			if (shown.includes(key)) continue;
			finished.current.delete(key);
			movedAt.current = performance.now();
		}
	});
	const finish = (id: string, key: string) => {
		if (finished.current.has(key) || performance.now() - movedAt.current < DOUBLE_CLICK_MS) return;
		finished.current.add(key);
		logFollowUp.mutate({ id }, { onError: () => finished.current.delete(key) });
	};
	return { finish, isPending: logFollowUp.isPending };
}

/** The steps you owe on your applications: replies to offers and follow-ups. Interviews are in Coming up. */
function NeedsYou({ now, compact = false, first = false, readCount = 0, onShowRead }: NeedsYouProps) {
	const { attention: owed } = useApplicationsNeedingAttention(now);
	// Offers lead: they carry a deadline the other side set. The rest keep Applications' order.
	const attention = owed.toSorted((a, b) => Number(b.step.kind === "offer") - Number(a.step.kind === "offer"));
	const { finish, isPending } = useFinishFollowUp(attention.map(keyOf));
	const line = useNeedLine();
	// Phones keep the whole title and its line, one caret: the row opens Messages to draft a note, and Done stays on the application's row in Applications.
	const phone = useBreakpoint() === "mobile";

	return (
		<section aria-labelledby="needs-you">
			<SectionHeading
				id="needs-you"
				first={first === true}
				className={first === "aside" ? ASIDE_FIRST : undefined}
				note={attention.length ? i18n.number(attention.length) : undefined}
			>
				<Trans>Needs you</Trans>
			</SectionHeading>
			{attention.length === 0 ? (
				compact || !onShowRead ? (
					<EmptyState variant="compact" title={<Trans>You're up to date</Trans>} />
				) : (
					<EmptyState
						title={<Trans>You're up to date</Trans>}
						description={<Trans>New roles, reminders and finished briefings appear here.</Trans>}
						action={
							readCount > 0 && (
								<Button variant="ghost" onClick={onShowRead}>
									<Trans>Show {i18n.number(readCount)} read</Trans>
								</Button>
							)
						}
					/>
				)
			) : (
				<List>
					{attention.map(({ application, step }) => {
						const { title, subtitle } = line(application, step, compact);
						// The primary lane's mark, as in the Applications List; in the main column its text lines up with New roles.
						const leading = (
							<LaneIcon lane={application.targetingPrimaryLane} size={40} className={cn(compact && ASIDE_ICON)} />
						);
						if (step.kind === "offer" || step.kind === "closing" || step.stalled || compact || phone)
							return (
								<ListRow
									key={application.id}
									leading={leading}
									title={title}
									subtitle={subtitle}
									caret
									render={
										step.kind === "offer" ? (
											<Link to="/dashboard/career/offers" />
										) : step.stalled ? (
											// Its details, where it can be closed.
											<Link to="/dashboard/applications" search={{ applicationId: application.id }} />
										) : step.kind === "closing" ? (
											<Link
												to="/dashboard/applications/$applicationId/{-$tab}"
												params={{ applicationId: application.id }}
											/>
										) : (
											<Link
												to="/dashboard/applications/$applicationId/{-$tab}"
												params={{ applicationId: application.id, tab: "messages" }}
											/>
										)
									}
								/>
							);
						return (
							<ListRow key={application.id} interactive leading={leading}>
								<span className="flex min-w-0 flex-1 flex-col gap-px">
									<Link
										to="/dashboard/applications/$applicationId/{-$tab}"
										params={{ applicationId: application.id, tab: "messages" }}
										className={cn("t-row-title [overflow-wrap:anywhere]", rowLinkClassName)}
									>
										{title}
									</Link>
									{/* Long company names wrap beside the mark instead of being cut. */}
									<span className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-3">{subtitle}</span>
								</span>
								<HoverActions>
									<Button
										size="sm"
										variant="ghost"
										disabled={isPending}
										onClick={() => finish(application.id, keyOf({ application, step }))}
									>
										<Trans>Done</Trans>
									</Button>
									<Button
										size="sm"
										variant="secondary"
										nativeButton={false}
										render={
											<Link
												to="/dashboard/applications/$applicationId/{-$tab}"
												params={{ applicationId: application.id, tab: "messages" }}
											/>
										}
									>
										<Trans>Draft a note</Trans>
									</Button>
								</HoverActions>
								<RowCaret />
							</ListRow>
						);
					})}
				</List>
			)}
		</section>
	);
}

// ---- A quiet day: Closing soon and Ready to apply ----

type ClosingTask = ReturnType<typeof quietTasks<ApplicationSummary>>["closing"][number];

type QuietTasksProps = {
	closing: ClosingTask[];
	ready: ApplicationSummary[];
	/** Read schedule results to offer back, with or without task groups: a quiet day hides Needs you, which offered them. */
	readCount: number;
	onShowRead: () => void;
};

/** What a quiet day can still move forward: postings about to close, then resume packages built and not sent. */
function QuietTasks({ closing, ready, readCount, onShowRead }: QuietTasksProps) {
	const showRead = readCount > 0 && (
		<Button variant="ghost" className="-ms-2.5 mt-2" onClick={onShowRead}>
			<Trans>Show {i18n.number(readCount)} read</Trans>
		</Button>
	);
	if (closing.length === 0 && ready.length === 0)
		return (
			<section aria-labelledby="up-to-date">
				<SectionHeading id="up-to-date" first>
					<Trans>You're up to date</Trans>
				</SectionHeading>
				<p className="pt-1 text-[13px]/[18px] text-ink-3">
					<Trans>No applications need your attention.</Trans>
				</p>
				{showRead}
			</section>
		);
	return (
		<>
			{closing.length > 0 && (
				<TaskGroup
					id="closing-soon"
					first
					rows={closing.map(({ application, step }) => ({ application, subtitle: closingTitle(step.days) }))}
				>
					<Trans>Closing soon</Trans>
				</TaskGroup>
			)}
			{ready.length > 0 && (
				<TaskGroup
					id="ready-to-apply"
					first={closing.length === 0}
					rows={ready.map((application) => ({ application, subtitle: t`Resume package built` }))}
				>
					<Trans>Ready to apply</Trans>
				</TaskGroup>
			)}
			{showRead}
		</>
	);
}

/** A task group shows three rows at first. */
const TASKS_SHOWN = 3;

type TaskGroupProps = {
	id: string;
	first: boolean;
	rows: { application: ApplicationSummary; subtitle: string }[];
	children: ReactNode;
};

/** One quiet-day group: up to three rows, See all opening the rest in place and Show less folding them again. */
function TaskGroup({ id, first, rows, children }: TaskGroupProps) {
	const [expanded, setExpanded] = useState(false);
	const shown = expanded ? rows : rows.slice(0, TASKS_SHOWN);
	const listId = `${id}-list`;
	return (
		<section aria-labelledby={id}>
			<SectionHeading
				id={id}
				first={first}
				action={
					rows.length > TASKS_SHOWN && (
						<button
							type="button"
							aria-expanded={expanded}
							aria-controls={listId}
							className="hover:underline"
							onClick={() => setExpanded((current) => !current)}
						>
							{expanded ? <Trans>Show less</Trans> : <Trans>See all</Trans>}
						</button>
					)
				}
			>
				{children}
			</SectionHeading>
			<List id={listId}>
				{shown.map(({ application, subtitle }) => (
					<ListRow
						key={application.id}
						leading={<LaneIcon lane={application.targetingPrimaryLane} size={40} />}
						title={[isolate(application.company), application.role && isolate(application.role)]
							.filter(Boolean)
							.join(" · ")}
						subtitle={subtitle}
						// A long translation wraps rather than losing its end.
						wrap
						caret
						render={
							<Link to="/dashboard/applications/$applicationId/{-$tab}" params={{ applicationId: application.id }} />
						}
					/>
				))}
			</List>
		</section>
	);
}

type HoverActionsProps = { children: ReactNode; className?: string };

/** Row controls that take the caret's place on hover and keyboard focus; touch screens always show them. */
function HoverActions({ children, className }: HoverActionsProps) {
	return (
		<span
			className={cn(
				"pointer-events-none relative z-10 flex shrink-0 items-center gap-3.5 opacity-0 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
				className,
			)}
		>
			{children}
		</span>
	);
}

type RowCaretProps = { className?: string };

function RowCaret({ className }: RowCaretProps) {
	return (
		<Icon
			name="caret-right"
			size={18}
			className={cn(
				"pointer-events-none absolute end-0 text-ink-3 group-focus-within/row:opacity-0 group-hover/row:opacity-0 pointer-coarse:hidden",
				className,
			)}
		/>
	);
}

/**
 * A list row in its own animated wrapper is that wrapper's last child, so the row's own `last:` rule would drop every
 * hairline: the wrapper puts it back between rows and keeps it off the list's last row.
 */
const COLLAPSE_ROW = "-mx-3 px-3 [&:last-child>*]:border-b-0 [&:not(:last-child)>*:last-child]:border-b";

// ---- From your schedules ----

const resultKind = (notice: Notification["notice"]): { icon: IconName; source: string; action: string } => {
	const kind = notice.type;
	if (kind === "boards-failed") return { icon: "briefcase", source: t`Watched companies`, action: t`Open` };
	if (kind === "postings-closed") return { icon: "briefcase", source: t`Posting checks`, action: t`Open` };
	if (kind === "opportunities" && notice.source === "boards")
		return { icon: "briefcase", source: t`Watched companies`, action: t`Review` };
	if (kind === "opportunities" && notice.source === "role-search")
		return { icon: "sparkle", source: t`AI search`, action: t`Review` };
	if (kind === "opportunities")
		return { icon: "globe-simple", source: t`Role discovery`, action: t`See matching roles` };
	if (kind === "followup") return { icon: "envelope-simple", source: t`Follow-up reminder`, action: t`Review draft` };
	if (kind === "briefing")
		return { icon: "clipboard-text", source: t`Interview preparation`, action: t`Open briefing` };
	if (kind === "interview-review")
		return { icon: "list-magnifying-glass", source: t`Interview preparation`, action: t`Open review` };
	return { icon: "warning-circle", source: t`Schedules`, action: t`Open` };
};

type RolesNotice = Extract<Notification["notice"], { type: "opportunities" }>;

/** The web search whose roles a notice is about; null when it opens the whole New roles list. */
const queryOf = ({ source, query }: RolesNotice) => (source === "boards" || source === "role-search" ? null : query);

const hasRoles = (notice: RolesNotice, review: RoleReview) => {
	if (notice.source === "boards") return review.hasBoardRoles;
	if (notice.source === "role-search") return review.hasAssessedRoles;
	return review.queries.has(notice.query);
};

type ScheduleResultsProps = {
	rows: Notification[];
	unread: number;
	readCount: number;
	showRead: boolean;
	onShowRead: (show: boolean) => void;
	isUnread: (row: Notification) => boolean;
	now: Date;
	review: RoleReview;
	onHide: (id: string) => void;
	onRestore: (id: string) => void;
};

/** Each finished run is one row: what it made, which schedule and when, and one way in. The tick marks it read. */
function ScheduleResults({
	rows,
	unread,
	readCount,
	showRead,
	onShowRead,
	isUnread,
	now,
	review,
	onHide,
	onRestore,
}: ScheduleResultsProps) {
	const queryClient = useQueryClient();
	const router = useRouter();
	const stamp = useStamp();
	const queryKey = orpc.career.notifications.queryKey({ input: {} });

	// Hidden at once; the server hears about it when the toast closes.
	const markRead = (row: Notification) => {
		withQueryUndo({
			queryClient,
			queryKey: orpc.career.notifications.key(),
			description: t`Marked as read`,
			errorMessage: t`Couldn't mark this as read. Try again.`,
			prepare: () => prepareRpc(client.career.markNotificationRead, { id: row.id }),
			hide: () => {
				onHide(row.id);
				queryClient.setQueryData(queryKey, (current) =>
					current?.map((item) => (item.id === row.id ? { ...item, readAt: new Date() } : item)),
				);
			},
			restore: () => onRestore(row.id),
		});
	};

	// Written here, not taken from the server's English title and body, so they follow the interface language.
	const title = (row: Notification) => {
		const notice = row.notice;
		if (notice.type === "opportunities")
			return plural(notice.count, { one: "# new role found", other: "# new roles found" });
		if (notice.type === "briefing") return t`Briefing ready for ${isolate(notice.company)}`;
		if (notice.type === "interview-review") return t`Resume review ready for ${isolate(notice.company)}`;
		if (notice.type === "followup") return t`Time to follow up with ${isolate(notice.company)}`;
		return row.title;
	};
	const detail = (row: Notification) => {
		const notice = row.notice;
		if (notice.type === "opportunities") return queryOf(notice) === null ? null : t`for “${notice.query}”`;
		if (notice.type === "followup") return notice.note ? `“${notice.note}”` : null;
		if (notice.type === "briefing" || notice.type === "interview-review") return notice.role;
		if (notice.type === "postings-closed") return null;
		return row.body || null;
	};
	const open = (row: Notification) => {
		if (row.notice.type === "opportunities") return review.show(queryOf(row.notice));
		if (row.url) router.history.push(row.url);
	};

	return (
		<section aria-labelledby="from-schedules">
			<SectionHeading
				id="from-schedules"
				first
				note={unread ? t`${i18n.number(unread)} new` : undefined}
				action={
					readCount > 0 && (
						<button type="button" className="hover:underline" onClick={() => onShowRead(!showRead)}>
							{showRead ? <Trans>Hide read</Trans> : <Trans>Show {i18n.number(readCount)} read</Trans>}
						</button>
					)
				}
			>
				<Trans>From your schedules</Trans>
			</SectionHeading>
			<List>
				<AnimatePresence initial={false}>
					{rows.map((row) => {
						const kind = resultKind(row.notice);
						// Only in-app paths: notifications link into the app, never elsewhere.
						const actionable =
							row.notice.type === "opportunities"
								? !review.isError && hasRoles(row.notice, review)
								: /^\/(?!\/)/.test(row.url ?? "");
						return (
							<CollapseRow key={row.id} className={COLLAPSE_ROW}>
								<ListRow
									leading={
										<IconTile className="bg-hover">
											<Icon name={kind.icon} size={20} />
										</IconTile>
									}
									title={title(row)}
									subtitle={[kind.source, stamp(row.createdAt, now), detail(row)].filter(Boolean).join(" · ")}
									wrap
									detail={
										// One line for each posting.
										row.notice.type === "postings-closed" && <span className="whitespace-pre-line">{row.body}</span>
									}
									variant={isUnread(row) ? "default" : "dim"}
									trailing={
										<span className="flex items-center gap-3.5">
											{actionable && (
												<Button size="sm" variant="secondary" onClick={() => open(row)}>
													{kind.action}
												</Button>
											)}
											{isUnread(row) && (
												<IconButton
													icon="check"
													label={t`Mark as read`}
													size="icon-sm"
													variant="ghost"
													className="text-ink-2"
													onClick={() => markRead(row)}
												/>
											)}
										</span>
									}
								/>
							</CollapseRow>
						);
					})}
				</AnimatePresence>
			</List>
		</section>
	);
}

// ---- New roles ----

/** "MF" for Marlow & Finch: letters only, two at most. */
const initialsOf = (name: string) => getInitials(name.replace(/[^\p{L}\p{N}\s]/gu, " ").trim() || name).slice(0, 2);

const companyOf = (row: Opportunity) => row.company || new URL(row.url).hostname.replace(/^www\./, "");

const foundOn = (url: string) => {
	const ref = boardFromUrl(url);
	return ref ? t`From ${BOARD_ATS_NAMES[ref.ats]}` : t`From its careers page`;
};

type NewRolesProps = {
	now: Date;
	onOpenSchedule: (schedule: string) => void;
	/** Every role, with a checkbox each: after the morning runs. Resting Today shows two. */
	selecting: boolean;
	/** No hero above: the selection's Track is the page's accent. */
	accent: boolean;
	/** A quiet day: roles matching more of the saved profile lanes come first. */
	byLanes?: boolean;
	review: RoleReview;
	leftOut: ReturnType<typeof useLeftOutReview>;
};

function NewRoles({
	now,
	selecting: selectingByDefault,
	accent,
	review,
	leftOut,
	byLanes = false,
	onOpenSchedule,
}: NewRolesProps) {
	const queryClient = useQueryClient();
	const { time, day } = useCareerTime();
	const distance = useDayDistance();
	const act = useRoleActions("opportunities", review.hideUntilRead);
	const { rows, isError, refetch, setHidden, roles, revision, target } = review;
	const filtered = review.query !== null;
	const schedules = useQuery(orpc.career.schedules.queryOptions({ input: {} }));
	// Only for the lane order; until it loads (or if it fails) the roles keep the usual order.
	const profile = useQuery({ ...orpc.career.profile.queryOptions(), enabled: byLanes });
	const visible = byLanes ? rankRolesByLanes(roles, profile.data?.lanes ?? []) : roles;
	const [expanded, setExpanded] = useState(false);
	const [open, setOpen] = useState<string | null>(null);
	const [selectionState, setSelectionState] = useState<{ revision: number; ids: string[] }>({ revision, ids: [] });
	const [bulkPending, setBulkPending] = useState(false);
	const allId = useId();
	const selecting = selectingByDefault || expanded || filtered;
	const selected = new Set(selectionState.revision === revision ? selectionState.ids : []);
	const toggleSelected = (id: string) =>
		setSelectionState((current) => {
			const ids = current.revision === revision ? current.ids : [];
			return { revision, ids: ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id] };
		});
	const invalidateRoles = () => queryClient.invalidateQueries({ queryKey: orpc.career.opportunities.key() });

	if (isError || (!visible.length && !filtered && schedules.isError))
		return (
			<section ref={target} tabIndex={-1} id="new-roles" aria-labelledby="new-roles-title" className="scroll-mt-6">
				<SectionHeading id="new-roles-title">
					{filtered ? <Trans>Matching roles</Trans> : <Trans>New roles</Trans>}
				</SectionHeading>
				<CareerLoadError
					onRetry={() => {
						void refetch();
						void schedules.refetch();
					}}
				/>
			</section>
		);
	if (!rows || (!visible.length && !filtered && !schedules.data)) return <Skeleton className="mt-8 h-40 rounded-xl" />;

	const shown = selecting ? visible : visible.slice(0, 2);
	const discovery = schedules.data
		?.filter((row) => isRepeating(row.kind) && row.enabled)
		.sort((a, b) => new Date(a.nextRunAt).getTime() - new Date(b.nextRunAt).getTime())[0];
	const boards = discovery?.kind === "boards";
	const aiSearch = discovery?.kind === "role-search";
	const today = visible.filter((row) => distance(row.firstSeenAt, now) === 0).length;
	const selection = visible.filter((row) => selected.has(row.id)).map((row) => row.id);

	const bulk = async (kind: "track" | "dismiss") => {
		if (bulkPending || !selection.length) return;
		setBulkPending(true);
		const failed: string[] = [];
		// Each write takes the owner's mutex; send one at a time instead of flooding the server's queue.
		for (const id of selection) {
			try {
				if (kind === "track") await client.career.trackOpportunity({ id });
				else await client.career.dismissOpportunity({ id });
			} catch {
				failed.push(id);
			}
		}
		const done = selection.length - failed.length;
		setHidden((current) => [...new Set([...current, ...selection.filter((id) => !failed.includes(id))])]);
		setSelectionState((current) => (current.revision > revision ? current : { revision, ids: failed }));
		if (failed.length)
			toast.add({
				type: "error",
				description: t`${i18n.number(done)} updated; ${i18n.number(failed.length)} failed. The failed roles stay selected.`,
			});
		else
			toast.add({
				description:
					kind === "track"
						? plural(done, { one: "# role saved to Applications", other: "# roles saved to Applications" })
						: plural(done, { one: "# role hidden", other: "# roles hidden" }),
			});
		await Promise.all([invalidateRoles(), queryClient.invalidateQueries({ queryKey: orpc.applications.key() })]);
		setBulkPending(false);
	};

	const clock = discovery ? time(discovery.nextRunAt) : "";
	const daily = discovery && (discovery.intervalDays ?? 1) === 1;
	// No zero count: without roles found today the note only says when discovery runs.
	const note =
		today === 0
			? daily && !selecting
				? boards
					? t`Watched companies are checked daily at ${clock}`
					: aiSearch
						? t`The AI search runs daily at ${clock}`
						: t`Role discovery runs daily at ${clock}`
				: undefined
			: selecting
				? t`${i18n.number(today)} found today`
				: daily
					? boards
						? t`${i18n.number(today)} today · watched companies are checked daily at ${clock}`
						: aiSearch
							? t`${i18n.number(today)} today · the AI search runs daily at ${clock}`
							: t`${i18n.number(today)} today · role discovery runs daily at ${clock}`
					: t`${i18n.number(today)} today`;
	const offset = discovery ? distance(discovery.nextRunAt, now) : null;
	const all = visible.length > 0 && selection.length === visible.length;

	return (
		<section ref={target} tabIndex={-1} id="new-roles" aria-labelledby="new-roles-title" className="scroll-mt-6">
			<SectionHeading
				id="new-roles-title"
				note={filtered ? <bdi className="wrap-anywhere">{review.query}</bdi> : visible.length ? note : undefined}
				action={
					filtered || (!selecting && visible.length > shown.length) ? (
						<button
							type="button"
							className="hover:underline"
							onClick={() => {
								setExpanded(true);
								if (filtered) review.show(null);
							}}
						>
							<Trans>See all</Trans>
						</button>
					) : undefined
				}
			>
				{filtered ? <Trans>Matching roles</Trans> : <Trans>New roles</Trans>}
			</SectionHeading>
			<SearchStatus now={now} hidden={filtered} />
			{selecting && selection.length > 0 && (
				<div className="flex flex-wrap items-center justify-end gap-1.5 pb-2">
					<span className="me-1.5 text-[13px]/[18px] font-medium text-ink-2">
						{t`${i18n.number(selection.length)} selected`}
					</span>
					<Button size="sm" variant="ghost" disabled={bulkPending} onClick={() => void bulk("dismiss")}>
						<Trans>Not for me</Trans>
					</Button>
					<Button
						size="sm"
						variant={accent ? "primary" : "secondary"}
						loading={bulkPending}
						onClick={() => void bulk("track")}
					>
						<Icon name="bookmark-simple" />
						<Trans>Track {i18n.number(selection.length)}</Trans>
					</Button>
				</div>
			)}
			{visible.length === 0 ? (
				<EmptyState
					variant="compact"
					title={
						filtered ? (
							<Trans>No matching roles left to review.</Trans>
						) : !discovery ? (
							<Trans>Get new roles here every morning</Trans>
						) : boards ? (
							offset === 0 ? (
								<Trans>No new roles. Watched companies are checked again today at {clock}.</Trans>
							) : offset === 1 ? (
								<Trans>No new roles. Watched companies are checked again tomorrow at {clock}.</Trans>
							) : (
								<Trans>
									No new roles. Watched companies are checked again on {day(discovery.nextRunAt)} at {clock}.
								</Trans>
							)
						) : aiSearch ? (
							<Trans>
								No new roles. The AI search runs again on {day(discovery.nextRunAt)} at {clock}.
							</Trans>
						) : (
							<Trans>No new roles. Role discovery runs again at {clock}.</Trans>
						)
					}
					action={
						!filtered &&
						!discovery && (
							<div className="flex flex-wrap justify-center gap-2">
								<Button size="sm" variant="secondary" onClick={() => onOpenSchedule("new:discovery")}>
									<Icon name="globe-simple" />
									<Trans>Set up discovery</Trans>
								</Button>
								<Button size="sm" variant="secondary" onClick={() => onOpenSchedule("new:boards")}>
									<Icon name="briefcase" />
									<Trans>Check watched companies</Trans>
								</Button>
							</div>
						)
					}
				/>
			) : (
				<>
					{selecting && (
						<div className="flex items-center gap-3.5 pb-1.5 text-[13px]/[18px] text-ink-3">
							<span className="flex items-center gap-2.5">
								<Checkbox
									id={allId}
									checked={all}
									indeterminate={selection.length > 0 && !all}
									disabled={bulkPending}
									onCheckedChange={() =>
										setSelectionState({
											revision,
											ids: all ? [] : visible.map((row) => row.id),
										})
									}
								/>
								<label htmlFor={allId}>
									<Trans>Select all roles</Trans>
								</label>
							</span>
							<span className="ms-auto">
								<Trans>Nothing is applied for or created until you choose.</Trans>
							</span>
						</div>
					)}
					<List>
						<AnimatePresence initial={false}>
							{shown.map((row) => (
								<CollapseRow key={row.id} className={COLLAPSE_ROW}>
									<RoleRow
										row={row}
										now={now}
										selecting={selecting}
										selected={selected.has(row.id)}
										open={open === row.id}
										pending={bulkPending}
										onOpen={() => setOpen((current) => (current === row.id ? null : row.id))}
										onSelect={() => toggleSelected(row.id)}
										onTrack={() => act({ id: row.id, company: companyOf(row) }, "track")}
										onDismiss={() => act({ id: row.id, company: companyOf(row) }, "dismiss")}
									/>
								</CollapseRow>
							))}
						</AnimatePresence>
					</List>
				</>
			)}
			{!filtered && <LeftOutLine leftOut={leftOut} />}
		</section>
	);
}

type RoleRowProps = {
	row: Opportunity;
	now: Date;
	selecting: boolean;
	selected: boolean;
	open: boolean;
	pending: boolean;
	onOpen: () => void;
	onSelect: () => void;
	onTrack: () => void;
	onDismiss: () => void;
};

/** A role as one row; its detail (how it was found, what a match means) opens under it, one at a time. */
function RoleRow({ row, now, selecting, selected, open, pending, onOpen, onSelect, onTrack, onDismiss }: RoleRowProps) {
	const stamp = useStamp();
	const { locale } = useCareerTime();
	const company = companyOf(row);
	const pay = formatBoardPay(row.pay, locale);
	const why = row.matches.length
		? t`matches ${row.matches.join(", ")}`
		: row.unknowns.includes("salary") && !pay
			? t`salary not listed`
			: row.unknowns.includes("office")
				? t`workplace not stated`
				: t`no preference phrase matches`;
	const host = new URL(row.url).hostname.replace(/^www\./, "");
	const detailId = `role-detail-${row.id}`;
	const reading = readingOf(row);
	const score = scoreOf(row);
	const scored = score !== null;
	const failed = row.assessment?.status === "failed";
	const [gap] = reading?.gaps ?? [];
	// Open, the row leaves the gap to the list under it.
	const missing = gap && !open ? t`Gap: ${gap}` : "";
	// The board's pay, or what the search read in the posting.
	const stated = formatBoardPay(
		reading?.terms?.pay?.value.filter((range) => (range.max ?? range.min) !== null) ?? [],
		locale,
	);
	const about = (scored ? [stated, missing] : [row.source === "board" ? foundOn(row.url) : null, pay, why])
		.filter(Boolean)
		.join(" · ");
	// A phone has room for one of the two.
	const short = scored ? stated || missing : about;

	return (
		<>
			<ListRow
				interactive
				selected={selected}
				className={cn("max-sm:flex-wrap", selecting && "min-h-[52px]", open && "border-transparent")}
				leading={
					<>
						{selecting && (
							<Checkbox
								checked={selected}
								disabled={pending}
								onCheckedChange={onSelect}
								aria-label={t`Select ${row.role}`}
								className="relative z-10"
							/>
						)}
						<IconTile
							className={cn(
								"group-hover/row:bg-raised",
								selecting && "size-8 rounded-sm text-xs",
								selected && "bg-raised",
							)}
						>
							{initialsOf(company)}
						</IconTile>
					</>
				}
			>
				<span className="flex min-w-0 flex-1 flex-col gap-px">
					<button
						type="button"
						aria-expanded={open}
						aria-controls={detailId}
						onClick={onOpen}
						className={cn("text-start t-row-title [overflow-wrap:anywhere] sm:truncate", rowLinkClassName)}
					>
						{row.role}
					</button>
					<span className="truncate text-[13px]/[18px] text-ink-3">
						{[isolate(company), row.location && isolate(row.location)].filter(Boolean).join(" · ")}
						{about && <span className="max-sm:hidden">{` · ${about}`}</span>}
					</span>
					{short && <span className="truncate text-[13px]/[18px] text-ink-3 sm:hidden">{short}</span>}
				</span>
				{!selecting && (
					<>
						<HoverActions
							className={cn(
								"max-sm:pointer-events-auto max-sm:basis-full max-sm:gap-1 max-sm:ps-[44px] max-sm:opacity-100",
								// They take their room only while the row is pointed at, so the gap and the score keep theirs.
								scored &&
									"max-sm:order-1 sm:hidden sm:group-focus-within/row:flex sm:group-hover/row:flex sm:pointer-coarse:flex",
							)}
						>
							<Button size="sm" variant="ghost" disabled={pending} onClick={onDismiss}>
								<Trans>Not for me</Trans>
							</Button>
							<Button size="sm" variant="secondary" loading={pending} onClick={onTrack}>
								<Icon name="bookmark-simple" />
								<Trans>Track</Trans>
							</Button>
						</HoverActions>
						{!scored && <RowCaret className="max-sm:hidden" />}
					</>
				)}
				{scored && (
					<span
						title={t`Search fit`}
						aria-label={t`Search fit ${score}%`}
						className="shrink-0 text-[13px]/[18px] text-ink-2 tabular-nums"
					>
						<span className="text-ink-3">
							<Trans>Fit</Trans>
						</span>{" "}
						{score}%
					</span>
				)}
				{scored && !selecting && <Icon name="caret-right" size={18} className="shrink-0 text-ink-3 max-sm:hidden" />}
			</ListRow>
			{open && (
				<div
					id={detailId}
					className={cn(
						"flex flex-col border-b border-line pt-0.5 pb-3 text-[13px]/[18px] text-ink-2",
						scored ? "gap-3" : "gap-0.5",
						selecting ? "ps-[76px]" : "ps-[54px]",
						(reading || failed) && (selecting ? "max-sm:ps-8" : "max-sm:ps-0"),
					)}
				>
					{reading && <RoleWarnings reading={reading} />}
					{row.contacts.length > 0 && (
						<p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
							<Icon name="user-circle" size={16} className="shrink-0 text-ink-3" />
							<span className="text-ink-3">
								<Trans>You know</Trans>
							</span>
							{row.contacts.map((contact, index) => (
								<span key={contact.id}>
									<Link
										to="/dashboard/directory"
										search={{ tab: "contacts", contact: contact.id }}
										className="underline underline-offset-2 hover:text-ink"
									>
										{contact.name}
									</Link>
									{contact.position && <span className="text-ink-3"> ({contact.position})</span>}
									{index < row.contacts.length - 1 && ","}
								</span>
							))}
						</p>
					)}
					{reading && scored && <RoleScoreDetails reading={reading} />}
					{scored && <NotStatedLine reading={reading} />}
					<div className="grid gap-0.5 [overflow-wrap:anywhere]">
						<p>
							{row.source === "board" ? (
								<>
									{t`${foundOn(row.url)} · last seen ${stamp(row.lastSeenAt, now)}`}
									{" · "}
									<span className="t-mono">{host}</span>
								</>
							) : row.discoverySource ? (
								<>
									{t`Found for “${row.discoverySource.query}” · posting checked ${stamp(row.discoverySource.checkedAt, now)}`}
									{" · "}
									<span className="t-mono">{host}</span>
								</>
							) : (
								<>
									{t`Earlier discovery result · last seen ${stamp(row.lastSeenAt, now)}`}
									{" · "}
									<span className="t-mono">{host}</span>
								</>
							)}
						</p>
						<ReadLine row={row} now={now} />
						{!scored && (
							<>
								<NotStatedLine reading={reading} />
								<p className="text-ink-3">
									<Trans>
										Matches are words your preferences share with the posting, not a checked salary, workplace or
										eligibility. Track it, then open Fit.
									</Trans>
								</p>
							</>
						)}
					</div>
					<RoleActions
						url={row.url}
						className={cn(scored && "-mt-2")}
						pending={pending}
						onTrack={onTrack}
						onDismiss={onDismiss}
					/>
				</div>
			)}
		</>
	);
}

type NotStatedLineProps = { reading: RoleReading | null };

/** "Not stated: on-call, travel": the terms the posting leaves out. */
function NotStatedLine({ reading }: NotStatedLineProps) {
	const terms = notStatedText(reading?.notStated ?? []);
	if (!terms) return null;
	const scored = reading?.status === "scored";
	return (
		<p>
			<span className={cn(scored && "font-semibold text-ink")}>
				<Trans>Not stated:</Trans>
			</span>{" "}
			{terms}
		</p>
	);
}

type ReadLineProps = { row: Opportunity; now: Date };

/** When the AI search read a role and by which model, or that it couldn't score it. */
function ReadLine({ row, now }: ReadLineProps) {
	const stamp = useStamp();
	const reading = readingOf(row);
	if (row.assessment?.status === "failed")
		return (
			<p>
				{row.assessment.tries < ROLE_TRIES ? (
					<Trans>The AI search couldn't score this role. The next one tries again.</Trans>
				) : (
					<Trans>The AI search couldn't score this role.</Trans>
				)}
			</p>
		);
	if (!reading) return null;
	const { status, at, termsModel, scoredAt, scoreModel } = reading;
	const read = stamp(at, now);
	if (status !== "scored")
		return (
			<p>
				{termsModel ? t`Terms read ${read} by ${termsModel}.` : t`Terms read ${read}.`}{" "}
				<Trans>The next AI search scores it.</Trans>
			</p>
		);
	const scored = stamp(scoredAt ?? at, now);
	return (
		<p className="text-ink-3">
			{!scoreModel
				? t`Read and scored ${scored}`
				: !termsModel || termsModel === scoreModel
					? t`Read and scored ${scored} by ${scoreModel}`
					: t`Read ${read} by ${termsModel}, scored ${scored} by ${scoreModel}`}
		</p>
	);
}

// ---- Recent documents ----

type DocumentSummary = RouterOutput["documents"]["list"][number];

type PickUpProps = {
	documents: DocumentSummary[];
	/** It opens the aside (a quiet day): its heading sits at the top once the columns are side by side. */
	first?: boolean;
};

function PickUp({ documents, first = false }: PickUpProps) {
	const { timeZone } = useCareerTime();
	if (documents.length === 0) return null;
	return (
		<section aria-labelledby="pick-up">
			<SectionHeading id="pick-up" className={first ? ASIDE_FIRST : undefined}>
				<Trans>Recent documents</Trans>
			</SectionHeading>
			<List>
				{documents.map((document) => {
					const edited = formatEdited(document.editedAt, i18n.locale, timeZone);
					return (
						<ListRow
							key={`${document.type}:${document.id}`}
							leading={<DocumentThumb kind={document.type} />}
							title={isolate(document.name)}
							subtitle={document.type === "resume" ? t`Resume · edited ${edited}` : t`Cover letter · edited ${edited}`}
							wrap
							value={<DocumentStatusBadge document={document} />}
							caret
							render={
								document.type === "resume" ? (
									<Link to="/builder/$resumeId" params={{ resumeId: document.id }} />
								) : (
									<Link to="/builder/letter/$coverLetterId" params={{ coverLetterId: document.id }} />
								)
							}
						/>
					);
				})}
			</List>
		</section>
	);
}

// ---- Coming up ----

type ComingUpProps = {
	now: Date;
	/** The interview Next up already shows. */
	omit?: string | undefined;
	/** It opens the aside; false when Recent documents comes first (a quiet day). */
	first?: boolean;
	/**
	 * A quiet day: follow-ups set for later join the agenda (no Needs you lists them), and nothing at all shows, rather
	 * than the placeholder, while nothing is coming.
	 */
	quiet?: boolean;
	/** Beside unread schedule results, where Next up doesn't show: the placeholder stays out while nothing is coming. */
	besideResults?: boolean;
};

function ComingUp({ now, omit, first = true, quiet = false, besideResults = false }: ComingUpProps) {
	const { format, plainTime, timeZone } = useCareerTime();
	const agenda = useUpcomingEvents(now)
		.events
		// Follow-ups that are due already sit in Needs you; the agenda holds calls, interviews and offer deadlines.
		.filter((event) => quiet || event.kind !== "follow-up");
	// The interview in Next up isn't listed twice; with nothing else coming, the heading and Calendar stay, no list.
	const events = agenda.filter((event) => event.key !== omit).slice(0, 4);
	if ((quiet || besideResults) && events.length === 0) return null;

	return (
		<section aria-labelledby="coming-up">
			<SectionHeading
				id="coming-up"
				className={first ? ASIDE_FIRST : undefined}
				action={
					agenda.length > 0 && (
						<Link to="/dashboard/applications" search={{ view: "calendar" }} className="inline-block hover:underline">
							<Trans>Calendar</Trans>
						</Link>
					)
				}
			>
				<Trans>Coming up</Trans>
			</SectionHeading>
			{agenda.length === 0 ? (
				<p className="max-w-[36ch] pt-1 text-[13px]/[18px] text-ink-3">
					<Trans>Interviews, follow-ups and offer deadlines appear here once you save a job.</Trans>
				</p>
			) : events.length === 0 ? null : (
				<List>
					{events.map((event) => {
						const clock = plainTime(event.at);
						const date = format(event.at, { month: "short", day: "numeric" });
						const subtitle =
							event.kind === "interview"
								? `${interviewStepTitle(event.interview.kind)} · ${clock}`
								: event.kind === "follow-up"
									? t`Follow up · ${date}`
									: isEndOfDay(event.at, timeZone)
										? t`Offer deadline · end of day`
										: t`Offer deadline · ${clock}`;
						return (
							<ListRow
								key={event.key}
								// calm: request to lead — DateColumn draws the day over the label; the boards put the weekday on top.
								leading={
									// The date, then the application's primary lane mark, as on its other rows.
									<span className="flex shrink-0 items-center gap-2.5">
										<DateColumn
											day={format(event.at, { day: "numeric" })}
											label={format(event.at, { weekday: "short" })}
										/>
										<LaneIcon lane={event.application.targetingPrimaryLane} size={32} />
									</span>
								}
								title={isolate(event.application.company)}
								subtitle={subtitle}
								// The aside is narrow: the step and its time wrap rather than being cut.
								wrap
								render={
									event.kind === "offer" ? (
										<Link to="/dashboard/career/offers" />
									) : event.kind === "follow-up" ? (
										<Link
											to="/dashboard/applications/$applicationId/{-$tab}"
											params={{ applicationId: event.application.id }}
										/>
									) : (
										<Link
											to="/dashboard/applications/$applicationId/{-$tab}"
											params={{ applicationId: event.application.id, tab: "prepare" }}
											search={{ round: event.interview.id }}
										/>
									)
								}
							/>
						);
					})}
				</List>
			)}
		</section>
	);
}

// ---- Schedules, beside the results ----

type SchedulesPanelProps = { deleted: string[]; onOpenSchedule: (schedule: string) => void };

function SchedulesPanel({ deleted, onOpenSchedule }: SchedulesPanelProps) {
	const queryClient = useQueryClient();
	const { day, time, when } = useCareerTime();
	const queryKey = orpc.career.schedules.queryKey({ input: {} });
	const { data: schedules, isError, refetch } = useQuery(orpc.career.schedules.queryOptions({ input: {} }));
	const save = useMutation({
		...orpc.career.saveSchedule.mutationOptions(),
		onMutate: (input) => {
			const previous = queryClient.getQueryData(queryKey)?.find((item) => item.id === input.id);
			queryClient.setQueryData(queryKey, (current) =>
				current?.map((item) =>
					item.id === input.id
						? {
								...item,
								enabled: input.enabled ?? item.enabled,
								nextRunAt: input.nextRunAt instanceof Date ? input.nextRunAt : item.nextRunAt,
							}
						: item,
				),
			);
			return { previous };
		},
		onSuccess: (saved, input) => {
			const { title } = scheduleKind(input.kind);
			toast.add({
				description: input.enabled ? t`${title} is on · next ${when(saved.nextRunAt)}` : t`${title} paused`,
			});
		},
		onError: (error, _input, context) => {
			const previous = context?.previous;
			if (previous)
				queryClient.setQueryData(queryKey, (current) =>
					current?.map((item) => (item.id === previous.id ? previous : item)),
				);
			toastError(error, t`Couldn't change this schedule. Try again.`, { allowServerMessage: true });
		},
	});
	const runNow = useMutation({
		...orpc.career.runSchedule.mutationOptions(),
		onSuccess: (_data, { id }) =>
			toast.add({
				description: isSearch(id)
					? searchStarting()
					: t`Checking watched companies within a minute. New roles appear here.`,
			}),
		onError: (error, { id }) =>
			toastError(error, isSearch(id) ? searchNotStarted() : t`Couldn't start checking watched companies. Try again.`, {
				allowServerMessage: true,
			}),
	});
	const isSearch = (id: string) => schedules?.some((row) => row.id === id && row.kind === "role-search");
	// A stable order (kind, then newest): an update must not reshuffle rows that share a creation time.
	const rows = schedules
		?.filter((row) => !deleted.includes(row.id))
		.sort(
			(a, b) =>
				KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
				new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
				a.id.localeCompare(b.id),
		);

	const status = (row: Schedule) => {
		// A one-off's queued run goes by its outcome: still running or retrying, failed after its last try, or done.
		if (!row.intervalDays && row.lastQueuedAt) {
			const run = row.lastRun?.status;
			if (run === "failed") return t`Failed · ${day(row.nextRunAt)} · open to check it`;
			if (run === "queued" || run === "running") return t`Running · ${day(row.nextRunAt)}`;
			if (row.kind === "prepare") return t`Ran ${day(row.nextRunAt)} · done for this interview`;
			return t`Done · ${day(row.nextRunAt)}`;
		}
		if (row.lastRun?.status === "failed") return t`Last run failed · open to check it`;
		let line = when(row.nextRunAt);
		if (isRepeating(row.kind)) {
			const clock = time(row.nextRunAt);
			const next = day(row.nextRunAt);
			const days = row.intervalDays ?? 1;
			line =
				days === 1
					? t`Daily at ${clock} · next ${next}`
					: days === 7
						? t`Weekly at ${clock} · next ${next}`
						: t`Every ${ph({ days: i18n.number(days) })} days at ${clock} · next ${next}`;
		} else if (row.kind === "prepare") {
			const lead = row.lead === "2h" ? t`2 hours before` : row.lead === "morning" ? t`Morning of` : t`24 hours before`;
			line = `${lead} · ${line}`;
		}
		return row.enabled ? line : t`Paused · ${line}`;
	};

	const toggle = (row: Schedule, enabled: boolean) => {
		// Turning a repeating schedule back on starts from its next future run, at the same time of day.
		const nextRunAt =
			enabled && row.intervalDays
				? rollForward(new Date(row.nextRunAt), row.intervalDays, row.timezone)
				: new Date(row.nextRunAt);
		save.mutate({
			id: row.id,
			kind: row.kind as Kind,
			applicationId: row.applicationId,
			query: row.query,
			interviewId: row.interviewId,
			lead: row.lead as Lead | null,
			enabled,
			email: row.email,
			nextRunAt,
			timezone: row.timezone,
			intervalDays: row.intervalDays,
			aiProviderId: row.aiProviderId,
			postingsPerRun: row.postingsPerRun,
		});
	};

	return (
		<section aria-labelledby="schedules">
			<SectionHeading
				id="schedules"
				action={
					<Link to="/dashboard/career/schedules" className="inline-block hover:underline">
						<Trans>Manage</Trans>
					</Link>
				}
			>
				<Trans>Schedules</Trans>
			</SectionHeading>
			{isError ? (
				<CareerLoadError onRetry={() => void refetch()} />
			) : !rows ? (
				<Skeleton className="h-24" />
			) : rows.length === 0 ? (
				<EmptyState variant="compact" title={<Trans>Nothing scheduled yet.</Trans>} />
			) : (
				<List>
					{rows.map((row) => {
						const { title } = scheduleKind(row.kind);
						// A finished one-off has nothing left to run: it opens to pick a new time.
						const finished = !row.intervalDays && Boolean(row.lastQueuedAt);
						return (
							<ListRow
								key={row.id}
								interactive
								trailing={
									!finished && (
										<span className="flex items-center gap-2">
											{canRunNow(row.kind) && row.enabled && (
												<Button
													variant="ghost"
													size="sm"
													className="relative z-10 text-ink-2"
													loading={runNow.isPending && runNow.variables?.id === row.id}
													onClick={() => runNow.mutate({ id: row.id })}
												>
													<Trans>Run now</Trans>
												</Button>
											)}
											<Switch
												aria-label={row.enabled ? t`${title} is on` : t`${title} is off`}
												checked={row.enabled}
												onCheckedChange={(enabled) => toggle(row, enabled)}
											/>
										</span>
									)
								}
							>
								<button
									type="button"
									onClick={() => onOpenSchedule(row.id)}
									className={cn("flex min-w-0 flex-1 flex-col gap-px text-start", rowLinkClassName)}
								>
									<span className="truncate text-sm/[22px] font-medium">{title}</span>
									<span
										className={cn(
											"text-[13px]/[18px]",
											// Beside Run now, a long interval would lose its next run.
											!isRepeating(row.kind) && "truncate",
											row.lastRun?.status === "failed" ? "text-danger-text" : "text-ink-3",
										)}
									>
										{status(row)}
									</span>
								</button>
							</ListRow>
						);
					})}
				</List>
			)}
		</section>
	);
}

// ---- First run ----

/** A new account: import leads, Start blank is its peer, the sample a quiet third; then where to go next. */
function FirstRun() {
	const { startBlank, trySample, creating } = useStartDocument();
	const next: { icon: IconName; title: ReactNode; subtitle: ReactNode; link: ReactElement }[] = [
		{
			icon: "briefcase",
			title: <Trans>Save a job</Trans>,
			subtitle: (
				<Trans>Paste a job link. The posting is kept, so Check, {ASSISTANT_NAME} and your letter can use it.</Trans>
			),
			link: <Link to="/dashboard/applications" search={{ create: true }} />,
		},
		{
			icon: "target",
			title: <Trans>Set your preferences</Trans>,
			subtitle: <Trans>Roles, places and what matters to you. New roles are matched against them.</Trans>,
			link: <Link to="/dashboard/career/knowledge/preferences" />,
		},
		{
			icon: "books",
			title: <Trans>Add facts about your work</Trans>,
			subtitle: <Trans>What you've done, with numbers when you have them. {ASSISTANT_NAME} draws on them.</Trans>,
			link: <Link to="/dashboard/career/knowledge/facts" />,
		},
		{
			icon: "compass",
			title: <Trans>Ask {ASSISTANT_NAME}</Trans>,
			subtitle: <Trans>Bring a question about your search. Needs an AI connection.</Trans>,
			link: <Link to="/dashboard/dorel/{-$conversationId}" params={{ conversationId: undefined }} />,
		},
	];

	return (
		<>
			<DropToImport />
			<HeroCard
				className="mt-5"
				title={<Trans>Start with your resume</Trans>}
				actions={
					<>
						<Button size="lg" className={LG} nativeButton={false} render={<Link to="/dashboard/documents/import" />}>
							<Icon name="file-arrow-up" />
							<Trans>Choose a file</Trans>
						</Button>
						<Button size="lg" variant="secondary" className={LG} disabled={creating} onClick={() => void startBlank()}>
							<Trans>Start blank</Trans>
						</Button>
						<Button size="lg" variant="ghost" className={LG} disabled={creating} onClick={() => void trySample()}>
							<Trans>Try a sample</Trans>
						</Button>
					</>
				}
			>
				<span className="block pointer-coarse:hidden">
					<Trans>
						Import the one you have and every section is laid out for you to refine, or start from a blank page. You can
						also drop a PDF, Word or JSON file anywhere in this window.
					</Trans>
				</span>
				<span className="hidden pointer-coarse:block">
					<Trans>
						Import the one you have and every section is laid out for you to refine, or start from a blank page.
					</Trans>
				</span>
			</HeroCard>
			<Columns
				aside={
					<section aria-labelledby="coming-up">
						<SectionHeading id="coming-up">
							<Trans>Coming up</Trans>
						</SectionHeading>
						<p className="max-w-[36ch] pt-1 text-[13px]/[18px] text-ink-3">
							<Trans>Interviews, follow-ups and offer deadlines appear here once you save a job.</Trans>
						</p>
					</section>
				}
			>
				<section aria-labelledby="when-ready">
					<SectionHeading id="when-ready">
						<Trans>When you're ready</Trans>
					</SectionHeading>
					<List>
						{next.map((item) => (
							<ListRow
								key={item.icon}
								leading={
									<IconTile>
										<Icon name={item.icon} size={20} />
									</IconTile>
								}
								title={item.title}
								subtitle={item.subtitle}
								caret
								render={item.link}
							/>
						))}
					</List>
				</section>
			</Columns>
		</>
	);
}
