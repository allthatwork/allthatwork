import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { legacyDocumentsSearch } from "./-documents-search";
import { Page, RootHeader } from "@/components/calm/page";
import { PhoneHeaderActions } from "@/components/layout/phone-header-actions";
import { useOverlayHistory } from "@/features/career/hooks";
import { useNow, ZoneNamedOnPage } from "@/features/career/shared";
import { TodayHero, TodayPage } from "@/features/career/today";
import { DorelButton } from "@/features/dorel/button";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dashboard/")({
	head: () => ({ meta: [{ title: getPageTitle(t`Today`) }] }),
	validateSearch: (search: Record<string, unknown>) => {
		// Never written by this page: only read off old Documents addresses, to send them on.
		const documents = legacyDocumentsSearch(search);
		return {
			// A schedule's id or "new" opens the schedule sheet, as on Career.
			...(typeof search.schedule === "string" && search.schedule ? { schedule: search.schedule } : {}),
			...(documents ? { documents } : {}),
		};
	},
	beforeLoad: ({ search }) => {
		if (search.documents) throw redirect({ to: "/dashboard/documents", search: search.documents, replace: true });
	},
	component: RouteComponent,
});

function RouteComponent() {
	const { schedule } = Route.useSearch();
	const navigate = Route.useNavigate();
	const overlay = useOverlayHistory();
	const now = useNow();
	const onScheduleChange = (next: string | undefined) => {
		if (!next) return overlay.close(() => void navigate({ search: {}, replace: true }));
		if (!schedule) overlay.open();
		void navigate({ search: { schedule: next }, replace: Boolean(schedule) });
	};

	// The daily brief runs edge to edge: the hero is full width, and the columns below keep the page's side margins.
	return (
		<Page className="@container/today px-0 pt-0 sm:px-0 sm:pt-0 lg:px-0">
			{/* Phones show the title with search and the account; wider screens keep it for assistive technology. */}
			<RootHeader
				title={<Trans>Today</Trans>}
				dorel={false}
				actions={
					<>
						<DorelButton className="sm:hidden" />
						<PhoneHeaderActions />
					</>
				}
				className="px-4 pt-4 pb-3 sm:sr-only"
			/>
			<ZoneNamedOnPage>
				{/* From 640px the brief is the top of the page, so the Dorel button sits in its corner. */}
				<div className="relative">
					<TodayHero now={now} />
					<DorelButton className="absolute end-8 top-4 z-20 max-sm:hidden lg:end-10" />
				</div>
				<div className="px-4 pt-4 pb-12 sm:px-8 sm:pt-6 lg:px-10">
					<TodayPage schedule={schedule} onScheduleChange={onScheduleChange} />
				</div>
			</ZoneNamedOnPage>
		</Page>
	);
}
