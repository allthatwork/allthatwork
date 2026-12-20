import type { NewDocumentContext } from "@/features/documents/new-document-dialog";
import type { IconName } from "@reactive-resume/ui/components/icon";
import type { HistoryState } from "@tanstack/react-router";
import type { MouseEvent, ReactElement, ReactNode } from "react";
import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useHotkey } from "@tanstack/react-hotkeys";
import { useQuery } from "@tanstack/react-query";
import { Link, useMatchRoute, useNavigate, useRouteContext, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@reactive-resume/ui/components/avatar";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ariaShortcut, formatShortcut, Kbd } from "@reactive-resume/ui/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@reactive-resume/ui/components/tooltip";
import { Logomark, Wordmark } from "@reactive-resume/ui/components/wordmark";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { getInitials } from "@reactive-resume/utils/string";
import { cn } from "@reactive-resume/utils/style";
import { MobileTabIndicator } from "@/components/layout/mobile-tab-indicator";
import { useNavigationCollapsed } from "@/components/layout/navigation";
import { PhoneHeaderActions } from "@/components/layout/phone-header-actions";
import { useDialogStore } from "@/dialogs/store";
import { fromNavigationState, openFromNavigation } from "@/features/applications/opening";
import { GuestBanner } from "@/features/auth/components/guest-banner";
import { useNeedsYouCount } from "@/features/career/needs-you";
import { useCommandPaletteStore } from "@/features/command-palette/store";
import { DocumentLibraryProvider } from "@/features/documents/library-session";
import { ReportAttention, useAttention } from "@/features/dorel/attention";
import { DorelDock, useDorelHost } from "@/features/dorel/dock";
import { WindowTag } from "@/features/dorel/window-controls";
import { focusWindow, useWindowStatus } from "@/features/dorel/window-state";
import { shortcutOverlayOpen } from "@/features/keyboard-shortcuts/blocking";
import { LEAD_GROUP } from "@/features/keyboard-shortcuts/groups";
import { useShortcutSettings } from "@/features/keyboard-shortcuts/settings";
import { showKeyboardShortcuts } from "@/features/keyboard-shortcuts/store";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { trashedApplicationsQueryOptions } from "@/features/trash/queries";
import { orpc } from "@/libs/orpc/client";

type NavItem = {
	to:
		| "/dashboard"
		| "/dashboard/dorel"
		| "/dashboard/documents"
		| "/dashboard/applications"
		| "/dashboard/career"
		| "/dashboard/directory"
		| "/dashboard/archive"
		| "/dashboard/trash";
	icon: IconName;
	label: string;
	/** A quiet number at the end of the row. */
	count?: number;
	/** A warn badge instead: something here is waiting for the user. */
	badge?: number;
	onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
	/** History state for the visit. */
	state?: HistoryState;
};

/** The six places (the fork adds Dorel and Directory), then Archive and Trash. Counts show once loaded; a zero shows nothing. */
function useNavItems() {
	const needsYou = useNeedsYouCount();
	const waiting = useAttention()?.total;
	const { data: counts } = useQuery(orpc.documents.counts.queryOptions());
	const { data: applicationStats } = useQuery(orpc.applications.stats.queryOptions({}));
	const { data: trashedApplications } = useQuery(trashedApplicationsQueryOptions());
	const matchRoute = useMatchRoute();
	const { session } = useRouteContext({ from: "/dashboard" });

	const items: NavItem[] = [
		{ to: "/dashboard", icon: "house-simple", label: t`Today`, ...(needsYou ? { badge: needsYou } : {}) },
		{
			to: "/dashboard/dorel",
			icon: "sparkle",
			label: ASSISTANT_NAME,
			...(waiting ? { badge: waiting } : {}),
			onClick: (event) => {
				if (focusWindow()) event.preventDefault();
			},
		},
		{
			to: "/dashboard/documents",
			icon: "files",
			label: t`Documents`,
			...(counts ? { count: counts.resume + counts.letter } : {}),
		},
		{
			to: "/dashboard/applications",
			icon: "briefcase",
			label: t`Applications`,
			// Starts from the account's setting: its tab, and Table or Split.
			onClick: (event) => openFromNavigation(session.user.id, event),
			state: fromNavigationState,
			...(applicationStats
				? {
						count: applicationStats.byStage
							.filter((row) => row.status !== "closed")
							.reduce((total, row) => total + row.count, 0),
					}
				: {}),
		},
		{ to: "/dashboard/career", icon: "compass", label: t`Career` },
		{ to: "/dashboard/directory", icon: "book-open", label: t`Directory` },
	];
	// Always shown; documents and applications share it.
	const trash: NavItem = {
		to: "/dashboard/trash",
		icon: "trash",
		label: t`Trash`,
		count: (counts?.trash ?? 0) + (trashedApplications?.total ?? 0),
	};

	// Shown while it holds anything, or while it's open.
	const archive: NavItem | null =
		counts?.archive || matchRoute({ to: "/dashboard/archive" })
			? { to: "/dashboard/archive", icon: "archive", label: t`Archive`, count: counts?.archive ?? 0 }
			: null;

	return { items, archive, trash };
}

/** Whether the item is the current page: Today is exact, the others match their section. */
function useIsCurrent() {
	const matchRoute = useMatchRoute();
	return (to: NavItem["to"]) => Boolean(matchRoute({ to, fuzzy: to !== "/dashboard" }));
}

type ApplicationsSearch = {
	q: string;
	view: "list" | "board" | "insights" | "calendar";
	closed: boolean;
	create: boolean;
	applicationId?: string;
};

/**
 * N follows the section: Applications saves a job, Letters starts a letter, and the rest offers every object. The
 * sidebar has no New button; each page owns its one primary action.
 */
function useNewAction() {
	const navigate = useNavigate();
	const matchRoute = useMatchRoute();
	const location = useRouterState({ select: (state) => state.location });
	const openDialog = useDialogStore((state) => state.openDialog);

	const context: NewDocumentContext = matchRoute({ to: "/dashboard/applications", fuzzy: true })
		? "applications"
		: matchRoute({ to: "/dashboard/career", fuzzy: true })
			? "career"
			: new URLSearchParams(location.searchStr).get("type") === "letter"
				? "letters"
				: "documents";

	return useCallback(() => {
		// The application page owns Save job; its one-shot ?create link opens that dialog.
		if (context === "applications") {
			if (location.pathname === "/dashboard/applications") {
				// Keep the current view, search and closed filter when the page is already open.
				void navigate({
					to: "/dashboard/applications",
					search: (previous: ApplicationsSearch) => ({ ...previous, create: true }),
				});
			} else {
				void navigate({ to: "/dashboard/applications", search: { create: true } });
			}
			return;
		}
		openDialog("document.new", context === "documents" ? undefined : { context });
	}, [context, location.pathname, navigate, openDialog]);
}

/**
 * Which navigation the shell draws: Today, on its own, swaps the desktop sidebar for a bar along the top (the daily
 * brief); every other desktop page keeps the sidebar, or the dark rail once it collapses (by default on Split screens,
 * or by the account's choice on this device); tablets keep the rail and phones the tabs.
 */
export function shellNavigation(breakpoint: ReturnType<typeof useBreakpoint>, today: boolean, collapsed = false) {
	if (breakpoint === "mobile") return "tabs";
	if (breakpoint === "tablet") return "rail";
	if (today) return "top";
	return collapsed ? "collapsed" : "sidebar";
}

/**
 * The app shell for every dashboard page: a 248px sidebar at ≥1024 (a bar along the top on Today), a 64px icon rail
 * at 640–1023 and a 64px tab bar below 640. On desktop the sidebar collapses to a dark icon rail: by default on Split
 * screens, and on every screen but Today once the account chooses Collapse or Expand navigation on this device. An
 * application's workspace is full screen on phones, with its own back link and action bar, so it has no tab bar. N
 * opens New anywhere outside a field.
 */
type AppShellProps = { children: ReactNode };

export function AppShell({ children }: AppShellProps) {
	return (
		<ReportAttention>
			<Shell>{children}</Shell>
		</ReportAttention>
	);
}
function Shell({ children }: AppShellProps) {
	const { t } = useLingui();
	const breakpoint = useBreakpoint();
	const openNew = useNewAction();
	const navigate = useNavigate();
	const openDialog = useDialogStore((state) => state.openDialog);
	const pendingNew = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cancelNew = () => {
		if (pendingNew.current !== null) clearTimeout(pendingNew.current);
		pendingNew.current = null;
	};
	useEffect(() => cancelNew, []);
	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	const matchRoute = useMatchRoute();
	const { session } = useRouteContext({ from: "/dashboard" });
	const [collapsed, setCollapsed] = useNavigationCollapsed(session.user.id);
	const navigation = shellNavigation(breakpoint, Boolean(matchRoute({ to: "/dashboard" })), collapsed);
	// The toggle swaps one navigation for the other: focus follows to the button that undoes it.
	const focusToggle = useRef(false);
	const toggleNavigation = (next: boolean) => {
		focusToggle.current = true;
		setCollapsed(next);
	};
	useLayoutEffect(() => {
		if (!focusToggle.current) return;
		focusToggle.current = false;
		document.getElementById("navigation-toggle")?.focus();
	}, [collapsed]);
	const tabs =
		breakpoint === "mobile" &&
		!matchRoute({ to: "/dashboard/applications/$applicationId/{-$tab}", fuzzy: true }) &&
		!matchRoute({ to: "/dashboard/settings", fuzzy: true });

	const dorel = useDorelHost();
	const docked = dorel.shown && breakpoint === "wide";
	// On a phone the panel is the whole screen: the page under it is out of reach until it closes.
	const covered = dorel.shown && breakpoint === "mobile";

	useHotkey(
		"N",
		() => {
			if (isEditableElementFocused() || shortcutOverlayOpen()) return;
			cancelNew();
			// Give the explicit N R / N L / N J sequences time to finish before the contextual N action.
			pendingNew.current = setTimeout(() => {
				pendingNew.current = null;
				if (!isEditableElementFocused() && !shortcutOverlayOpen()) openNew();
			}, 600);
		},
		{
			enabled: characterShortcuts,
			meta: {
				name: matchRoute({ to: "/dashboard/applications", fuzzy: true }) ? t`Save a job` : t`New`,
				group: LEAD_GROUP,
			},
		},
	);

	useHotkey(
		["N", "R"],
		() => {
			cancelNew();
			if (!isEditableElementFocused() && !shortcutOverlayOpen()) openDialog("document.new", undefined);
		},
		{ enabled: characterShortcuts, timeout: 600, meta: { name: t`New resume` } },
	);
	useHotkey(
		["N", "L"],
		() => {
			cancelNew();
			if (!isEditableElementFocused() && !shortcutOverlayOpen()) openDialog("document.new", { context: "letters" });
		},
		{ enabled: characterShortcuts, timeout: 600, meta: { name: t`New cover letter` } },
	);
	useHotkey(
		["N", "J"],
		() => {
			cancelNew();
			if (!isEditableElementFocused() && !shortcutOverlayOpen())
				void navigate({ to: "/dashboard/applications", search: { create: true } });
		},
		{ enabled: characterShortcuts, timeout: 600, meta: { name: t`Save a job` } },
	);

	return (
		<div
			className={cn(
				"grid min-h-svh bg-bg",
				breakpoint === "mobile"
					? tabs
						? // The bar's height, for anything a page pins above it.
							"grid-rows-[minmax(0,1fr)_auto] [--app-tabbar:calc(64px+env(safe-area-inset-bottom))]"
						: ""
					: navigation === "rail" || navigation === "collapsed"
						? "grid-cols-[64px_minmax(0,1fr)] [--app-sidebar:64px]"
						: navigation === "top"
							? "grid-rows-[auto_minmax(0,1fr)]"
							: "grid-cols-[var(--app-sidebar)_minmax(0,1fr)]",
				// The docked panel's room: the page narrows beside it.
				docked && "pe-(--dorel-dock) [--dorel-dock:400px]",
			)}
		>
			<a
				href="#main-content"
				className="sr-only rounded-md bg-raised px-4 py-2 text-sm focus-visible:not-sr-only focus-visible:absolute focus-visible:inset-s-2 focus-visible:top-2 focus-visible:z-[100]"
			>
				<Trans>Skip to main content</Trans>
			</a>
			{navigation === "rail" ? (
				<Rail />
			) : navigation === "collapsed" ? (
				<Rail dark onExpand={() => toggleNavigation(false)} />
			) : navigation === "top" ? (
				<TopNav />
			) : navigation === "sidebar" ? (
				<Sidebar onCollapse={() => toggleNavigation(true)} />
			) : null}
			<main id="main-content" data-design="main" inert={covered} className="group/main flex min-w-0 flex-col">
				<GuestBanner />
				{/* calm: remove once every page with tabs places PhoneHeaderActions in its own header. */}
				{tabs && (
					<PhoneHeaderActions
						fallback
						className="me-1.5 h-12 justify-end group-has-[[data-phone-header-actions=page]]/main:hidden"
					/>
				)}
				<DocumentLibraryProvider>{children}</DocumentLibraryProvider>
			</main>
			{tabs && !covered && <MobileTabs />}
			<DorelDock context={dorel.context} shown={dorel.shown} />
		</div>
	);
}

const count = "ms-auto font-mono text-xs font-medium";
const badge =
	"h-[18px] min-w-[18px] rounded-full bg-warn px-[5px] text-center font-mono text-[11px] leading-[18px] font-semibold text-warn-ink";
// Labels may wrap in longer locales; counts keep their own space.
const row =
	"flex min-h-10 items-center gap-3 rounded-md px-2.5 text-start text-sm font-medium transition-[background-color,color,scale] duration-quick ease-enter active:scale-[0.97]";
const idle = "text-ink-2 hover:bg-hover hover:text-ink";

type SidebarProps = { onCollapse: () => void };

function Sidebar({ onCollapse }: SidebarProps) {
	const { t } = useLingui();
	const { session } = useRouteContext({ from: "/dashboard" });
	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	const { items, archive, trash } = useNavItems();
	const isCurrent = useIsCurrent();
	const matchRoute = useMatchRoute();
	const openPalette = useCommandPaletteStore((state) => state.setOpen);

	return (
		<nav
			data-design="side"
			aria-label={t`Main`}
			className="sticky top-0 flex h-svh flex-col gap-1 border-e border-line bg-bg px-3 pt-4 pb-3 [view-transition-name:app-nav]"
		>
			<div className="mb-2 flex items-center gap-1">
				<Link to="/" className="flex h-9 min-w-0 flex-1 items-center gap-2.5 px-2">
					<Wordmark variant="beside" height={32} />
				</Link>
				<Tooltip>
					<TooltipTrigger
						render={
							<button
								type="button"
								id="navigation-toggle"
								aria-label={t`Collapse navigation`}
								onClick={onCollapse}
								className={cn(railButton, idle, "size-9")}
							/>
						}
					>
						<Icon name="caret-left" />
					</TooltipTrigger>
					<TooltipContent side="right">
						<Trans>Collapse navigation</Trans>
					</TooltipContent>
				</Tooltip>
			</div>

			<button
				type="button"
				data-design="srch"
				aria-keyshortcuts={ariaShortcut("⌘K")}
				onClick={() => openPalette(true)}
				className="mb-3 flex h-9 items-center gap-2 overflow-hidden rounded-md bg-sunken ps-2.5 pe-2 text-start text-sm text-ink-3 transition-colors duration-quick hover:text-ink-2"
			>
				<Icon name="magnifying-glass" size={18} />
				<Trans>Search or jump to…</Trans>
				<Kbd className="ms-auto bg-bg">{formatShortcut("⌘K")}</Kbd>
			</button>

			{items.map((item) => (
				<NavLink key={item.to} item={item} current={isCurrent(item.to)} />
			))}

			<div className="flex-1" />

			{archive && <NavLink item={archive} current={isCurrent(archive.to)} />}
			<NavLink item={trash} current={isCurrent(trash.to)} />
			<button
				type="button"
				id="keyboard-shortcuts-trigger"
				aria-keyshortcuts={characterShortcuts ? "?" : undefined}
				onClick={(event) => showKeyboardShortcuts(event.currentTarget)}
				className={cn(row, idle)}
			>
				<Icon name="keyboard" />
				<Trans>Shortcuts</Trans>
				{characterShortcuts && <Kbd>?</Kbd>}
			</button>
			<Link
				to="/dashboard/settings"
				data-design="acct"
				aria-current={matchRoute({ to: "/dashboard/settings", fuzzy: true }) ? "page" : undefined}
				className="group/acct mt-1 flex h-12 items-center gap-2.5 rounded-md px-2 transition-colors duration-quick hover:bg-hover aria-[current=page]:bg-accent-soft"
			>
				<Avatar className="after:hidden">
					<AvatarImage src={session.user.image ?? undefined} alt="" />
					<AvatarFallback className="bg-accent-soft text-accent-text group-aria-[current=page]/acct:bg-bg">
						<AccountMark name={session.user.name} guest={!!session.user.isAnonymous} />
					</AvatarFallback>
				</Avatar>
				<span className="flex min-w-0 flex-1 flex-col">
					<span className="truncate text-sm leading-[18px] font-medium">{session.user.name}</span>
					<span className="truncate text-xs leading-4 text-ink-3 group-aria-[current=page]/acct:text-ink-2">
						{session.user.isAnonymous ? <Trans>Not saved to an account</Trans> : <Trans>Settings</Trans>}
					</span>
				</span>
				<Icon name="gear-six" size={18} className="text-ink-3" />
			</Link>
		</nav>
	);
}

const topLink =
	"relative flex h-full items-center gap-2 px-1 text-sm font-medium transition-colors duration-quick after:absolute after:inset-x-0 after:bottom-0 after:h-[3px] after:rounded-full";
const topButton =
	"grid size-10 place-items-center rounded-md text-ink-2 transition-[background-color,color,scale] duration-quick ease-enter hover:bg-hover hover:text-ink active:scale-[0.97]";

/**
 * Today on desktops: the sidebar's places along the top, in the same order with the same counts, then search, More
 * (Archive, Trash and Shortcuts) and the account, which opens Settings.
 */
function TopNav() {
	const { t } = useLingui();
	const { session } = useRouteContext({ from: "/dashboard" });
	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	const { items, archive, trash } = useNavItems();
	const isCurrent = useIsCurrent();
	const openPalette = useCommandPaletteStore((state) => state.setOpen);
	const more = [archive, trash].filter((item): item is NavItem => item !== null);

	return (
		<nav
			data-design="top"
			aria-label={t`Main`}
			className="flex h-16 min-w-0 items-center gap-x-6 bg-bg px-10 [view-transition-name:app-nav]"
		>
			<Link to="/" className="me-4 flex h-9 shrink-0 items-center" aria-label={APP_NAME}>
				<Wordmark variant="beside" height={32} aria-hidden="true" />
			</Link>
			{items.map((item) => {
				const current = isCurrent(item.to);
				return (
					<Link
						key={item.to}
						to={item.to}
						onClick={item.onClick}
						{...(item.state ? { state: item.state } : {})}
						aria-current={current ? "page" : undefined}
						className={cn(
							topLink,
							current ? "font-semibold text-accent-text after:bg-accent" : "text-ink-2 hover:text-ink",
						)}
					>
						{item.label}
						{item.badge ? (
							<span className={badge}>{i18n.number(item.badge)}</span>
						) : item.count ? (
							<span className={cn("font-mono text-xs font-medium", !current && "text-ink-3")}>
								{i18n.number(item.count)}
							</span>
						) : null}
					</Link>
				);
			})}
			<div className="ms-auto flex shrink-0 items-center gap-1">
				<Tooltip>
					<TooltipTrigger
						render={
							<button
								type="button"
								data-design="srch"
								aria-label={t`Search or jump to…`}
								aria-keyshortcuts={ariaShortcut("⌘K")}
								onClick={() => openPalette(true)}
								className={topButton}
							/>
						}
					>
						<Icon name="magnifying-glass" />
					</TooltipTrigger>
					<TooltipContent>
						<Trans>Search or jump to…</Trans>
						<Kbd className="ms-2">{formatShortcut("⌘K")}</Kbd>
					</TooltipContent>
				</Tooltip>
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<button
								type="button"
								id="keyboard-shortcuts-trigger"
								aria-label={t`More`}
								className={cn(topButton, "data-popup-open:bg-hover data-popup-open:text-ink")}
							/>
						}
					>
						<Icon name="dots-three" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-56">
						{more.map((item) => (
							<DropdownMenuItem
								key={item.to}
								render={<Link to={item.to} aria-current={isCurrent(item.to) ? "page" : undefined} />}
							>
								<Icon name={item.icon} />
								{item.label}
								{item.count ? (
									<span className="ms-auto font-mono text-xs text-ink-3">{i18n.number(item.count)}</span>
								) : null}
							</DropdownMenuItem>
						))}
						<DropdownMenuItem
							aria-keyshortcuts={characterShortcuts ? "?" : undefined}
							// The list returns focus to More, which stays on the page once the menu closes.
							onClick={() => showKeyboardShortcuts(document.getElementById("keyboard-shortcuts-trigger"))}
						>
							<Icon name="keyboard" />
							<Trans>Shortcuts</Trans>
							{characterShortcuts && <Kbd className="ms-auto">?</Kbd>}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<Tooltip>
					<TooltipTrigger
						render={
							<Link
								to="/dashboard/settings"
								data-design="acct"
								aria-label={t`Settings`}
								className="ms-1 grid size-10 place-items-center rounded-md"
							/>
						}
					>
						<Avatar className="after:hidden">
							<AvatarImage src={session.user.image ?? undefined} alt="" />
							<AvatarFallback className="bg-accent-soft text-accent-text">
								<AccountMark name={session.user.name} guest={!!session.user.isAnonymous} />
							</AvatarFallback>
						</Avatar>
					</TooltipTrigger>
					<TooltipContent>
						<Trans>Settings</Trans>
					</TooltipContent>
				</Tooltip>
			</div>
		</nav>
	);
}

/** A guest has no name to draw initials from: the account row shows a person instead (E1). */
function AccountMark({ name, guest }: { name: string; guest: boolean }) {
	return guest ? <Icon name="user" size={18} /> : getInitials(name);
}

function NavLink({ item, current }: { item: NavItem; current: boolean }) {
	const away = useWindowStatus((s) => s.away) && item.to === "/dashboard/dorel";
	return (
		<Link
			to={item.to}
			onClick={item.onClick}
			{...(item.state ? { state: item.state } : {})}
			aria-current={current ? "page" : undefined}
			className={cn(row, current ? "bg-accent-soft text-accent-text" : idle)}
		>
			<span className="relative">
				<Icon name={item.icon} filled={current} />
				{away && item.badge ? (
					<span className={cn(badge, "absolute -end-2 -top-2")}>{i18n.number(item.badge)}</span>
				) : null}
			</span>
			{item.label}
			{item.to === "/dashboard/dorel" && <WindowTag />}
			{!away && item.badge ? (
				// The pill's padding hangs into the row's own padding, so its digit ends on the same edge as the counts.
				<span className={cn(badge, "ms-auto -me-[5px]")}>{i18n.number(item.badge)}</span>
			) : item.count ? (
				<span className={cn(count, !current && "text-ink-3")}>{i18n.number(item.count)}</span>
			) : null}
		</Link>
	);
}

const railButton =
	"relative grid size-10 place-items-center rounded-md transition-[background-color,color,scale] duration-quick ease-enter active:scale-[0.97]";

type RailProps = {
	/** The desktop's collapsed navigation: the dark rail, with Expand navigation under the logo. */
	dark?: boolean;
	onExpand?: () => void;
};

/** Tablets, and collapsed desktop navigation: the same places as icons, with their names (and counts) in tooltips. */
function Rail({ dark = false, onExpand }: RailProps) {
	const { t } = useLingui();
	const { session } = useRouteContext({ from: "/dashboard" });
	const { items, archive, trash } = useNavItems();
	const isCurrent = useIsCurrent();
	const openPalette = useCommandPaletteStore((state) => state.setOpen);
	const quiet = dark ? "text-rail-ink hover:bg-rail-active hover:text-rail-strong" : idle;
	const here = dark ? "bg-rail-active text-rail-strong" : "bg-accent-soft text-accent-text";

	const place = (item: NavItem) => {
		const current = isCurrent(item.to);
		return (
			<RailTip
				key={item.to}
				label={item.label}
				icon={item.icon}
				filled={current}
				count={item.count}
				waiting={item.badge}
			>
				<Link
					to={item.to}
					onClick={item.onClick}
					{...(item.state ? { state: item.state } : {})}
					aria-label={
						item.badge
							? t`${item.label}, ${plural(item.badge, { one: "# waiting", other: "# waiting" })}`
							: item.count
								? t`${item.label}, ${plural(item.count, { one: "#", other: "#" })}`
								: item.label
					}
					aria-current={current ? "page" : undefined}
					className={cn(railButton, current ? here : quiet)}
				/>
			</RailTip>
		);
	};

	return (
		<nav
			data-design="side"
			aria-label={t`Main`}
			className={cn(
				"sticky top-0 flex h-svh flex-col items-center gap-1 border-e pt-4 pb-3 [view-transition-name:app-nav]",
				dark ? "border-rail bg-rail text-rail-ink" : "border-line bg-bg",
			)}
		>
			<Link to="/" aria-label={APP_NAME} className="mb-2 grid size-9 place-items-center rounded-md">
				<Logomark size={28} aria-hidden="true" />
			</Link>
			{onExpand && (
				<RailTip label={t`Expand navigation`} icon="caret-right">
					<button
						type="button"
						id="navigation-toggle"
						aria-label={t`Expand navigation`}
						onClick={onExpand}
						className={cn(railButton, quiet, "mb-1")}
					/>
				</RailTip>
			)}
			<RailTip label={t`Search or jump to…`} icon="magnifying-glass">
				<button
					type="button"
					data-design="srch"
					aria-label={t`Search or jump to…`}
					onClick={() => openPalette(true)}
					className={cn(railButton, quiet, "mb-1")}
				/>
			</RailTip>
			{items.map(place)}
			<div className="flex-1" />
			{archive && place(archive)}
			{place(trash)}
			<RailTip label={t`Shortcuts`} icon="keyboard">
				<button
					type="button"
					id="keyboard-shortcuts-trigger"
					aria-label={t`Shortcuts`}
					onClick={(event) => showKeyboardShortcuts(event.currentTarget)}
					className={cn(railButton, quiet)}
				/>
			</RailTip>
			<Tooltip>
				<TooltipTrigger
					render={
						<Link
							to="/dashboard/settings"
							data-design="acct"
							aria-label={t`Settings`}
							className="mt-1 grid size-10 place-items-center rounded-md"
						/>
					}
				>
					<Avatar className="after:hidden">
						<AvatarImage src={session.user.image ?? undefined} alt="" />
						<AvatarFallback className="bg-accent-soft text-accent-text">
							<AccountMark name={session.user.name} guest={!!session.user.isAnonymous} />
						</AvatarFallback>
					</Avatar>
				</TooltipTrigger>
				<TooltipContent side="right">
					<Trans>Settings</Trans>
				</TooltipContent>
			</Tooltip>
		</nav>
	);
}

type RailTipProps = {
	label: string;
	icon: IconName;
	filled?: boolean;
	/** Said in the tooltip after the name. */
	count?: number | undefined;
	/** Drawn on the icon's corner. */
	waiting?: number | undefined;
	children: ReactElement;
};

/** A rail button: its icon inside the given trigger, and its name in a tooltip. */
function RailTip({ label, icon, filled = false, count: value, waiting, children }: RailTipProps) {
	return (
		<Tooltip>
			<TooltipTrigger render={children}>
				<Icon name={icon} filled={filled} />
				{waiting ? <span className={cn(badge, "absolute -end-1 -top-1")}>{i18n.number(waiting)}</span> : null}
			</TooltipTrigger>
			<TooltipContent side="right">
				{label}
				{value ? <span className="ms-2 font-mono text-xs opacity-70">{i18n.number(value)}</span> : null}
			</TooltipContent>
		</Tooltip>
	);
}

/**
 * Phones: Today · Dorel · Documents · Applications · Career. Directory is reached through Search, as Trash is; search and
 * the account are in each page's header.
 */
function MobileTabs() {
	const { t } = useLingui();
	const items = useNavItems().items.filter((item) => item.to !== "/dashboard/directory");
	const isCurrent = useIsCurrent();

	return (
		<nav
			aria-label={t`Main`}
			data-tabbar
			className="sticky bottom-0 z-30 grid min-h-16 grid-cols-5 border-t border-line bg-bg pb-[env(safe-area-inset-bottom)] [view-transition-name:app-nav]"
		>
			{items.map(({ to, icon, label, badge: waiting, onClick, state }) => {
				const current = isCurrent(to);
				return (
					<Link
						key={to}
						to={to}
						onClick={onClick}
						{...(state ? { state } : {})}
						aria-current={current ? "page" : undefined}
						viewTransition={false}
						className={cn(
							"relative flex min-h-[63px] min-w-0 flex-col items-center justify-center gap-0.5 text-center text-xs [overflow-wrap:anywhere] transition-[scale] duration-quick ease-enter active:scale-[0.97]",
							current ? "font-semibold text-accent-text" : "font-medium text-ink-2",
						)}
					>
						{current && <MobileTabIndicator />}
						<Icon name={icon} size={24} filled={current} />
						{label}
						{waiting ? (
							<span className={cn(badge, "absolute start-[calc(50%+7px)] top-1.5")}>{i18n.number(waiting)}</span>
						) : null}
					</Link>
				);
			})}
		</nav>
	);
}
