import type { FiltersChange, ShownSnapshot } from "@/features/applications/filter";
import type { Application, ApplicationSummary } from "@/features/applications/types";
import type { ApplicationFilters, ApplicationSort } from "@reactive-resume/schema/applications/filters";
import type { ListColumn, ListColumnId } from "@reactive-resume/schema/applications/layout";
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { t } from "@lingui/core/macro";
import { Plural, Trans } from "@lingui/react/macro";
import { HotkeysProvider, useHotkey } from "@tanstack/react-hotkeys";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, stripSearchParams, useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import z from "zod";
import { DEFAULT_APPLICATION_SORT } from "@reactive-resume/schema/applications/filters";
import {
	APPLICATIONS_TABS,
	DEFAULT_LIST_COLUMNS,
	openingOf,
	resolveColumnsWithWidths,
	resolveListColumns,
} from "@reactive-resume/schema/applications/layout";
import { Button } from "@reactive-resume/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Icon } from "@reactive-resume/ui/components/icon";
import { SegmentedControl, SegmentedControlItem } from "@reactive-resume/ui/components/segmented-control";
import { Skeleton } from "@reactive-resume/ui/components/skeleton";
import { toast } from "@reactive-resume/ui/components/toast";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { FilterField } from "@/components/calm/filter-bar";
import { Page } from "@/components/calm/page";
import { useMarkSplitScreen } from "@/components/layout/navigation";
import { FILL_SCREEN_ATTRIBUTE } from "@/components/layout/page";
import { PhoneHeaderActions } from "@/components/layout/phone-header-actions";
import { takePostingCapture } from "@/features/applications/capture";
import { AddApplicationDialog } from "@/features/applications/components/add-application-dialog";
import { ApplicationDetailSheet } from "@/features/applications/components/application-detail-sheet";
import { ApplicationFormSheet } from "@/features/applications/components/application-form-sheet";
import { ApplicationsSplit, opensOnDetails } from "@/features/applications/components/applications-split";
import { ApplicationBoard } from "@/features/applications/components/board";
import { ApplicationCalendar } from "@/features/applications/components/calendar-view";
import { ColumnsButton } from "@/features/applications/components/columns-button";
import { ExportApplicationsSheet } from "@/features/applications/components/export-applications-sheet";
import { FilterBar } from "@/features/applications/components/filters/filter-bar";
import { PhoneFilters } from "@/features/applications/components/filters/filter-sheet";
import { ImportApplicationsSheet } from "@/features/applications/components/import-applications-sheet";
import { ApplicationInsights, InsightsSkeleton } from "@/features/applications/components/insights-view";
import { LaneShortcuts } from "@/features/applications/components/lane-shortcuts";
import { ApplicationList } from "@/features/applications/components/list-view";
import { PhoneSortButton, SortButton } from "@/features/applications/components/sort-button";
import { ManageViewsSheet } from "@/features/applications/components/views/manage-views-sheet";
import { PinnedViews } from "@/features/applications/components/views/pinned-views";
import { SaveViewDialog } from "@/features/applications/components/views/save-view-dialog";
import { ViewsButton } from "@/features/applications/components/views/views-button";
import { clearAll, matchesFilters, mergeSnapshot, sameFilters, withHeld } from "@/features/applications/filter";
import {
	filterSearchShape,
	filtersFromSearch,
	hasFilterParams,
	searchFromFilters,
	sortFromSearch,
} from "@/features/applications/filter-search";
import { needsFollowUp, useNoReplyDays, useShownStep, useStalledDays } from "@/features/applications/next-step";
import { isFromNavigation, resolveTab, useListLayout } from "@/features/applications/opening";
import {
	applicationDetailQueryOptions,
	applicationsFullListQueryOptions,
	applicationsListQueryOptions,
	hydrateApplicationDetail,
} from "@/features/applications/queries";
import { filtersOfView, isViewEdited, viewFiltersOf } from "@/features/applications/saved-views";
import { useSaveWaitingMovesOnLeave } from "@/features/applications/use-application-actions";
import { applicationLanesQueryOptions, useApplicationLanes } from "@/features/applications/use-application-lanes";
import { resizeColumnChange, useApplicationsLayout } from "@/features/applications/use-applications-layout";
import { useOpenApplication } from "@/features/applications/use-open-application";
import { usePinnedViews } from "@/features/applications/use-pinned-views";
import { useRememberedFilters } from "@/features/applications/use-remembered-filters";
import { useReturnArrival, useReturnPlace } from "@/features/applications/use-return-place";
import { isNameTaken, useSavedViews } from "@/features/applications/use-saved-views";
import { useTabLabels } from "@/features/applications/use-tab-labels";
import { useToolbarLines } from "@/features/applications/use-toolbar-lines";
import { useCareerTime, useNow } from "@/features/career/shared";
import { DorelButton } from "@/features/dorel/button";
import { DorelShortcut } from "@/features/dorel/dock";
import { useDorelPanel } from "@/features/dorel/store";
import { useShortcutSettings } from "@/features/keyboard-shortcuts/settings";
import { useShortcutsPage } from "@/features/keyboard-shortcuts/store";
import { toastError } from "@/libs/error-message";
import { ENTER_CLASS } from "@/libs/motion";
import { orpc } from "@/libs/orpc/client";
import { getPageTitle } from "@/libs/seo";

type View = (typeof APPLICATIONS_TABS)[number];

const searchSchema = z.object({
	// Left out, the tab comes from the account's setting (Settings, Preferences); named, it wins.
	view: z.enum(APPLICATIONS_TABS).optional().catch(undefined),
	// Deep links: open Add, or one application.
	create: z.boolean().default(false).catch(false),
	applicationId: z.string().optional().catch(undefined),
	...filterSearchShape,
});
type Search = z.output<typeof searchSchema>;
const defaultSearch: Partial<Search> = { create: false };

// How long the page waits for the list and lanes before drawing anyway (a skeleton, or rows in the default order).
const LOADER_WAIT_MS = 1000;

export const Route = createFileRoute("/dashboard/applications/")({
	head: () => ({ meta: [{ title: getPageTitle(t`Applications`) }] }),
	component: RouteComponent,
	validateSearch: searchSchema,
	search: { middlewares: [stripSearchParams(defaultSearch)] },
	// Arrive with the list, as Documents does: a new account sees "Follow each job from saved to offer" at once, not a toolbar and a
	// skeleton that then vanish. The lanes come with it when they're quick, so rows first draw in the owner's lane order;
	// slow or failing requests never hold the page (it shows the defaults and the lanes' own error). A failed list still
	// renders the page, which shows its error and retry.
	// The two requests can share one batch, so one bound covers both.
	loader: async ({ context }) => {
		await Promise.race([
			Promise.allSettled([
				context.queryClient.ensureQueryData(applicationsListQueryOptions()),
				context.queryClient.ensureQueryData(applicationLanesQueryOptions()),
			]),
			new Promise((resolve) => setTimeout(resolve, LOADER_WAIT_MS)),
		]);
	},
});

const NO_SNAPSHOT: ShownSnapshot = new Map();

const NO_VIEW = { viewId: null, viewColumns: null };

function RouteComponent() {
	useShortcutsPage(t`Applications`);
	useSaveWaitingMovesOnLeave();
	const search = Route.useSearch();
	const { create, applicationId } = search;
	const navigate = useNavigate({ from: Route.fullPath });
	const phone = useBreakpoint() === "mobile";
	const { session } = Route.useRouteContext();
	const accountId = session.user.id;
	const { filters: addressFilters } = filtersFromSearch(search);
	const { layout, update: updateLayout } = useApplicationsLayout();
	// Where a visit starts: the address's tab, else the account's setting. Table or Split is the browser tab's own once
	// picked on the screen, else the setting's.
	const opening = openingOf(layout);
	const view: View = search.view ?? opening.opensWith;
	const [listLayout, setListLayout] = useListLayout(accountId, opening.listLayout);
	const savedViews = useSavedViews();
	const views = savedViews.views;
	const pins = usePinnedViews(accountId, savedViews.loaded);
	const router = useRouter();
	// Chosen in the navigation: the setting's tab, not the one this browser tab last showed.
	const [fromNavigation] = useState(() => isFromNavigation(router.state.location.state));
	const returnArrival = useReturnArrival({
		account: accountId,
		applicationId,
		create,
		// What the address asked for on arrival: a view, filters or a posting to save are destinations of their own.
		explicit:
			new URLSearchParams(window.location.search).has("view") ||
			hasFilterParams(search) ||
			window.location.hash.startsWith("#posting="),
		fromEditor: router.state.resolvedLocation?.pathname.startsWith("/builder") ?? false,
	});
	const { viewId, viewColumns, setTabView, filtersReady } = useRememberedFilters({
		search,
		views,
		entryTab: returnArrival.found?.back ? returnArrival.found.place.tab : null,
		onRestore: (stored) =>
			void navigate({ replace: true, resetScroll: false, search: (prev: Search) => ({ ...prev, ...stored }) }),
	});
	const activeView = (viewId !== null && views?.find((item) => item.id === viewId)) || null;
	const inView = viewId !== null && (views === undefined || activeView !== null);
	const sort =
		sortFromSearch(search) ?? (inView ? DEFAULT_APPLICATION_SORT : (layout.sort ?? DEFAULT_APPLICATION_SORT));
	const accountColumns: ListColumn[] = layout.listColumns ?? DEFAULT_LIST_COLUMNS.map((id) => ({ id }));
	const columnIds: ListColumnId[] = inView
		? (viewColumns ?? activeView?.layout.listColumns ?? accountColumns.map((column) => column.id))
		: accountColumns.map((column) => column.id);
	// Typing filters at once; the address gets the text 300ms after typing stops.
	const [query, setQuery] = useState(addressFilters.q);
	const [addressQuery, setAddressQuery] = useState(addressFilters.q);
	if (addressFilters.q !== addressQuery) {
		setAddressQuery(addressFilters.q);
		if (addressFilters.q !== query.trim()) setQuery(addressFilters.q);
	}
	const filters: ApplicationFilters = { ...addressFilters, q: query };
	const overlayScope = `applications-overlay-${useId()}`;
	const pageRef = useRef<HTMLDivElement>(null);
	const collectionRef = useRef<HTMLDivElement>(null);
	const openingControl = useRef<HTMLElement | null>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const [capture, setCapture] = useState(takePostingCapture);
	const [adding, setAdding] = useState(!!capture);
	const [importing, setImporting] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [exportLoading, setExportLoading] = useState(false);
	const lanes = useApplicationLanes();
	const [editing, setEditing] = useState<Application | null>(null);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	// Views animate in only after a switch, never on the page's first render.
	const [viewSwitched, setViewSwitched] = useState(false);
	const [savingView, setSavingView] = useState(false);
	const [managingViews, setManagingViews] = useState(false);

	const { data: applications, isPending, isError, isFetching, refetch } = useQuery(applicationsListQueryOptions());
	const { data: profile } = useQuery(orpc.career.profile.queryOptions());
	const noReplyDays = useNoReplyDays();
	const stalledDays = useStalledDays();
	const { timeZone } = useCareerTime();
	const now = useNow();
	const context = { now, noReplyDays, stalledDays, timeZone };
	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	useHotkey(
		"/",
		(event) => {
			if (event.keyCode === 229) return;
			searchRef.current?.focus();
		},
		{
			enabled: characterShortcuts && Boolean(applications?.length),
			target: pageRef,
			meta: { name: t`Filter applications` },
		},
	);

	const setSearch = (patch: Partial<Search>, replace = false) =>
		void navigate({ replace, resetScroll: false, search: (prev: Search) => ({ ...prev, ...patch }) });
	const setFilters: FiltersChange = (next, options) => {
		if (next.q !== query) setQuery(next.q);
		setSearch(searchFromFilters(next, sort), options?.replace ?? false);
	};
	const showStalled = () => {
		setQuery("");
		setViewSwitched(true);
		setSearch({ ...searchFromFilters({ ...clearAll(), attention: ["stalled"] }, sort), view: "list" });
	};
	const setSort = (next: ApplicationSort) => {
		if (!inView) updateLayout({ sort: next });
		setSearch(searchFromFilters(filters, next));
	};
	const setColumns = (next: ListColumn[]) =>
		inView ? setTabView({ viewId, viewColumns: next.map((column) => column.id) }) : updateLayout({ listColumns: next });
	const resetColumns = () =>
		inView ? setTabView({ viewId, viewColumns: [...DEFAULT_LIST_COLUMNS] }) : updateLayout({ listColumns: null });
	const resizeColumn = (id: ListColumnId, width: number | null) => updateLayout(resizeColumnChange(layout, id, width));

	useEffect(() => {
		if (query.trim() === addressQuery) return;
		const timer = window.setTimeout(
			() =>
				void navigate({
					replace: true,
					resetScroll: false,
					search: (prev: Search) => ({ ...prev, q: query.trim() || undefined }),
				}),
			300,
		);
		return () => window.clearTimeout(timer);
	}, [query, addressQuery, navigate]);

	const legacyClosed = search.closed !== undefined || search.followUp !== undefined || search.needsYou !== undefined;
	useEffect(() => {
		if (!legacyClosed) return;
		void navigate({
			replace: true,
			resetScroll: false,
			search: (prev: Search) => {
				const { filters: mapped, sort: sorted } = filtersFromSearch(prev);
				return {
					...prev,
					...searchFromFilters(mapped, sorted),
					closed: undefined,
					followUp: undefined,
					needsYou: undefined,
				};
			},
		});
	}, [legacyClosed, navigate]);

	const viewGone = viewId !== null && views !== undefined && activeView === null;
	useEffect(() => {
		if (!viewGone) return;
		setTabView(NO_VIEW);
		void navigate({
			replace: true,
			resetScroll: false,
			search: (prev: Search) => ({ ...prev, sort: undefined, dir: undefined }),
		});
	}, [viewGone, setTabView, navigate]);

	const queryClient = useQueryClient();
	const { data: fullApplications } = useQuery({ ...applicationsFullListQueryOptions(), enabled: exporting });

	const PREFETCH_LIMIT = 12;
	const prefetchInFlight = useRef(new Set<string>());
	const prefetch = useCallback(
		(id: string) => {
			const options = applicationDetailQueryOptions(id);
			if (
				prefetchInFlight.current.has(id) ||
				prefetchInFlight.current.size >= PREFETCH_LIMIT ||
				queryClient.getQueryData(options.queryKey) ||
				queryClient.getQueryState(options.queryKey)?.fetchStatus === "fetching"
			)
				return;
			prefetchInFlight.current.add(id);
			void queryClient
				.fetchQuery(options)
				.catch(() => {})
				.finally(() => prefetchInFlight.current.delete(id));
		},
		[queryClient],
	);

	useEffect(() => {
		if (!applications) return;
		for (const application of applications) hydrateApplicationDetail(queryClient, application);
	}, [applications, queryClient]);

	useEffect(() => {
		let timer: number | undefined;
		const openControl = (target: EventTarget | null) =>
			target instanceof Element ? target.closest<HTMLElement>("[data-application-open]") : null;
		const onPointerOver = (event: PointerEvent) => {
			const open = openControl(event.target);
			if (!open || open.contains(event.relatedTarget as Node | null)) return;
			const id = open.closest<HTMLElement>("[data-application-id]")?.dataset.applicationId;
			if (!id) return;
			window.clearTimeout(timer);
			timer = window.setTimeout(() => prefetch(id), 120);
		};
		const onPointerOut = (event: PointerEvent) => {
			const open = openControl(event.target);
			if (open && !open.contains(event.relatedTarget as Node | null)) window.clearTimeout(timer);
		};
		const onFocusIn = (event: FocusEvent) => {
			const id = openControl(event.target)?.closest<HTMLElement>("[data-application-id]")?.dataset.applicationId;
			if (id) {
				window.clearTimeout(timer);
				prefetch(id);
			}
		};
		document.addEventListener("pointerover", onPointerOver);
		document.addEventListener("pointerout", onPointerOut);
		document.addEventListener("focusin", onFocusIn);
		return () => {
			document.removeEventListener("pointerover", onPointerOver);
			document.removeEventListener("pointerout", onPointerOut);
			document.removeEventListener("focusin", onFocusIn);
			window.clearTimeout(timer);
		};
	}, [prefetch]);
	const filterByTag = useCallback(
		(tag: string) =>
			void navigate({
				resetScroll: false,
				search: (prev: Search) => {
					const { filters: current } = filtersFromSearch(prev);
					return current.tag.includes(tag) ? prev : { ...prev, tag: [...current.tag, tag] };
				},
			}),
		[navigate],
	);

	useEffect(() => {
		if (!create) return;
		// oxlint-disable-next-line react/set-state-in-effect -- takes the one-shot ?create flag from the address, then clears it
		setAdding(true);
		void navigate({ replace: true, resetScroll: false, search: (prev: Search) => ({ ...prev, create: false }) });
	}, [create, navigate]);

	const filtersKey = JSON.stringify(filters);
	const isMatch = (application: ApplicationSummary) => matchesFilters(application, filters, context);
	const [snapshot, setSnapshot] = useState<{ key: string; shown: ShownSnapshot } | null>(null);
	const current = snapshot?.key === filtersKey ? snapshot.shown : NO_SNAPSHOT;
	const { matching, shown: visible, stale } = withHeld(applications ?? [], isMatch, current);
	const merged = applications ? mergeSnapshot(current, matching) : null;
	if (merged) setSnapshot({ key: filtersKey, shown: merged });

	const filterProps = {
		applications: applications ?? [],
		filters,
		onChange: setFilters,
		context,
		lanes: profile?.lanes ?? [],
		matching: matching.length,
	};

	const edited = activeView ? isViewEdited(activeView, { filters, sort, columns: columnIds }) : false;
	const countOf = (view: ApplicationView | null) =>
		(applications ?? []).filter((application) =>
			matchesFilters(application, view ? filtersOfView(view) : clearAll(), context),
		).length;
	const failed = () => toast.add({ type: "error", description: t`Couldn't save the view. Try again.` });

	const applyView = (next: ApplicationView | null) => {
		setQuery("");
		setTabView(next ? { viewId: next.id, viewColumns: null } : NO_VIEW);
		setSearch(
			next
				? searchFromFilters(filtersOfView(next), next.layout.sort)
				: searchFromFilters(clearAll(), DEFAULT_APPLICATION_SORT),
		);
	};
	const leaveViewKeepingFilters = () => {
		setTabView(NO_VIEW);
		setSearch({ sort: undefined, dir: undefined });
	};
	const viewLayout = () => ({ sort, listColumns: [...columnIds] });

	const saveNewView = async (name: string, isDefault: boolean) => {
		const created = await savedViews.create({ name, filters: viewFiltersOf(filters), layout: viewLayout(), isDefault });
		setTabView({ viewId: created.id, viewColumns: null });
		setSearch(searchFromFilters(filters, sort));
		const saved = created.name;
		toast.add({ type: "success", description: t`Saved “${saved}”.` });
	};

	const updateActiveView = async () => {
		if (!activeView) return;
		const before = activeView;
		const name = before.name;
		try {
			await savedViews.update({ id: before.id, filters: viewFiltersOf(filters), layout: viewLayout() });
		} catch {
			return failed();
		}
		toast.add({
			type: "success",
			description: t`Updated “${name}”.`,
			actionProps: {
				children: t`Undo`,
				onClick: () =>
					void savedViews.update({ id: before.id, filters: before.filters, layout: before.layout }).catch(failed),
			},
		});
	};

	const renameView = async (view: ApplicationView, name: string) => {
		try {
			await savedViews.update({ id: view.id, name });
			return true;
		} catch (error) {
			if (isNameTaken(error)) toast.add({ type: "error", description: t`You already have a view called “${name}”.` });
			else failed();
			return false;
		}
	};

	const deleteView = async (view: ApplicationView) => {
		const index = (views ?? []).findIndex((item) => item.id === view.id);
		const wasPinned = pins.pinned.includes(view.id);
		try {
			await savedViews.remove({ id: view.id });
		} catch {
			return failed();
		}
		if (view.id === viewId) leaveViewKeepingFilters();
		const name = view.name;
		const undo = async () => {
			try {
				const again = await savedViews.create({
					name: view.name,
					filters: view.filters,
					layout: view.layout,
					isDefault: view.isDefault,
				});
				if (wasPinned) pins.toggle(again.id);
				const ids = savedViews.current().flatMap((item) => (item.id === again.id ? [] : [item.id]));
				ids.splice(index < 0 ? ids.length : index, 0, again.id);
				await savedViews.reorder({ ids });
			} catch (error) {
				if (isNameTaken(error)) toast.add({ type: "error", description: t`You already have a view called “${name}”.` });
				else failed();
			}
		};
		toast.add({ description: t`Deleted “${name}”.`, actionProps: { children: t`Undo`, onClick: () => void undo() } });
	};

	const viewsMenu = views && {
		views,
		active: activeView,
		edited,
		countOf,
		onPick: applyView,
		onUpdate: () => void updateActiveView(),
		onDiscard: () => applyView(activeView),
		onSaveNew: () => setSavingView(true),
		onManage: () => setManagingViews(true),
	};

	const selected = applications?.find((application) => application.id === selectedId) ?? null;
	const shown: View = resolveTab(search.view, opening.opensWith, phone);
	const split = shown === "list" && listLayout === "split";
	useMarkSplitScreen(split);
	// Known before the list loads, so a role left open or linked to doesn't show the controls while it does.
	const [splitDetailShown, setSplitDetailShown] = useState(() => Boolean(applicationId) || opensOnDetails(accountId));
	// A phone showing one role keeps only the title row and the tabs above it. The rest stays mounted, hidden, so Back
	// finds the same search, filters, view and pins.
	const phoneDetail = phone && split && splitDetailShown;
	const {
		request: splitRequest,
		open: openById,
		openWhenListed,
	} = useOpenApplication({ split, visible, applications, openSheet: setSelectedId });
	const returnPlace = useReturnPlace({
		arrival: returnArrival,
		account: accountId,
		view,
		tab: { viewId, viewColumns },
		signature: JSON.stringify([addressFilters, sort]),
		selectedId,
		ready: Boolean(applications) && !isFetching,
		refetch,
		phone,
		collectionRef,
		pageRef,
		onView: (next) => setSearch({ view: next }, true),
		// Back to an entry brings back that entry's own tab.
		tabFromSetting: fromNavigation && !returnArrival.found?.back,
		split,
		onReopen: openById,
		exists: (id) => Boolean(applications?.some((application) => application.id === id)),
	});
	const openRequested = useEffectEvent((id: string) => openById(id));
	useEffect(() => {
		if (!applicationId || !applications || !filtersReady) return;
		// The editor's back button to the job under review comes back to its place (its row), not to a sheet.
		// oxlint-disable-next-line react/set-state-in-effect -- takes the one-shot ?applicationId from the address, then clears it
		if (!returnArrival.linked) openRequested(applicationId);
		void navigate({
			replace: true,
			resetScroll: false,
			search: (prev: Search) => ({ ...prev, applicationId: undefined }),
		});
	}, [applicationId, applications, filtersReady, navigate, returnArrival.linked]);
	// Dorel opened (⌘J) while an application's details are open: the details make way for the panel, which stays on that
	// application until another is opened or the panel closes.
	const dorelOpen = useDorelPanel((state) => state.open);
	const [dorelWasOpen, setDorelWasOpen] = useState(dorelOpen);
	const [handedOff, setHandedOff] = useState<string | null>(null);
	if (dorelWasOpen !== dorelOpen) {
		setDorelWasOpen(dorelOpen);
		if (dorelOpen && selectedId && !split) {
			setHandedOff(selectedId);
			setSelectedId(null);
		}
		if (!dorelOpen) setHandedOff(null);
	}
	if (handedOff && selectedId) setHandedOff(null);
	// Dorel's This application follows the application open in the sheet (Split reports its own).
	const dorelApplication = selectedId ?? handedOff;
	// Which application the board and the table mark: the one whose details are open, or the one Dorel's panel shows.
	const dorelTab = useDorelPanel((state) => state.tab);
	const marked = selectedId ?? (dorelOpen && dorelTab === "application" ? handedOff : null);
	useEffect(() => {
		if (split) return;
		useDorelPanel.setState({ selected: dorelApplication });
		return () => {
			useDorelPanel.setState({ selected: null });
		};
	}, [split, dorelApplication]);
	const empty = !!applications && applications.length === 0;
	// Hoisted so the compiler keeps one function; inline, it changes with every keystroke and re-renders each row.
	const openApplication = (application: ApplicationSummary) => {
		const focused = document.activeElement;
		if (!openingControl.current && focused instanceof HTMLElement && pageRef.current?.contains(focused))
			openingControl.current = focused;
		hydrateApplicationDetail(queryClient, application);
		setSelectedId(application.id);
	};
	const matchingIds = new Set(matching.map((application) => application.id));
	const matchingFullApplications = fullApplications?.filter((application) => matchingIds.has(application.id)) ?? [];
	const openExport = async () => {
		if (exportLoading) return;
		setExportLoading(true);
		try {
			await queryClient.fetchQuery({ ...applicationsFullListQueryOptions(), staleTime: 0 });
			setExporting(true);
		} catch (error) {
			toastError(error, t`Couldn't load this. Your saved data hasn't changed.`);
		} finally {
			setExportLoading(false);
		}
	};
	const noMatches = !!applications && !empty && visible.length === 0;
	const fill = shown === "board" && !empty && !(isError && !applications);
	const withViews = !empty && !(isError && !applications);
	const showViewsButton = withViews && shown !== "insights" && Boolean(viewsMenu);
	const pinStrip =
		showViewsButton && viewsMenu && applications && views?.some((item) => pins.pinned.includes(item.id))
			? { ...viewsMenu, pinned: pins.pinned }
			: null;
	const {
		labels: tabLabels,
		rowRef,
		titleRef,
		tabsRef,
		viewsRef,
		actionsRef,
	} = useTabLabels(withViews && !phone, showViewsButton ? `${activeView?.name ?? ""}${edited}` : "");
	const { twoLines, toolbarRef, filtersRef, endRef } = useToolbarLines(
		withViews && !phone && shown !== "insights",
		shown,
	);

	const viewTabs = (
		<SegmentedControl
			aria-label={t`View`}
			value={shown}
			onValueChange={(value) => {
				setViewSwitched(true);
				setSearch({ view: value as View });
			}}
		>
			{!phone && (
				<SegmentedControlItem value="board" title={tabLabels ? undefined : t`Board`}>
					<Icon name="kanban" />
					<span className={cn(!tabLabels && "sr-only")}>
						<Trans>Board</Trans>
					</span>
				</SegmentedControlItem>
			)}
			<SegmentedControlItem value="list" title={tabLabels ? undefined : t`List`}>
				<Icon name="list" />
				<span className={cn(!tabLabels && "sr-only")}>
					<Trans>List</Trans>
				</span>
			</SegmentedControlItem>
			<SegmentedControlItem value="insights" title={tabLabels ? undefined : t`Insights`}>
				<Icon name="chart-line-up" />
				<span className={cn(!tabLabels && "sr-only")}>
					<Trans>Insights</Trans>
				</span>
			</SegmentedControlItem>
			<SegmentedControlItem value="calendar" title={tabLabels ? undefined : t`Calendar`}>
				<Icon name="calendar-blank" />
				<span className={cn(!tabLabels && "sr-only")}>
					<Trans>Calendar</Trans>
				</span>
			</SegmentedControlItem>
		</SegmentedControl>
	);

	const layoutTabs = (
		<SegmentedControl
			aria-label={t`Layout`}
			value={listLayout}
			onValueChange={(value) => setListLayout(value as typeof listLayout)}
		>
			<SegmentedControlItem value="table">
				<Trans>Table</Trans>
			</SegmentedControlItem>
			<SegmentedControlItem value="split">
				<Trans>Split</Trans>
			</SegmentedControlItem>
		</SegmentedControl>
	);

	const saveJobButton = (
		<Button
			variant="primary"
			onClick={() => setAdding(true)}
			aria-label={t`Save a job`}
			className="max-sm:size-11 max-sm:p-0"
		>
			<Icon name="plus" />
			<span className="max-sm:hidden">
				<Trans>Save a job</Trans>
			</span>
		</Button>
	);

	return (
		<Page
			ref={pageRef}
			onClickCapture={(event) => {
				const trigger =
					event.target instanceof Element ? event.target.closest<HTMLElement>("[data-application-open]") : null;
				if (trigger) openingControl.current = trigger;
			}}
			tabIndex={-1}
			{...(fill ? { [FILL_SCREEN_ATTRIBUTE]: "" } : {})}
			className={cn("gap-5 outline-none", fill ? "basis-0 pb-6" : split && !phone ? "pb-6" : "pb-24")}
		>
			{/* On a page under 768px wide the view's name gives way first, down to a few letters; under that (a tablet, or
			    beside Dorel's docked panel) the actions wrap under the title and tabs rather than run over them. Its own
			    query container, so nothing fixed inside the page is affected. */}
			<div className="@container">
				<header ref={rowRef} className="flex flex-wrap items-center justify-between gap-3 @3xl:flex-nowrap">
					<div
						className={cn("flex min-h-11 min-w-0 items-center gap-5", withViews && !phone && "flex-1 basis-[464px]")}
					>
						<h1 ref={titleRef} className="shrink-0 t-root-title whitespace-nowrap">
							<Trans>Applications</Trans>
						</h1>
						{withViews && !phone && (
							<div className="flex min-w-0 items-center gap-3">
								<div ref={tabsRef} className="shrink-0">
									{viewTabs}
								</div>
								{showViewsButton && viewsMenu && <ViewsButton ref={viewsRef} phone={false} {...viewsMenu} />}
							</div>
						)}
					</div>
					<div ref={actionsRef} className="flex shrink-0 items-center gap-2">
						<DorelButton compact />
						{/* One More menu beside the one accent action: icon-only buttons are for back, close and more. */}
						<DropdownMenu>
							<DropdownMenuTrigger render={<Button size="icon" variant="secondary" aria-label={t`More`} />}>
								<Icon name="dots-three" size={20} />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="w-[212px]">
								<HotkeysProvider scope={`${overlayScope}-more`} exclusive>
									<DropdownMenuItem onClick={() => setImporting(true)}>
										<Icon name="upload-simple" />
										<Trans>Import from CSV…</Trans>
									</DropdownMenuItem>
									<DropdownMenuItem
										disabled={empty || !applications || exportLoading}
										onClick={() => void openExport()}
									>
										<Icon name="download-simple" />
										<Trans>Export to CSV…</Trans>
									</DropdownMenuItem>
									<DropdownMenuSeparator />
									<DropdownMenuItem
										onClick={() => void navigate({ to: "/dashboard/trash", search: { kind: "applications" } })}
									>
										<Icon name="trash" />
										<Trans>Trash</Trans>
									</DropdownMenuItem>
								</HotkeysProvider>
							</DropdownMenuContent>
						</DropdownMenu>
						{!phone && saveJobButton}
						<PhoneHeaderActions>{phone && saveJobButton}</PhoneHeaderActions>
					</div>
				</header>
			</div>

			{applications && (
				<div hidden={phoneDetail} className="contents">
					<FollowUpNudge
						applications={applications}
						onOpen={openById}
						onShowAll={() => setFilters({ ...clearAll(), attention: ["no-reply", "follow-up"] })}
					/>
				</div>
			)}

			{isError && (
				<div role="alert" className="grid gap-3.5 rounded-xl border border-line p-5">
					<p className="flex items-start gap-2.5 text-sm/5 text-ink">
						<Icon name="warning-circle" size={20} className="shrink-0 text-warn-text" />
						<Trans>Couldn't load this. Your saved data hasn't changed.</Trans>
					</p>
					<Button
						variant="secondary"
						size="sm"
						className="justify-self-start"
						loading={isFetching}
						onClick={() => void refetch()}
					>
						{isFetching ? <Trans>Retrying…</Trans> : <Trans>Try again</Trans>}
					</Button>
				</div>
			)}

			{lanes.error && (
				<div role="alert" className="flex items-center gap-3 rounded-lg bg-warn-soft px-4 py-3.5 text-warn-text">
					<Icon name="warning-circle" size={20} className="shrink-0" />
					<p className="min-w-0 flex-1 text-sm/5">
						<Trans>Couldn't load your stages, so the standard ones are shown.</Trans>
					</p>
					<Button variant="secondary" size="sm" className="shrink-0" onClick={() => void lanes.refetch()}>
						<Trans>Try again</Trans>
					</Button>
				</div>
			)}

			{isError && !applications ? null : empty ? (
				<EmptyState
					title={<Trans>Follow each job from saved to offer</Trans>}
					description={
						<Trans>Paste a job link. The posting is kept, so Check, {ASSISTANT_NAME} and your letter can use it.</Trans>
					}
					action={
						<Button onClick={() => setAdding(true)}>
							<Icon name="plus" />
							<Trans>Save a job</Trans>
						</Button>
					}
					secondary={
						<Button variant="secondary" onClick={() => setImporting(true)}>
							<Trans>Import from CSV</Trans>
						</Button>
					}
					className="transition-[opacity,translate] duration-emphasized ease-enter starting:translate-y-2 starting:opacity-0"
				/>
			) : (
				<>
					{!phone && pinStrip && <PinnedViews {...pinStrip} className="-mb-2" />}
					{(phone || shown !== "insights") && (
						<div ref={toolbarRef} className="flex flex-wrap items-center gap-2">
							{phone && viewTabs}
							<div hidden={phoneDetail} className="contents">
								{phone && shown === "list" && layoutTabs}
								{phone && showViewsButton && viewsMenu && (
									<div className="ms-auto flex min-w-0">
										<ViewsButton phone {...viewsMenu} />
									</div>
								)}
								{shown !== "insights" && (
									<>
										{/* On phones the tabs and Views lead the toolbar, so the pins follow them, above the search. */}
										{phone &&
											(pinStrip ? (
												<PinnedViews {...pinStrip} className="basis-full" />
											) : (
												<span className="basis-full" />
											))}
										<FilterField
											ref={searchRef}
											label={t`Filter applications`}
											placeholder={t`Search role, company or contact`}
											{...(characterShortcuts && !phone ? { shortcut: "/" } : {})}
											value={query}
											onChange={(event) => setQuery(event.target.value)}
											className={cn(
												"w-auto",
												phone ? "min-w-0 flex-1 basis-0" : "max-w-[400px] min-w-[300px] flex-[4_1_300px]",
											)}
										/>
										{phone ? (
											<PhoneFilters
												{...filterProps}
												trailing={
													shown !== "calendar" && <PhoneSortButton sort={sort} onChange={setSort} grouped={!split} />
												}
											/>
										) : (
											<>
												<FilterBar
													{...filterProps}
													ref={filtersRef}
													className={twoLines ? "order-2 basis-full" : "order-1"}
												/>
												{shown !== "calendar" && (
													<div
														ref={endRef}
														className={cn("ms-auto flex shrink-0 items-center gap-2", twoLines ? "order-1" : "order-2")}
													>
														<SortButton sort={sort} onChange={setSort} grouped={!split} />
														{shown === "list" && !split && (
															<ColumnsButton
																columns={inView ? columnIds.map((id) => ({ id })) : accountColumns}
																onChange={setColumns}
																onReset={resetColumns}
															/>
														)}
														{shown === "list" && layoutTabs}
													</div>
												)}
											</>
										)}
									</>
								)}
							</div>
						</div>
					)}

					{shown === "list" && !isPending && (
						<div hidden={phoneDetail} className="contents">
							<LaneShortcuts {...filterProps} />
						</div>
					)}

					{isPending ? (
						<ViewSkeleton view={shown} />
					) : split ? (
						<div ref={collectionRef} className="flex min-w-0 flex-col">
							<ApplicationsSplit
								accountId={accountId}
								applications={visible}
								all={applications ?? []}
								sort={sort}
								request={splitRequest}
								settled={returnPlace.settled && !isFetching}
								restore={!returnPlace.moved}
								onEditDetails={setEditing}
								onDetailShownChange={setSplitDetailShown}
								noMatches={
									<EmptyState
										title={<Trans>No matching applications</Trans>}
										description={<Trans>Try different words or clear your filters.</Trans>}
										action={
											<Button variant="secondary" onClick={() => setFilters(clearAll())}>
												<Trans>Clear filters</Trans>
											</Button>
										}
									/>
								}
							/>
						</div>
					) : noMatches && shown !== "insights" ? (
						<EmptyState
							title={<Trans>No matching applications</Trans>}
							description={<Trans>Try different words or clear your filters.</Trans>}
							action={
								<Button variant="secondary" onClick={() => setFilters(clearAll())}>
									<Trans>Clear filters</Trans>
								</Button>
							}
						/>
					) : (
						<div
							key={shown}
							ref={collectionRef}
							className={cn(
								shown === "board" && "flex min-h-96 flex-1 flex-col",
								viewSwitched
									? "transition-[opacity,translate] duration-standard ease-enter starting:translate-y-1 starting:opacity-0"
									: // The list fades in on its first appearance, after its skeleton.
										shown === "list" && "transition-opacity duration-standard ease-enter starting:opacity-0",
							)}
						>
							{shown === "list" && (
								<ApplicationList
									applications={visible}
									stages={filters.stage}
									stale={stale}
									sort={sort}
									onSortChange={setSort}
									columns={inView ? resolveColumnsWithWidths(layout, columnIds) : resolveListColumns(layout)}
									onColumnResize={resizeColumn}
									selectedId={marked ?? returnPlace.landedId}
									defaultCollapsed={returnPlace.collapsed}
									onOpen={openApplication}
									onTagSelect={filterByTag}
								/>
							)}
							{shown === "board" && (
								<ApplicationBoard
									applications={visible}
									stages={filters.stage}
									stale={stale}
									selectedId={marked}
									sort={sort}
									columnWidth={layout.boardColumnWidth}
									onColumnWidthChange={(width) => updateLayout({ boardColumnWidth: width })}
									onOpen={openApplication}
									onTagSelect={filterByTag}
									onSaveJob={() => setAdding(true)}
								/>
							)}
							{shown === "insights" && (
								<ApplicationInsights applications={applications ?? []} context={context} onShowStalled={showStalled} />
							)}
							{shown === "calendar" && (
								<ApplicationCalendar
									compact={phone}
									applications={matching}
									allApplications={applications ?? []}
									onClearFilters={sameFilters(filters, clearAll()) ? undefined : () => setFilters(clearAll())}
								/>
							)}
						</div>
					)}
				</>
			)}

			<SaveViewDialog
				open={savingView}
				onOpenChange={setSavingView}
				filters={filters}
				sort={sort}
				columns={columnIds}
				days={context}
				onSave={saveNewView}
				existingName={(name) =>
					views?.find((view) => view.name.toLocaleLowerCase() === name.toLocaleLowerCase())?.name ?? name
				}
			/>
			<ManageViewsSheet
				open={managingViews}
				onOpenChange={setManagingViews}
				phone={phone}
				views={views ?? []}
				countOf={countOf}
				onReorder={(ids) => void savedViews.reorder({ ids }).catch(failed)}
				onRename={renameView}
				onToggleDefault={(view) => void savedViews.update({ id: view.id, isDefault: !view.isDefault }).catch(failed)}
				onDelete={(view) => void deleteView(view)}
				pinned={pins.pinned}
				pinsUnsaved={pins.unsaved}
				onTogglePin={(view) => pins.toggle(view.id)}
			/>
			<HotkeysProvider
				scope={overlayScope}
				exclusive
				enabled={adding || importing || exporting || !!editing || !!selectedId}
			>
				{/* The details' scope takes every shortcut; ⌘J still opens Dorel on that application. */}
				{selectedId && <DorelShortcut />}
				<AddApplicationDialog
					open={adding}
					initialCapture={capture}
					onOpenChange={(open) => {
						setAdding(open);
						if (!open) setCapture(null);
					}}
					onAdded={openWhenListed}
				/>
				<ApplicationFormSheet
					open={Boolean(editing)}
					application={editing}
					onOpenChange={(open) => !open && setEditing(null)}
				/>
				<ImportApplicationsSheet open={importing} onOpenChange={setImporting} />
				<ExportApplicationsSheet
					open={exporting}
					onOpenChange={setExporting}
					applications={fullApplications ?? []}
					filtered={matchingFullApplications}
				/>
				<ApplicationDetailSheet
					returnFocus={(id) => {
						const trigger = openingControl.current;
						openingControl.current = null;
						if (editing || adding) return null;
						if (
							trigger?.isConnected &&
							trigger.getClientRects().length > 0 &&
							trigger.closest<HTMLElement>("[data-application-id]")?.dataset.applicationId === id
						)
							return trigger;
						const rows = Array.from(
							collectionRef.current?.querySelectorAll<HTMLElement>("[data-application-id] [data-application-open]") ??
								[],
						).filter((row) => row.getClientRects().length > 0);
						const row =
							rows.find((item) => item.closest<HTMLElement>("[data-application-id]")?.dataset.applicationId === id) ??
							rows[0];
						if (row) return row;
						const heading = pageRef.current?.querySelector<HTMLElement>("h1") ?? null;
						if (heading) heading.tabIndex = -1;
						return heading;
					}}
					application={selected}
					onOpenChange={(open) => !open && setSelectedId(null)}
					onEditDetails={(application) => {
						setSelectedId(null);
						setEditing(application);
					}}
				/>
			</HotkeysProvider>
		</Page>
	);
}

const NUDGE_STORAGE_KEY = "applications-follow-up-dismissed";

function readDismissed(): string[] {
	try {
		return JSON.parse(window.localStorage.getItem(NUDGE_STORAGE_KEY) ?? "[]") as string[];
	} catch {
		return [];
	}
}

type FollowUpNudgeProps = {
	applications: ApplicationSummary[];
	onOpen: (id: string) => void;
	onShowAll: () => void;
};

function FollowUpNudge({ applications, onOpen, onShowAll }: FollowUpNudgeProps) {
	const { timeZone } = useCareerTime();
	const now = useNow();
	const [dismissed, setDismissed] = useState(readDismissed);
	const shownStep = useShownStep();

	const dismissedIds = new Set(dismissed);
	const owed = applications
		.filter((application) => !dismissedIds.has(application.id))
		.flatMap((application) => {
			const step = shownStep(application, now, timeZone);
			return needsFollowUp(step, now) ? [{ application, step }] : [];
		})
		.sort((a, b) => (b.step.kind === "no-reply" ? b.step.days : -1) - (a.step.kind === "no-reply" ? a.step.days : -1));
	const first = owed[0];
	if (!first) return null;

	const dismiss = () => {
		const next = [...dismissed, ...owed.map(({ application }) => application.id)].slice(-1000);
		setDismissed(next);
		try {
			window.localStorage.setItem(NUDGE_STORAGE_KEY, JSON.stringify(next));
		} catch {}
	};

	const { company } = first.application;
	const count = owed.length;
	const days = first.step.kind === "no-reply" ? first.step.days : 0;

	return (
		<div
			key={owed.length === 1 ? first.application.id : "several"}
			data-application-id={owed.length === 1 ? first.application.id : undefined}
			role="status"
			className={cn(
				ENTER_CLASS,
				"flex flex-wrap items-center gap-2 rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn-text",
			)}
		>
			<Icon name="clock" size={20} />
			<span className="min-w-0 flex-1">
				{owed.length > 1 ? (
					<Plural value={count} one="# application needs a follow-up." other="# applications need a follow-up." />
				) : first.step.kind === "no-reply" && first.step.after === "interview" ? (
					<Plural
						value={days}
						one={`${company}: no word since your interview # day ago. A short follow-up is usually fine now.`}
						other={`${company}: no word since your interview # days ago. A short follow-up is usually fine now.`}
					/>
				) : first.step.kind === "no-reply" ? (
					<Plural
						value={days}
						one={`${company}: no reply for # day. A short follow-up is usually fine now.`}
						other={`${company}: no reply for # days. A short follow-up is usually fine now.`}
					/>
				) : (
					<Trans>{company}: a follow-up is due.</Trans>
				)}
			</span>
			{owed.length > 1 ? (
				<Button size="sm" variant="secondary" onClick={onShowAll}>
					<Trans>Show</Trans>
				</Button>
			) : (
				<Button size="sm" variant="secondary" data-application-open onClick={() => onOpen(first.application.id)}>
					<Trans>Open</Trans>
				</Button>
			)}
			<Button size="icon-sm" variant="ghost" aria-label={t`Dismiss`} onClick={dismiss} className="text-warn-text">
				<Icon name="x" size={18} />
			</Button>
		</div>
	);
}

/** Each view's shape while applications load, so the first rows land where the placeholders were. */
function ViewSkeleton({ view }: { view: View }) {
	if (view === "insights") return <InsightsSkeleton />;
	if (view === "list")
		return (
			<div className="grid gap-2 pt-10">
				{Array.from({ length: 6 }, (_, index) => (
					<Skeleton key={index} className="h-[52px]" />
				))}
			</div>
		);
	if (view === "board") return <Skeleton className="min-h-96 flex-1 rounded-lg" />;
	return <Skeleton className="h-[calc(100svh-230px)] min-h-96 rounded-lg" />;
}
