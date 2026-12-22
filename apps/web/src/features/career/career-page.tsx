import type { SavedData, SavedItem } from "./hooks";
import type { CoachStarter } from "@reactive-resume/schema/career-starters";
import type { ReactElement } from "react";
import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { coachStarters } from "@reactive-resume/schema/career-starters";
import { Button } from "@reactive-resume/ui/components/button";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { formatList } from "@reactive-resume/utils/locale";
import { useProfile } from "./knowledge/preferences";
import { CareerLoadError } from "./load-state";
import { useApplicationsNeedingAttention } from "./needs-you";
import { ScheduleSheetFor } from "./schedule-shared";
import { ScheduleRows, useSchedules } from "./schedules";
import { useCareerTime, useNow } from "./shared";
import { IconTile, List, ListRow } from "@/components/calm/list-row";
import { Columns, Page, PageBody, RootHeader } from "@/components/calm/page";
import { SectionHeading } from "@/components/calm/section-heading";
import { PhoneHeaderActions } from "@/components/layout/phone-header-actions";
import { SetUpAi } from "@/features/ai/set-up-ai";
import { collectInterviews, upcomingInterviews } from "@/features/applications/interviews";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";
import { orpc } from "@/libs/orpc/client";

type Offer = SavedItem & { data: SavedData<"offer"> };
type ScheduleUrl = { schedule: string | undefined; onScheduleChange: (schedule: string | undefined) => void };

/** C1: Career is one page. A row leads to Dorel's page; Knowledge, Offers and Schedules are rows to their pages. */
export function CareerPage({ schedule, onScheduleChange }: ScheduleUrl) {
	const schedules = useSchedules();
	const profile = useQuery(orpc.career.profile.queryOptions());
	const facts = useQuery(orpc.career.facts.queryOptions({ input: { applicationId: null, all: true } }));
	const stories = useQuery(orpc.career.stories.queryOptions({ input: { applicationId: null } }));
	const empty =
		profile.isSuccess &&
		facts.isSuccess &&
		stories.isSuccess &&
		facts.data.every((fact) => fact.status === "forgotten") &&
		stories.data.length === 0 &&
		profile.data.targetRoles.length === 0 &&
		profile.data.locations.length === 0 &&
		!profile.data.priorities &&
		profile.data.minBase.amount === null &&
		profile.data.maxOfficeDays === null;

	const providers = useHasUsableAiProvider();
	const noAi = !providers.isLoading && !providers.isUnavailable && !providers.hasUsableProvider;

	return (
		<Page>
			<PageBody>
				<RootHeader title={<Trans>Career</Trans>} actions={<PhoneHeaderActions />} />
				{/* Stays mounted once connected, so its dialog can say AI is ready. */}
				<SetUpAi
					className="mt-3"
					needs={<Trans>{ASSISTANT_NAME} needs AI.</Trans>}
					works={<Trans>Today, Knowledge, offers and schedules work without it.</Trans>}
					backLabel={<Trans>Back to Career</Trans>}
				/>
				{empty ? (
					<EmptyState
						className="mt-5"
						title={<Trans>Say what you are looking for</Trans>}
						description={
							<Trans>
								Add your preferences and a few facts about your work. {ASSISTANT_NAME}, Fit and interview prep use them,
								and new roles are matched against them.
							</Trans>
						}
						action={
							<Button nativeButton={false} render={<Link to="/dashboard/career/knowledge/preferences" />}>
								<Trans>Set your preferences</Trans>
							</Button>
						}
						secondary={
							<>
								<Button
									variant="secondary"
									nativeButton={false}
									render={<Link to="/dashboard/career/knowledge/facts" />}
								>
									<Trans>Add facts</Trans>
								</Button>
								<Button
									variant="ghost"
									nativeButton={false}
									render={<Link to="/dashboard/dorel/{-$conversationId}" params={{ conversationId: undefined }} />}
								>
									<Trans>Ask {ASSISTANT_NAME}</Trans>
								</Button>
							</>
						}
					/>
				) : (
					<Columns
						className="mt-5"
						aside={<CareerAside schedules={schedules} onScheduleChange={onScheduleChange} noAi={noAi} />}
					>
						<List>
							<ListRow
								render={<Link to="/dashboard/dorel/{-$conversationId}" params={{ conversationId: undefined }} />}
								leading={
									<IconTile accent>
										<Icon name="sparkle" />
									</IconTile>
								}
								title={<Trans>Talk to {ASSISTANT_NAME}</Trans>}
								subtitle={<Trans>Every conversation, and a new chat</Trans>}
								caret
							/>
						</List>
						{noAi && <StartersWithoutAi />}
					</Columns>
				)}
			</PageBody>
			<ScheduleSheetFor schedule={schedule} onScheduleChange={onScheduleChange} onDelete={schedules.remove} />
		</Page>
	);
}

type Starter = {
	title: string;
	/** What the coach uses to answer it. */
	note: string;
	/** Without AI: the page that already answers it, and what it holds. */
	page: { note: string; link: ReactElement };
};

type StarterKind = CoachStarter | { kind: "week" };

/**
 * The account's three starters, worded as questions with what each one uses. Web asks "What should I do this week?"
 * whenever an application is open (follow-ups and deadlines), ahead of the new-roles question.
 */
function useStarters(): Starter[] {
	const applications = useQuery(applicationsListQueryOptions());
	const opportunities = useQuery(orpc.career.opportunities.queryOptions({ input: {} }));
	const now = useNow();
	const { attention } = useApplicationsNeedingAttention(now);
	const { format } = useCareerTime();
	const open = (applications.data ?? []).filter((application) => application.status !== "closed");
	const next = upcomingInterviews(collectInterviews(open))[0];
	const offered = open.filter((application) => application.status === "offer");
	const today = <Link to="/dashboard" />;
	const word = (starter: StarterKind): Starter => {
		switch (starter.kind) {
			case "interview": {
				const day = next ? format(next.start, { weekday: "long" }) : "";
				return {
					title: t`Prepare for ${day}'s interview at ${starter.company}`,
					note: t`Uses your briefing and stories`,
					page: {
						note: t`Interview prep · a checklist, the people, your stories`,
						link: next ? (
							<Link
								to="/dashboard/applications/$applicationId/{-$tab}"
								params={{ applicationId: next.application.id, tab: "prepare" }}
							/>
						) : (
							today
						),
					},
				};
			}
			case "offers": {
				const company = offered.length === 1 ? offered[0]?.company : undefined;
				return {
					title: company ? t`Should I take the ${company} offer?` : t`Which of my offers fits what I want?`,
					note: t`Compares it with your requirements, never decides for you`,
					page: {
						note: t`Offers · its terms against your requirements, and what is still open`,
						link: <Link to="/dashboard/career/offers" />,
					},
				};
			}
			case "week": {
				const companies = formatList(
					i18n.locale,
					attention
						.toSorted((a, b) => Number(b.step.kind === "offer") - Number(a.step.kind === "offer"))
						.map((item) =>
							item.step.kind === "offer"
								? t`reply to ${item.application.company}`
								: item.step.kind === "closing"
									? t`apply to ${item.application.company}`
									: item.step.stalled
										? t`check on ${item.application.company}`
										: t`follow up with ${item.application.company}`,
						),
				);
				return {
					title: t`What should I do this week?`,
					note: t`Ranks follow-ups and deadlines`,
					page: {
						note:
							attention.length > 0
								? plural(attention.length, {
										one: `Today · # needs you: ${companies}`,
										other: `Today · # need you: ${companies}`,
									})
								: t`Today · your follow-ups and deadlines`,
						link: today,
					},
				};
			}
			case "opportunities":
				return {
					title: t`Which new roles match my priorities?`,
					note: t`Uses your preferences and the roles found`,
					page: { note: t`Today · the new roles found for you`, link: today },
				};
			case "story":
				return {
					title: t`Help me turn an accomplishment into a story`,
					note: t`Situation, task, action, result and reflection`,
					page: {
						note: t`Stories · write one part by part`,
						link: <Link to="/dashboard/career/knowledge/stories/{-$storyId}" params={{ storyId: undefined }} />,
					},
				};
			case "practice":
				return {
					title: t`What interview answers should I practice?`,
					note: t`Uses your stories and applications`,
					page: {
						note: t`Stories · ready to tell in interviews`,
						link: <Link to="/dashboard/career/knowledge/stories/{-$storyId}" params={{ storyId: undefined }} />,
					},
				};
			default:
				return {
					title: t`What kinds of roles fit what I've done so far?`,
					note: t`Uses your facts and preferences`,
					page: {
						note: t`Preferences · what you are looking for`,
						link: <Link to="/dashboard/career/knowledge/preferences" />,
					},
				};
		}
	};
	const base = coachStarters({
		nextInterviewCompany: next?.application.company,
		offers: offered.length,
		opportunities: 0,
	});
	const lead = base.filter((starter) => starter.kind === "interview" || starter.kind === "offers");
	const rest = base.filter((starter) => starter.kind !== "interview" && starter.kind !== "offers");
	const roles = (opportunities.data ?? []).some((row) => !row.trackedApplicationId);
	const kinds: StarterKind[] = [
		...lead,
		...(open.length > 0 ? [{ kind: "week" } as const] : []),
		...(roles ? [{ kind: "opportunities" } as const] : []),
		...rest,
	];
	return kinds.slice(0, 3).map(word);
}

/** N10: no AI, so no composer. The same three questions, each pointing to the page that answers it without AI. */
function StartersWithoutAi() {
	const starters = useStarters();
	return (
		<section aria-labelledby="career-starters-title">
			<h2 id="career-starters-title" className="pt-2 t-section-title">
				<Trans>What you might have asked</Trans>
			</h2>
			<p className="pt-1.5 text-sm text-ink-2">
				<Trans>{ASSISTANT_NAME}'s three starting questions, each answered by a page that needs no AI.</Trans>
			</p>
			<List className="mt-2" aria-label={t`Questions to start from`}>
				{starters.map((starter) => (
					<ListRow
						key={starter.title}
						render={starter.page.link}
						title={starter.title}
						subtitle={starter.page.note}
						trailing={<Icon name="arrow-right" size={20} className="text-ink-3" />}
					/>
				))}
			</List>
		</section>
	);
}

// ---- The aside: rows to Knowledge, Offers and Schedules ----

function CareerAside({
	schedules,
	onScheduleChange,
	noAi,
}: {
	schedules: ReturnType<typeof useSchedules>;
	onScheduleChange: (schedule: string | undefined) => void;
	noAi: boolean;
}) {
	const facts = useQuery(orpc.career.facts.queryOptions({ input: { applicationId: null, all: true } }));
	const stories = useQuery(orpc.career.stories.queryOptions({ input: { applicationId: null } }));
	const { profile } = useProfile();
	const factCount = facts.data?.filter((fact) => fact.status !== "forgotten").length;
	const count = (value: number | undefined) =>
		!value ? undefined : <span className="t-mono text-ink-3">{i18n.number(value)}</span>;

	const money =
		profile?.minBase.amount == null
			? null
			: new Intl.NumberFormat(i18n.locale, {
					style: "currency",
					currency: profile.minBase.currency || "USD",
					maximumFractionDigits: 0,
				}).format(profile.minBase.amount);
	const days = profile?.maxOfficeDays ?? null;
	const preferences =
		[
			money && t`${money} minimum`,
			days === null
				? null
				: days === 0
					? t`remote only`
					: plural(days, { one: "at most # office day a week", other: "at most # office days a week" }),
		]
			.filter(Boolean)
			.join(" · ") || t`Roles, places, pay and ways of working`;

	return (
		<>
			<SectionHeading first>
				<Trans>Knowledge</Trans>
			</SectionHeading>
			<List>
				<ListRow
					render={<Link to="/dashboard/career/knowledge/facts" />}
					title={<Trans>Facts</Trans>}
					subtitle={<Trans>What you've done, in your words</Trans>}
					value={count(factCount)}
					caret
				/>
				<ListRow
					render={<Link to="/dashboard/career/knowledge/stories/{-$storyId}" params={{ storyId: undefined }} />}
					title={<Trans>Stories</Trans>}
					subtitle={<Trans>Ready to tell in interviews</Trans>}
					value={count(stories.data?.length)}
					caret
				/>
				<ListRow
					render={<Link to="/dashboard/career/knowledge/preferences" />}
					title={<Trans>Job search preferences</Trans>}
					subtitle={preferences}
					caret
				/>
			</List>

			<OffersRows />

			<SectionHeading
				action={
					<Link to="/dashboard/career/schedules">
						<Trans>See all</Trans>
					</Link>
				}
			>
				<Trans>Schedules</Trans>
			</SectionHeading>
			<ScheduleRows
				schedules={schedules}
				onOpen={onScheduleChange}
				hide={noAi ? ["role-search", "prepare", "discovery"] : undefined}
			/>
			{noAi ? (
				<p className="pt-2.5 text-[13px]/[18px] text-ink-3">
					<Trans>Reminders need no AI. A briefing refresh does.</Trans>
				</p>
			) : (
				<p className="pt-2.5 text-[13px]/[18px] text-ink-3">
					<Trans>
						What they produce waits in{" "}
						<Link to="/dashboard" className="inline-block font-medium text-accent-text">
							Today
						</Link>
						.
					</Trans>
				</p>
			)}
		</>
	);
}

/** One row per job with an offer (its latest version), soonest answer first; none: a row to add one. */
function OffersRows() {
	const query = useQuery(orpc.career.savedItems.queryOptions({ input: { kind: "offer" } }));
	const { format } = useCareerTime();
	const latest = new Map<string, Offer>();
	for (const item of query.data ?? []) {
		if (item.data.kind !== "offer") continue;
		const key = item.applicationId ?? item.id;
		const kept = latest.get(key);
		if (!kept || new Date(item.createdAt) > new Date(kept.createdAt)) latest.set(key, item as Offer);
	}
	const offers = [...latest.values()]
		.filter((offer) => offer.application?.status !== "closed")
		.toSorted((a, b) => String(a.data.respondBy ?? "~").localeCompare(String(b.data.respondBy ?? "~")));

	return (
		<>
			<SectionHeading>
				<Trans>Offers</Trans>
			</SectionHeading>
			{query.isError && !query.data ? (
				<CareerLoadError onRetry={() => void query.refetch()} />
			) : (
				<List>
					{offers.length === 0 ? (
						<ListRow
							render={<Link to="/dashboard/career/offers" />}
							title={<Trans>Add an offer</Trans>}
							subtitle={<Trans>Check its terms against what you want</Trans>}
							caret
						/>
					) : (
						offers.map((offer) => {
							const reply = offer.data.respondBy
								? t`reply by ${format(offer.data.respondBy, { weekday: "short", day: "numeric", month: "short" })}`
								: null;
							return (
								<ListRow
									key={offer.id}
									render={<Link to="/dashboard/career/offers" search={{ a: offer.id }} />}
									leading={<span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-stage-offer" />}
									title={offer.application?.company ?? t`Deleted application`}
									subtitle={[offer.application?.role, reply].filter(Boolean).join(" · ")}
									caret
								/>
							);
						})
					)}
				</List>
			)}
		</>
	);
}
