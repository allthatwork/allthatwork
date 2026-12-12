import type { Application, ApplicationSummary } from "../types";
import type { SplitPick } from "./split-list";
import type { ApplicationSort } from "@reactive-resume/schema/applications/filters";
import type { KeyboardEvent, ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ApplicationDetailPanel } from "./application-detail-sheet";
import { nextSelection, SplitList, splitOrder } from "./split-list";
import { SplitFrame } from "@/components/calm/split-frame";
import { useShortcutSettings } from "@/features/keyboard-shortcuts/settings";
import { isEditableElementFocused } from "@/features/resume/builder/draft";
import { readPreference, writePreference } from "@/libs/device-preference";

/** The selected role, whether it was open (phones), and where the list was scrolled when it opened. */
type Remembered = { id: string | null; open: boolean; top: number };

const tabKey = (accountId: string) => `applications-split:${accountId}`;

function readRemembered(accountId: string): Remembered {
	try {
		const value = JSON.parse(
			readPreference(tabKey(accountId), "sessionStorage") ?? "null",
		) as Partial<Remembered> | null;
		return {
			id: typeof value?.id === "string" ? value.id : null,
			open: value?.open === true,
			top: typeof value?.top === "number" && value.top >= 0 ? value.top : 0,
		};
	} catch {
		return { id: null, open: false, top: 0 };
	}
}

type ApplicationsSplitProps = {
	accountId: string;
	/** The rows the filters show. */
	applications: readonly ApplicationSummary[];
	/** Every application, so details with unsaved typing stay open while filtered out. */
	all: readonly ApplicationSummary[];
	sort: ApplicationSort;
	/** Shown in place of the list when nothing matches. */
	noMatches: ReactNode;
	/** An explicit destination (a link, Open on a reminder, a job just saved): it wins over the remembered row. */
	request: { id: string } | null;
	onEditDetails: (application: Application) => void;
};

/**
 * Applications in Split: the filtered roles beside the selected one's details, in the shared split frame. Wide screens
 * select the first match and keep a selection through reorders, moving to the next row (else the previous) when it
 * goes; phones open a role only when it's tapped and come back with Back. The selected id and whether it was open are
 * kept for this tab and account, so returning from a workspace lands on the same role.
 */
export function ApplicationsSplit({
	accountId,
	applications,
	all,
	sort,
	noMatches,
	request,
	onEditDetails,
}: ApplicationsSplitProps) {
	const characterShortcuts = useShortcutSettings((state) => state.characterShortcuts);
	const [remembered] = useState(() => (request ? { id: request.id, open: true, top: 0 } : readRemembered(accountId)));
	const [selectedId, setSelectedId] = useState(remembered.id);
	const [detailOpen, setDetailOpen] = useState(remembered.open);
	// Unknown until the frame has measured itself: nothing is selected for the reader before then.
	const [wide, setWide] = useState<boolean | null>(null);
	// Details typed into stay mounted (hidden) after moving on, so no unsaved edit is lost to a change of row.
	const [touched, setTouched] = useState<readonly string[]>([]);
	const frameRef = useRef<HTMLDivElement>(null);
	const listScroll = useRef(remembered.top);
	const wasOpen = useRef(detailOpen && wide === false);
	const enterDetail = useRef(false);

	const ordered = splitOrder(applications, sort);
	const ids = ordered.map((application) => application.id);
	const [seen, setSeen] = useState<readonly string[]>([]);
	const [handled, setHandled] = useState(request);
	if (request !== handled) {
		setHandled(request);
		if (request) {
			setSelectedId(request.id);
			setDetailOpen(true);
		}
	} else if (seen.join() !== ids.join()) {
		setSeen(ids);
		if (selectedId !== null && !ids.includes(selectedId)) {
			setSelectedId(nextSelection(seen, ids, selectedId));
			// A phone shows the next role only when it's tapped: back to the list.
			if (wide !== true) setDetailOpen(false);
		}
	} else if (wide === true && selectedId === null && ids[0]) setSelectedId(ids[0]);

	useEffect(() => {
		writePreference(
			tabKey(accountId),
			JSON.stringify({ id: selectedId, open: detailOpen, top: listScroll.current }),
			"sessionStorage",
		);
	}, [accountId, selectedId, detailOpen]);

	const row = (id: string | null) =>
		id
			? frameRef.current?.querySelector<HTMLElement>(
					`[data-application-id="${CSS.escape(id)}"] [data-application-open]`,
				)
			: null;
	const heading = () =>
		frameRef.current?.querySelector<HTMLElement>("[data-split-detail]:not([hidden]) [data-detail-heading]");

	// Into the details once they show (Enter, or a tap on a phone). Back to the list on a phone (Back, Esc, or the role
	// gone): the list where it was, and focus on the selected row.
	useLayoutEffect(() => {
		if (enterDetail.current) {
			enterDetail.current = false;
			heading()?.focus();
		}
		const closed = wasOpen.current && !detailOpen;
		wasOpen.current = detailOpen && wide === false;
		if (!closed) return;
		window.scrollTo(0, listScroll.current);
		const open = row(selectedId);
		open?.focus({ preventScroll: true });
		// The list may have changed since: the row comes into view, clear of the phone's bottom bar.
		open?.scrollIntoView?.({ block: "nearest" });
	});

	const pick = (application: ApplicationSummary, how: SplitPick) => {
		// Enter on the row already shown beside it: nothing re-renders, so focus goes in now.
		if (how === "enter" && wide === true && application.id === selectedId) {
			heading()?.focus();
			return;
		}
		setSelectedId(application.id);
		if (wide === false && how !== "step") {
			listScroll.current = window.scrollY;
			setDetailOpen(true);
			enterDetail.current = true;
		} else if (how === "enter") enterDetail.current = true;
	};
	const back = () => setDetailOpen(false);
	// Esc leaves the details for the list, once whatever is open inside them (a menu, a dialog, a field) has had it.
	const onDetailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented || isEditableElementFocused()) return;
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
		event.preventDefault();
		if (wide === false) back();
		else row(selectedId)?.focus();
	};

	const byId = new Map(all.map((application) => [application.id, application]));
	const panels = [...touched.filter((id) => id !== selectedId), ...(selectedId ? [selectedId] : [])].filter((id) =>
		byId.has(id),
	);
	const selected = selectedId ? byId.get(selectedId) : undefined;

	return (
		<div ref={frameRef} className="flex min-w-0 flex-col">
			<SplitFrame
				storageKey={`applications-split-width:${accountId}`}
				listLabel={t`Applications`}
				detailLabel={selected ? `${selected.company} · ${selected.role}` : t`Select an application`}
				detailOpen={detailOpen && Boolean(selected)}
				detailKey={selectedId}
				onWideChange={setWide}
				list={
					ordered.length > 0 ? (
						<SplitList
							applications={ordered}
							selectedId={selectedId}
							characterShortcuts={characterShortcuts}
							followOrder={wide === true}
							onPick={pick}
						/>
					) : (
						noMatches
					)
				}
				detail={
					// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- catches Esc as it bubbles from the controls inside the details
					<div onKeyDown={onDetailKeyDown} className="min-h-full">
						{wide === false && (
							<Button
								variant="ghost"
								size="sm"
								aria-label={t`Back to applications`}
								onClick={back}
								className="mb-1 text-accent-text"
							>
								<Icon name="arrow-left" size={18} />
								<Trans>Applications</Trans>
							</Button>
						)}
						{panels.map((id) => {
							const application = byId.get(id);
							return application ? (
								// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- notes typing in any field inside, it handles no input itself
								<div
									key={id}
									data-split-detail
									hidden={id !== selectedId}
									onInput={() => setTouched((current) => (current.includes(id) ? current : [...current, id]))}
								>
									<ApplicationDetailPanel
										application={application}
										onEditDetails={onEditDetails}
										shown={id === selectedId}
									/>
								</div>
							) : null;
						})}
						{!selected && (
							<p className="grid min-h-60 place-items-center p-8 text-sm text-ink-3">
								<Trans>Select an application</Trans>
							</p>
						)}
					</div>
				}
			/>
		</div>
	);
}
