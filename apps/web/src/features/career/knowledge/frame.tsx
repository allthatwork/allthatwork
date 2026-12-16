import type { ReactNode } from "react";
import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Tabs, TabsCount, TabsList, TabsTrigger } from "@reactive-resume/ui/components/tabs";
import { CareerCrumb } from "../career-crumb";
import { useRemoving } from "../removing";
import { Page, PageBody, PageHeader } from "@/components/calm/page";
import { PhoneHeaderActions } from "@/components/layout/phone-header-actions";
import { orpc } from "@/libs/orpc/client";

type KnowledgeSection = "facts" | "stories" | "preferences" | "curate" | "import";

type KnowledgeFrameProps = {
	current: KnowledgeSection;
	/** The sub-page's header actions: its one accent button, or its save status. */
	actions?: ReactNode;
	/** The tab lists beside its details (Facts in Split): it takes the full width instead of the reading width. */
	wide?: boolean;
	/**
	 * Actions too wide to share a phone's row with the title (Facts): under 640px the title keeps its width and the
	 * actions that don't fit wrap to the row below, as the Documents header does. Without it the title shrinks to fit.
	 */
	wrapActions?: boolean;
	children: ReactNode;
};

/** Knowledge (C2, C5, C6): one header under a link to Career, the tabs (with counts), then the sub-page. */
export function KnowledgeFrame({ current, actions, wide = false, wrapActions = false, children }: KnowledgeFrameProps) {
	const facts = useQuery(orpc.career.facts.queryOptions({ input: { applicationId: null, all: true } }));
	const stories = useQuery(orpc.career.stories.queryOptions({ input: { applicationId: null } }));
	// Stories being deleted (Undo still offered) are already gone from the list: leave them out here too.
	const removing = useRemoving((state) => state.ids);
	const factCount = facts.data?.filter((fact) => fact.status !== "forgotten" && fact.status !== "archived").length;
	const storyCount = stories.data?.filter((story) => !removing.has(story.id)).length;

	return (
		<Page>
			<PageBody className={wide ? "max-w-none" : undefined}>
				<PageHeader
					// The shared header's title grows from nothing (flex-1), so it gives way to the actions; here it starts at its
					// own width on a phone instead, and the actions wrap.
					className={wrapActions ? "max-sm:[&_h1]:basis-auto" : undefined}
					crumb={<CareerCrumb />}
					title={<Trans>Knowledge</Trans>}
					actions={
						<>
							{actions}
							<PhoneHeaderActions />
						</>
					}
				/>
				<Tabs
					value={current}
					className="-mx-4 mt-3 max-w-[100vw] [scrollbar-width:none] overflow-x-auto px-4 sm:mx-0 sm:max-w-none sm:px-0"
				>
					<TabsList variant="line" aria-label={t`Knowledge`} className="w-full justify-start">
						<TabsTrigger
							value="facts"
							nativeButton={false}
							render={
								<Link to="/dashboard/career/knowledge/facts" aria-current={current === "facts" ? "page" : undefined} />
							}
						>
							<Trans>Facts</Trans>
							{factCount !== undefined && factCount > 0 && <TabsCount>{i18n.number(factCount)}</TabsCount>}
						</TabsTrigger>
						<TabsTrigger
							value="stories"
							nativeButton={false}
							render={
								<Link
									to="/dashboard/career/knowledge/stories/{-$storyId}"
									params={{ storyId: undefined }}
									aria-current={current === "stories" ? "page" : undefined}
								/>
							}
						>
							<Trans>Stories</Trans>
							{storyCount !== undefined && storyCount > 0 && <TabsCount>{i18n.number(storyCount)}</TabsCount>}
						</TabsTrigger>
						<TabsTrigger
							value="preferences"
							nativeButton={false}
							render={
								<Link
									to="/dashboard/career/knowledge/preferences"
									aria-current={current === "preferences" ? "page" : undefined}
								/>
							}
						>
							<Trans context="Career preferences: the roles, places, pay and ways of working you want">
								Preferences
							</Trans>
						</TabsTrigger>
						<TabsTrigger
							value="curate"
							nativeButton={false}
							render={
								<Link
									to="/dashboard/career/knowledge/curate"
									aria-current={current === "curate" ? "page" : undefined}
								/>
							}
						>
							<Trans context="Knowledge: choose what the AI sees and keep facts and stories tidy">Curate</Trans>
						</TabsTrigger>
						<TabsTrigger
							value="import"
							nativeButton={false}
							render={
								<Link
									to="/dashboard/career/knowledge/import"
									aria-current={current === "import" ? "page" : undefined}
								/>
							}
						>
							<Trans>Import</Trans>
						</TabsTrigger>
					</TabsList>
				</Tabs>
				{children}
			</PageBody>
		</Page>
	);
}
