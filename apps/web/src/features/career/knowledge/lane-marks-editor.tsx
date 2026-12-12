import type { LaneMark, LaneMarkChoice } from "@/features/applications/lane-marks";
import type { KeyboardEvent } from "react";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useId, useRef, useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import {
	LANE_SWATCH_CLASS,
	LaneMarkTile,
	laneShapeLabel,
	laneSwatchLabel,
} from "@/features/applications/components/lane-icon";
import { useLaneMarks } from "@/features/applications/lane-mark-store";
import {
	defaultLaneChoice,
	LANE_SHAPES,
	LANE_SWATCHES,
	laneKey,
	resolveLaneMark,
} from "@/features/applications/lane-marks";

type LaneMarksEditorProps = {
	/** The profile's saved lanes, in its order. */
	lanes: readonly string[];
};

type Open = { key: string; draft: LaneMarkChoice };

const optionRing =
	"rounded-[30%] outline-none ring-offset-2 ring-offset-sunken transition-shadow duration-quick focus-visible:ring-2 focus-visible:ring-accent data-checked:ring-2 data-checked:ring-ink";

/**
 * A row per saved lane with its mark, and under the open one a picker for its icon and colour. The row shows the
 * choice live while it's being made; Done keeps it on this device, Escape drops it, Use default goes back to the
 * lane's own mark until Done.
 */
export function LaneMarksEditor({ lanes }: LaneMarksEditorProps) {
	const { marks, failed, save } = useLaneMarks();
	const [open, setOpen] = useState<Open | null>(null);
	const rows = useRef(new Map<string, HTMLButtonElement>());
	const id = useId();

	// One row per lane name, as the lane filter matches them.
	const seen = new Set<string>();
	const shown = lanes.filter((lane) => {
		const key = laneKey(lane);
		if (!key || seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	if (shown.length === 0) return null;
	const current = open && seen.has(open.key) ? open : null;

	const close = (key: string) => {
		setOpen(null);
		rows.current.get(key)?.focus();
	};

	return (
		<div className="grid gap-1">
			<p className="t-small text-ink-3">
				<Trans>Choose an icon and color for each lane on this device.</Trans>
			</p>
			<div className="flex flex-col">
				{shown.map((lane, index) => {
					const key = laneKey(lane);
					const editing = current?.key === key ? current : null;
					const saved = resolveLaneMark(lane, marks);
					const mark: LaneMark = editing && saved.kind === "lane" ? { ...saved, ...editing.draft } : saved;
					const panelId = `${id}-lane-${index}`;
					return (
						<div key={key} className="border-b border-line last:border-b-0">
							<button
								type="button"
								ref={(node) => {
									if (node) rows.current.set(key, node);
									else rows.current.delete(key);
								}}
								aria-expanded={Boolean(editing)}
								aria-controls={editing ? panelId : undefined}
								onClick={() =>
									setOpen(editing ? null : { key, draft: mark.kind === "lane" ? pick(mark) : defaultLaneChoice(lane) })
								}
								className="group/row flex min-h-14 w-full cursor-pointer items-center gap-3.5 rounded-md py-2 text-start outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
							>
								<LaneMarkTile mark={mark} size={32} decorative />
								<span className="flex min-w-0 flex-1 flex-col gap-px">
									<span dir="auto" className="text-[15px]/[22px] font-medium [overflow-wrap:anywhere] text-ink">
										{lane}
									</span>
									<span className="text-[13px]/[18px] text-ink-3">
										{mark.kind === "lane" && laneShapeLabel(mark.shape)}
									</span>
								</span>
								<Icon
									name="caret-right"
									size={18}
									className={cn("shrink-0 text-ink-3 transition-transform duration-quick", editing && "rotate-90")}
								/>
							</button>
							{editing && (
								<LanePicker
									id={panelId}
									lane={lane}
									draft={editing.draft}
									onDraft={(draft) => setOpen({ key, draft })}
									onCancel={() => close(key)}
									onDone={() => {
										save(lane, editing.draft);
										close(key);
									}}
								/>
							)}
						</div>
					);
				})}
			</div>
			{failed && (
				<p role="alert" className="flex items-center gap-1.5 t-small text-danger-text">
					<Icon name="warning-circle" size={16} className="shrink-0" />
					<Trans>Couldn't save on this device</Trans>
				</p>
			)}
		</div>
	);
}

const pick = (mark: LaneMarkChoice): LaneMarkChoice => ({ shape: mark.shape, swatch: mark.swatch });

type LanePickerProps = {
	id: string;
	lane: string;
	draft: LaneMarkChoice;
	onDraft: (draft: LaneMarkChoice) => void;
	onCancel: () => void;
	onDone: () => void;
};

function LanePicker({ id, lane, draft, onDraft, onCancel, onDone }: LanePickerProps) {
	const iconId = `${id}-icon`;
	const colorId = `${id}-color`;
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		onCancel();
	};

	return (
		// oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape from any control inside cancels the picker
		<div
			id={id}
			role="group"
			aria-label={t`Icon and color for ${lane}`}
			onKeyDown={onKeyDown}
			className="mb-3 grid gap-3 rounded-lg bg-sunken p-4 sm:p-5"
		>
			<div className="grid gap-2">
				<h3 id={iconId} className="text-sm/5 font-semibold">
					<Trans>Icon</Trans>
				</h3>
				<RadioGroup
					aria-labelledby={iconId}
					value={draft.shape}
					onValueChange={(shape) => onDraft({ ...draft, shape: shape as LaneMarkChoice["shape"] })}
					className="flex flex-wrap gap-3"
				>
					{LANE_SHAPES.map((shape) => (
						<Radio.Root
							key={shape}
							value={shape}
							aria-label={laneShapeLabel(shape)}
							title={laneShapeLabel(shape)}
							className={cn("flex cursor-pointer", optionRing)}
						>
							<LaneMarkTile
								mark={{ kind: "lane", name: lane, key: laneKey(lane), ...draft, shape, custom: true }}
								size={32}
								decorative
							/>
						</Radio.Root>
					))}
				</RadioGroup>
			</div>
			<div className="grid gap-2">
				<h3 id={colorId} className="text-sm/5 font-semibold">
					<Trans>Color</Trans>
				</h3>
				<RadioGroup
					aria-labelledby={colorId}
					value={draft.swatch}
					onValueChange={(swatch) => onDraft({ ...draft, swatch: swatch as LaneMarkChoice["swatch"] })}
					className="flex flex-wrap gap-3"
				>
					{LANE_SWATCHES.map((swatch) => (
						<Radio.Root
							key={swatch}
							value={swatch}
							aria-label={laneSwatchLabel(swatch)}
							title={laneSwatchLabel(swatch)}
							className={cn(
								"size-8 cursor-pointer rounded-full ring-offset-2 ring-offset-sunken transition-shadow duration-quick outline-none focus-visible:ring-2 focus-visible:ring-accent data-checked:ring-2 data-checked:ring-ink",
								LANE_SWATCH_CLASS[swatch],
							)}
						/>
					))}
				</RadioGroup>
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
				<Button variant="link" onClick={() => onDraft(defaultLaneChoice(lane))}>
					<Trans>Use default</Trans>
				</Button>
				<Button onClick={onDone}>
					<Trans>Done</Trans>
				</Button>
			</div>
		</div>
	);
}
