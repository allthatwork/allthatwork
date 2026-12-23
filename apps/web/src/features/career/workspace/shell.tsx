import type { SavedItem } from "../hooks";
import type { Application } from "@/features/applications/types";
import type { InterviewTimelineEntry } from "@reactive-resume/schema/applications/data";
import type { WorkspaceTab } from "@reactive-resume/schema/career";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { m, useReducedMotion } from "motion/react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { WORKSPACE_TABS } from "@reactive-resume/schema/career";
import { Button, buttonVariants } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Skeleton } from "@reactive-resume/ui/components/skeleton";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { Tabs, TabsContent } from "@reactive-resume/ui/components/tabs";
import { cn } from "@reactive-resume/utils/style";
import { latest, useOverlayHistory, useSavedItems } from "../hooks";
import { tabLabel, useCareerTime, useNow } from "../shared";
import { ApplyTab } from "./apply";
import { DebriefTab } from "./debrief";
import { FitTab } from "./fit";
import { MessagesTab } from "./messages";
import { ApplicationOverview, workspaceIcons } from "./overview";
import { PractiseTab } from "./practise";
import { PrepareTab, type PrepareTabProps } from "./prepare";
import { QuestionsTab } from "./questions";
import { ReachOut, ReachOutRecord } from "./reach-out";
import { SavedTab } from "./saved";
import { Crumb, CrumbLink } from "@/components/calm/crumb";
import { DorelButtonPlaced, Page, PageBody } from "@/components/calm/page";
import { SectionRail, SectionRailItem } from "@/components/calm/section-rail";
import { StageDot } from "@/components/calm/stage-dot";
import { ApplicationActionsMenu } from "@/features/applications/components/application-actions-menu";
import { ApplicationDetailSheet } from "@/features/applications/components/application-detail-sheet";
import { ApplicationFormSheet } from "@/features/applications/components/application-form-sheet";
import { InterviewDialog } from "@/features/applications/components/interview-dialog";
import { isInterview } from "@/features/applications/interviews";
import { getStageLabel } from "@/features/applications/stages";
import { DorelButton } from "@/features/dorel/button";
import { openFromCoachLink } from "@/features/dorel/store";
import { D1, EASE } from "@/libs/motion";
import { orpc } from "@/libs/orpc/client";

export type WorkspaceSearch = {
	/** An old link to the coach: opens Dorel's panel on This application (or on the archived conversation it names). */
	coach?: true | string | undefined;
	details?: boolean | undefined;
	edit?: "interview" | undefined;
	version?: string | undefined;
	speak?: boolean | undefined;
	story?: string | undefined;
	warmup?: boolean | undefined;
	/** Messages opens with the offer form ("Add the offer's terms"). */
	offer?: "new" | undefined;
	/** Moves to the overview's Build section once, then leaves the address (the waiting line's link). */
	show?: "build" | undefined;
	/** Messages opens on Reach out: a contact, a message just marked as sent, or `true` for the one to ask first. */
	reach?: true | string | undefined;
	/** The interview round to work on, when a link names one (a later round of the same application). */
	round?: string | undefined;
};

/** What every tab receives: the application, and a saved version to show read-only ("Open in Prepare"). */
export type WorkspaceTabProps = {
	application: Application;
	/** A saved item opened from Saved: the tab shows it read-only with "Back to current". */
	version: SavedItem | undefined;
	/** The next interview still to come, or the most recent one if it just ended. */
	interview: InterviewTimelineEntry | undefined;
	/** Practise: open with Speak selected. */
	speak: boolean;
	story?: string | undefined;
	warmup?: boolean | undefined;
	now: Date;
	go: (tab: WorkspaceTab, search?: WorkspaceSearch) => void;
	/** Messages: open the offer form at once, then forget the request once it closes. */
	offerForm?: { open: boolean; onDone: () => void } | undefined;
	/** Messages: write to someone the user knows there instead. */
	reach?: true | string | undefined;
};

const DAY = 86_400_000;
/** The saved items each tab opens read-only. */
const archiveKinds: Record<WorkspaceTab, SavedItem["data"]["kind"][]> = {
	fit: ["fit"],
	questions: [],
	apply: ["answers"],
	prepare: ["briefing", "interview-review"],
	practise: ["practice"],
	debrief: ["debrief"],
	// Messages also holds what was sent to contacts.
	messages: ["reply", "outreach"],
	saved: [],
};

/** The interview a workspace is about: the next one to come, else the latest one if it ended in the last day. */
function currentInterview(application: Application, now: Date) {
	const interviews = application.activity.filter(isInterview).sort((a, b) => +new Date(a.at) - +new Date(b.at));
	const end = (interview: InterviewTimelineEntry) => +new Date(interview.at) + interview.durationMinutes * 60_000;
	return (
		interviews.find((interview) => end(interview) >= +now) ??
		interviews.filter((interview) => +now - end(interview) < DAY).at(-1)
	);
}

/** Rule 7: the tab a stage opens on. Offers are compared in Career, so an offer opens on its messages. */
function defaultTab(application: Application, now: Date): WorkspaceTab {
	const interview = currentInterview(application, now);
	const ended = interview && +new Date(interview.at) + interview.durationMinutes * 60_000 < +now;
	switch (application.status) {
		case "saved":
			return "apply";
		case "applied":
			return "apply";
		case "screening":
		case "interview":
			return ended ? "debrief" : "prepare";
		case "offer":
			return "messages";
		case "closed":
			return "saved";
	}
}

type WorkspaceProps = {
	applicationId: string;
	tab: WorkspaceTab | undefined;
	search: WorkspaceSearch;
};

export function Workspace({ applicationId, tab: requested, search }: WorkspaceProps) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const now = useNow();
	const time = useCareerTime();
	// The round being edited is fixed when the dialog opens; "next interview" can move on while it's open.
	const [editing, setEditing] = useState<{ id: string | null } | null>(null);
	const detailsOpener = useRef<HTMLButtonElement | null>(null);
	const [editDetails, setEditDetails] = useState<Application | null>(null);
	const query = useQuery(orpc.applications.getById.queryOptions({ input: { id: applicationId } }));
	const saved = useSavedItems(applicationId);
	// Items being deleted (Undo still offered) are already gone from the list: leave them out of the badge too.
	const workspace = useQuery(orpc.career.workspace.queryOptions({ input: { applicationId } }));
	const overlay = useOverlayHistory();
	const application = query.data;
	const offer = latest(saved.data, "offer");
	// An old coach link opens Dorel's panel, then leaves the address.
	const coach = search.coach;
	useEffect(() => {
		if (coach === undefined) return;
		void openFromCoachLink(queryClient, applicationId, coach);
		void navigate({
			to: "/dashboard/applications/$applicationId/{-$tab}",
			params: { applicationId, tab: requested },
			search: { ...search, coach: undefined },
			replace: true,
		});
	}, [coach, applicationId, requested, search, navigate, queryClient]);
	// The overview moves to Build once it has loaded; a tab has no Build section, so there it only leaves the address.
	const show = search.show;
	const onBuildShown = () =>
		void navigate({
			to: "/dashboard/applications/$applicationId/{-$tab}",
			params: { applicationId, tab: requested },
			search: { ...search, show: undefined },
			replace: true,
			resetScroll: false,
		});
	const leaveShow = useEffectEvent(onBuildShown);
	useEffect(() => {
		if (show && requested) leaveShow();
	}, [show, requested]);
	// Motion's reduced-motion setting keeps opacity fades; the tab swap ends at once instead.
	const reduceMotion = useReducedMotion();

	if (query.isPending)
		return (
			// E3: the page at its final size, the crumb real, the rest still grey, and the loader with its words.
			<Page className="relative h-svh flex-none overflow-y-auto">
				<PageBody>
					<div className="flex min-h-7 items-center">
						<Crumb>
							<CrumbLink to="/dashboard/applications">
								<Trans>Applications</Trans>
							</CrumbLink>
						</Crumb>
					</div>
					<Skeleton className="mt-3 h-9 w-72 max-w-full" />
					<p role="status" className="mt-3 flex items-center gap-2 text-sm text-ink-2">
						<Spinner decorative />
						<Trans>Loading application…</Trans>
					</p>
					<Skeleton className="mt-8 h-40 w-full rounded-xl" />
					<Skeleton className="mt-6 h-14 w-full" />
					<Skeleton className="mt-2 h-14 w-full" />
				</PageBody>
			</Page>
		);
	if (!application)
		return (
			<div className="grid min-h-svh place-content-center justify-items-center gap-3 p-6 text-center">
				<p role="alert" className="font-display text-[22px] leading-7">
					<Trans>This application couldn't be opened.</Trans>
				</p>
				<Link to="/dashboard/applications" className={cn(buttonVariants({ variant: "secondary" }))}>
					<Trans>Back to applications</Trans>
				</Link>
			</div>
		);

	const tab = requested ?? defaultTab(application, now);
	// A link to a later round names it; otherwise the next one to come.
	const named = search.round
		? application.activity.find(
				(entry): entry is InterviewTimelineEntry => isInterview(entry) && entry.id === search.round,
			)
		: undefined;
	const interview = search.warmup && search.round ? named : (named ?? currentInterview(application, now));
	const version = search.version ? saved.data?.find((item) => item.id === search.version) : undefined;
	const archived = search.version !== undefined;
	const archiveUnavailable = archived && (!version || !archiveKinds[tab].includes(version.data.kind));
	const waiting = saved.isPending || (!archived && tab !== "saved" && workspace.isPending);
	const failed =
		(saved.isError && saved.data === undefined) ||
		(!archived && tab !== "saved" && workspace.isError && workspace.data === undefined);
	const blocked = waiting || failed || archiveUnavailable;
	// Tabs fade their own panel in (120ms), so the page-wide view transition would only add a second fade.
	const go = (next: WorkspaceTab, nextSearch: WorkspaceSearch = {}) =>
		void navigate({
			to: "/dashboard/applications/$applicationId/{-$tab}",
			params: { applicationId, tab: next },
			// The chosen round stays chosen from tab to tab.
			search: { ...(search.round ? { round: search.round } : {}), ...nextSearch },
			viewTransition: false,
		});
	const setSearch = (patch: WorkspaceSearch, push = false) =>
		void navigate({
			to: "/dashboard/applications/$applicationId/{-$tab}",
			params: { applicationId, tab: requested },
			search: { ...search, ...patch },
			replace: !push,
		});
	const openSearch = (patch: WorkspaceSearch) => {
		overlay.open();
		setSearch(patch, true);
	};
	const closeSearch = (patch: WorkspaceSearch) => overlay.close(() => setSearch(patch));
	const props: WorkspaceTabProps = {
		application,
		version,
		interview,
		now,
		go,
		speak: search.speak === true,
		story: search.story,
		warmup: search.warmup === true,
		reach: search.reach,
		offerForm: { open: search.offer === "new", onDone: () => setSearch({ offer: undefined }) },
	};
	const editOpen = search.edit === "interview";
	if (editOpen && !editing) setEditing({ id: interview?.id ?? null });
	if (!editOpen && editing) setEditing(null);
	const editingId = editing ? editing.id : (interview?.id ?? null);
	const editingInterview = application.activity.filter(isInterview).find((entry) => entry.id === editingId);
	return (
		// `relative` keeps the screen-reader text inside this scroller. Without it the text stretches the document, and
		// moving to Build scrolls the whole app.
		<Page className="relative h-svh flex-none overflow-y-auto">
			<PageBody className={!requested ? "pb-0" : undefined}>
				<div className="flex min-h-7 items-center justify-between gap-3">
					{!requested && (
						<Link to="/dashboard/applications" className="flex items-center gap-1 t-ui text-ink-2 sm:hidden">
							<Icon name="caret-left" />
							<Trans>Applications</Trans>
						</Link>
					)}
					<Crumb className={!requested ? "max-sm:hidden" : undefined}>
						<CrumbLink to="/dashboard/applications">
							<Trans>Applications</Trans>
						</CrumbLink>
						{requested && (
							<Link to="/dashboard/applications/$applicationId/{-$tab}" params={{ applicationId, tab: undefined }}>
								<bdi>{application.company}</bdi>
							</Link>
						)}
					</Crumb>
					<div className="ms-auto flex items-center gap-1">
						<DorelButton />
						{/* Phones, on the overview: back, Dorel and ⋯ in the top bar. */}
						{!requested && (
							<ApplicationActionsMenu
								application={application}
								className="-me-1.5 sm:hidden [&_[data-slot=icon]]:size-5 [&_button]:size-9"
							/>
						)}
					</div>
				</div>
				{/* The header above has the Dorel button; the tabs' own headers leave it out. */}
				<DorelButtonPlaced value>
					{!requested ? (
						<ApplicationOverview
							application={application}
							interview={interview}
							now={now}
							saved={saved.data ?? []}
							savedPending={saved.isPending}
							savedFailed={saved.isError}
							onRetrySaved={() => void saved.refetch()}
							go={go}
							{...(show ? { onBuildShown } : {})}
							onDetails={(opener) => {
								detailsOpener.current = opener;
								openSearch({ details: true });
							}}
							onEdit={() => openSearch({ edit: "interview" })}
						/>
					) : (
						<div className="mt-3 flex min-w-0 flex-col gap-6 lg:flex-row lg:items-start lg:gap-12">
							<div className="w-full shrink-0 lg:w-[200px]">
								<Link
									to="/dashboard/applications/$applicationId/{-$tab}"
									params={{ applicationId, tab: undefined }}
									className="mb-4 hidden gap-0.5 px-2.5 pt-1 lg:grid"
								>
									<bdi className="t-label">{application.company}</bdi>
									<span className="flex items-center gap-1.5 text-[13px]/[18px] text-ink-3">
										<StageDot status={application.status}>{null}</StageDot>
										{application.status === "saved"
											? t`Saved · not applied yet`
											: application.status === "offer" && offer?.data.respondBy
												? t`Offer · reply by ${time.format(offer.data.respondBy, { weekday: "short", day: "numeric", month: "short" })}`
												: interview
													? t`${getStageLabel(application.status)} · ${time.day(interview.at)}`
													: application.status === "applied"
														? t`Applied · ${time.recordedDate(application.appliedAt)}`
														: getStageLabel(application.status)}
									</span>
								</Link>
								<SectionRail aria-label={t`Application workspace`}>
									{WORKSPACE_TABS.map((value) => (
										<SectionRailItem
											key={value}
											icon={workspaceIcons[value]}
											to="/dashboard/applications/$applicationId/{-$tab}"
											params={{ applicationId, tab: value }}
											search={search.round ? { round: search.round } : {}}
										>
											{tabLabel(value)}
										</SectionRailItem>
									))}
								</SectionRail>
							</div>
							<Tabs value={tab} className="min-w-0 flex-1 gap-0">
								{WORKSPACE_TABS.map((value) => (
									<TabsContent key={value} value={value} className="@container min-w-0">
										{value === tab && (
											<m.div
												className="relative"
												initial={reduceMotion ? false : { opacity: 0, transform: "translateY(4px)" }}
												animate={{ opacity: 1, transform: "translateY(0px)" }}
												transition={{ duration: D1, ease: EASE }}
											>
												{blocked ? (
													<div className="grid justify-items-start gap-3 rounded-xl border border-line p-5">
														{waiting ? (
															<p role="status" className="flex items-center gap-2 text-sm text-ink-2">
																<Spinner decorative />
																{archived ? <Trans>Loading saved version…</Trans> : <Trans>Loading workspace…</Trans>}
															</p>
														) : (
															<p role="alert" className="text-sm text-ink-2">
																{failed ? (
																	archived ? (
																		<Trans>This saved version couldn't be loaded.</Trans>
																	) : (
																		<Trans>This workspace couldn't be loaded.</Trans>
																	)
																) : version ? (
																	<Trans>This saved version belongs to a different tab. Open it from Library.</Trans>
																) : (
																	<Trans>This saved version is no longer available.</Trans>
																)}
															</p>
														)}
														<div className="flex flex-wrap gap-2">
															{failed && (
																<Button
																	size="sm"
																	variant="secondary"
																	onClick={() => {
																		void saved.refetch();
																		if (!archived) void workspace.refetch();
																	}}
																>
																	<Trans>Try again</Trans>
																</Button>
															)}
															{archived && (
																<Button size="sm" variant="secondary" onClick={() => setSearch({ version: undefined })}>
																	<Trans>Back to current</Trans>
																</Button>
															)}
														</div>
													</div>
												) : (
													<>
														{version && (
															<div className="mb-4 flex min-h-11 flex-wrap items-center gap-3 rounded-lg bg-info-soft px-3.5 py-2 text-[13px]/[18px] text-info-text">
																<Icon name="clock-counter-clockwise" size={18} />
																<span className="flex-1">{t`Saved ${time.when(version.createdAt)} · read-only`}</span>
																<Button
																	size="sm"
																	variant="ghost"
																	className="text-info-text"
																	onClick={() => setSearch({ version: undefined })}
																>
																	<Trans>Back to current</Trans>
																</Button>
															</div>
														)}
														<TabBody tab={value} {...props} onEditDetails={() => setEditDetails(application)} />
													</>
												)}
											</m.div>
										)}
									</TabsContent>
								))}
							</Tabs>
						</div>
					)}
				</DorelButtonPlaced>
			</PageBody>
			<ApplicationDetailSheet
				application={search.details && !editDetails ? application : null}
				onOpenChange={(open) => !open && closeSearch({ details: undefined })}
				onEditDetails={setEditDetails}
				returnFocus={() =>
					detailsOpener.current?.isConnected
						? detailsOpener.current
						: document.querySelector<HTMLElement>("[data-details-trigger]")
				}
			/>
			<ApplicationFormSheet
				open={!!editDetails}
				application={editDetails}
				onOpenChange={(open) => !open && setEditDetails(null)}
			/>
			<InterviewDialog
				application={application}
				interview={editOpen ? (editingInterview ?? null) : null}
				open={search.edit === "interview"}
				onOpenChange={(open) => (open ? openSearch({ edit: "interview" }) : closeSearch({ edit: undefined }))}
			/>
		</Page>
	);
}

function TabBody({ tab, onEditDetails, ...props }: PrepareTabProps & { tab: WorkspaceTab }) {
	switch (tab) {
		case "fit":
			return <FitTab {...props} />;
		case "questions":
			return <QuestionsTab {...props} />;
		case "apply":
			return <ApplyTab {...props} />;
		case "prepare":
			return <PrepareTab {...props} onEditDetails={onEditDetails} />;
		case "practise":
			return <PractiseTab {...props} />;
		case "debrief":
			return <DebriefTab {...props} />;
		case "messages":
			if (props.version?.data.kind === "outreach") return <ReachOutRecord {...props} item={props.version} />;
			return props.reach ? <ReachOut {...props} reach={props.reach} /> : <MessagesTab {...props} />;
		case "saved":
			return <SavedTab {...props} />;
	}
}
