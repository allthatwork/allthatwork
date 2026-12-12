import type { ApplicationSummary } from "../types";
import type { ApplicationSort } from "@reactive-resume/schema/applications/filters";
import type { KeyboardEvent } from "react";
import { useLingui } from "@lingui/react";
import { useEffect, useRef } from "react";
import { cn } from "@reactive-resume/utils/style";
import { getDisplayLane, getStageDisplay, laneDotColor } from "../lanes";
import { describeNextStepBrief, getNextStep, useNoReplyDays } from "../next-step";
import { offerHintFor, useOfferHints } from "../queries";
import { compareApplications } from "../sort";
import { useApplicationLanes } from "../use-application-lanes";
import { LaneIcon } from "./lane-icon";
import { useRowKeys, useRowTriage } from "./list-view";
import { StageDot } from "@/components/calm/stage-dot";
import { useCareerTime } from "@/features/career/shared";

/** The Split order: the current sort across every stage, ties by role, then by id so the order never wobbles. */
export const splitOrder = (applications: readonly ApplicationSummary[], sort: ApplicationSort) => {
	const compare = compareApplications(sort);
	return applications.toSorted(
		(a, b) =>
			compare(a, b) ||
			a.role.localeCompare(b.role, undefined, { sensitivity: "base" }) ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
};

/**
 * What to select once the selected row is gone: the row that came after it, else the one before. Ids that stayed keep
 * their selection whatever the order; with no selection, nothing.
 */
export function nextSelection(before: readonly string[], after: readonly string[], selected: string | null) {
	if (selected === null || after.includes(selected)) return selected;
	const index = before.indexOf(selected);
	if (index < 0) return null;
	const kept = new Set(after);
	return (
		before.slice(index + 1).find((id) => kept.has(id)) ?? before.slice(0, index).findLast((id) => kept.has(id)) ?? null
	);
}

export type SplitPick = "click" | "step" | "enter";

type SplitListProps = {
	/** Already in Split order. */
	applications: readonly ApplicationSummary[];
	selectedId: string | null;
	/** Character keys (J, K, 1 to 5, F) work only while the account has them on. */
	characterShortcuts: boolean;
	/** Both panes show: the selected row also stays in view when the order changes. On a phone that would scroll the page. */
	followOrder?: boolean;
	onPick: (application: ApplicationSummary, how: SplitPick) => void;
};

/**
 * The Split list: one flat column of roles with the company, its stage, the role and the next step. One row is
 * highlighted (never a checkbox). Arrow keys, or J and K, step through the rows and the detail follows; Enter opens.
 */
export function SplitList({
	applications,
	selectedId,
	characterShortcuts,
	followOrder = false,
	onPick,
}: SplitListProps) {
	const buttons = useRef(new Map<string, HTMLButtonElement>());
	const triage = useRowTriage();

	// The selected row stays in view as selection moves (and as the order changes, beside the details), without moving
	// focus.
	const order = applications.map((application) => application.id).join();
	const followed = useRef(selectedId);
	useEffect(() => {
		const moved = followed.current !== selectedId;
		followed.current = selectedId;
		if (selectedId && (moved || followOrder)) buttons.current.get(selectedId)?.scrollIntoView?.({ block: "nearest" });
	}, [selectedId, order, followOrder]);

	const step = (id: string, direction: number) => {
		const index = applications.findIndex((row) => row.id === id);
		const next = applications[Math.max(0, Math.min(applications.length - 1, index + direction))];
		if (!next || next.id === id) return;
		buttons.current.get(next.id)?.focus();
		onPick(next, "step");
	};

	return (
		<ul className="grid gap-0.5 p-2">
			{applications.map((application) => (
				<SplitRow
					key={application.id}
					application={application}
					selected={application.id === selectedId}
					characterShortcuts={characterShortcuts}
					triage={triage}
					buttonRef={(node) => {
						if (node) buttons.current.set(application.id, node);
						else buttons.current.delete(application.id);
					}}
					onStep={(direction) => step(application.id, direction)}
					onPick={(how) => onPick(application, how)}
				/>
			))}
		</ul>
	);
}

type SplitRowProps = {
	application: ApplicationSummary;
	selected: boolean;
	characterShortcuts: boolean;
	triage: ReturnType<typeof useRowTriage>;
	buttonRef: (node: HTMLButtonElement | null) => void;
	onStep: (direction: number) => void;
	onPick: (how: SplitPick) => void;
};

function SplitRow({ application, selected, characterShortcuts, triage, buttonRef, onStep, onPick }: SplitRowProps) {
	const { i18n } = useLingui();
	const { timeZone } = useCareerTime();
	const noReplyDays = useNoReplyDays();
	const { lanes } = useApplicationLanes();
	const hints = useOfferHints(application.status === "offer");
	const ref = useRef<HTMLButtonElement>(null);
	useRowKeys(
		ref,
		{
			onStep,
			onFollowUp: () => triage.followedUp(application),
			onMove: (status) => triage.move(application, status),
		},
		characterShortcuts,
	);
	const stage = getStageDisplay(lanes, application);
	const next = describeNextStepBrief(
		getNextStep(application, undefined, timeZone, offerHintFor(hints, application.id), noReplyDays),
		application,
		i18n.locale,
		timeZone,
	);
	// Arrows always step. Enter opens (into the detail on wide screens), where a click only selects.
	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			onStep(event.key === "ArrowDown" ? 1 : -1);
		} else if (event.key === "Enter") {
			event.preventDefault();
			onPick("enter");
		}
	};

	return (
		<li data-application-id={application.id}>
			<button
				type="button"
				ref={(node) => {
					ref.current = node;
					buttonRef(node);
				}}
				data-application-open
				aria-current={selected ? "true" : undefined}
				aria-keyshortcuts={characterShortcuts ? "ArrowDown ArrowUp j k Enter 1 2 3 4 5 f" : "ArrowDown ArrowUp Enter"}
				onClick={() => onPick("click")}
				onKeyDown={onKeyDown}
				className={cn(
					"flex w-full items-start gap-3 rounded-lg border border-transparent px-2.5 py-2.5 text-start transition-colors duration-quick",
					"focus-visible:outline-focus hover:bg-surface focus-visible:outline-2 focus-visible:-outline-offset-2",
					selected && "border-accent/30 bg-accent-soft hover:bg-accent-soft",
				)}
			>
				<span className="grid min-w-0 flex-1 gap-0.5">
					<span className="flex min-w-0 items-baseline gap-2">
						<bdi
							className={cn(
								"min-w-0 flex-1 text-[15px]/[22px] font-semibold [overflow-wrap:anywhere]",
								selected ? "text-accent-text" : "text-ink",
							)}
						>
							{application.company}
						</bdi>
						<StageDot
							status={stage.accepted ? "offer" : application.status}
							color={stage.accepted ? undefined : laneDotColor(getDisplayLane(lanes, application))}
							className="shrink-0 text-xs text-ink-2"
						>
							{stage.label}
						</StageDot>
					</span>
					<span dir="auto" className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-2">
						{application.role}
					</span>
					<span className="text-[13px]/[18px] font-medium [overflow-wrap:anywhere] text-accent-text">{next}</span>
				</span>
				{/* Read the company first, then the lane, while keeping the mark on the leading edge. */}
				<LaneIcon lane={application.targetingPrimaryLane} className="order-first" />
			</button>
		</li>
	);
}
