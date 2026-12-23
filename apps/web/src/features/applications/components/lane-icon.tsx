import type { LaneMark, LaneShape, LaneSwatch } from "../lane-marks";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { cn } from "@reactive-resume/utils/style";
import { useLaneMarks } from "../lane-mark-store";
import { resolveLaneMark } from "../lane-marks";

/** The six lane glyphs, drawn on a 32px grid in the glyph colour; the parts meant solid fill with it. */
const SHAPES: Record<LaneShape, ReactNode> = {
	layers: (
		<>
			<path d="M3 9 16 3l13 6-13 6z" fill="currentColor" stroke="none" />
			<path d="m4 16 12 5.5L28 16M4 22.5 16 28l12-5.5" />
		</>
	),
	nodes: (
		<>
			<path d="M8 10 14 19m4 1 6-5M16 19V9" />
			<circle cx="7" cy="8" r="3" />
			<circle cx="16" cy="6" r="2.7" />
			<circle cx="25" cy="13" r="3" />
			<circle cx="16" cy="23" r="5" fill="currentColor" />
		</>
	),
	hierarchy: (
		<>
			<rect x="11" y="3" width="10" height="8" rx="2" fill="currentColor" />
			<path d="M16 11v6M7 21v-4h18v4" />
			<rect x="3" y="21" width="8" height="7" rx="1.5" />
			<rect x="21" y="21" width="8" height="7" rx="1.5" />
		</>
	),
	target: (
		<>
			<circle cx="16" cy="16" r="11" />
			<circle cx="16" cy="16" r="4" />
		</>
	),
	peaks: <path d="M4 26 14 6l6 13 4-7 5 14Z" />,
	bookmark: <path d="M7 6h18v20L16 20 7 26Z" />,
};

const NO_LANE_GLYPH = (
	<>
		<path d="M5 8h13l10 9-10 10L5 14Z" />
		<circle cx="11" cy="13" r="1" />
	</>
);

// Whole class names, so Tailwind finds them.
export const LANE_SWATCH_CLASS: Record<LaneSwatch, string> = {
	blue: "bg-lane-blue",
	purple: "bg-lane-purple",
	teal: "bg-lane-teal",
	orange: "bg-lane-orange",
	rose: "bg-lane-rose",
	slate: "bg-lane-slate",
};

export const laneShapeLabel = (shape: LaneShape) =>
	({
		layers: t`Layers`,
		nodes: t`Nodes`,
		hierarchy: t`Hierarchy`,
		target: t`Target`,
		peaks: t`Peaks`,
		bookmark: t`Bookmark`,
	})[shape];

export const laneSwatchLabel = (swatch: LaneSwatch) =>
	({
		blue: t`Blue`,
		purple: t`Purple`,
		teal: t`Teal`,
		orange: t`Orange`,
		rose: t`Rose`,
		slate: t`Slate`,
	})[swatch];

/** A lane's name as it reads beside its mark: the lane itself, or "No lane". */
const laneMarkName = (mark: LaneMark) => (mark.kind === "lane" ? mark.name : t`No lane`);

const LANE_MARK_SIZES = { 24: "size-6", 32: "size-8", 40: "size-10", 44: "size-11" } as const;
type LaneMarkSize = keyof typeof LANE_MARK_SIZES;

type LaneMarkTileProps = {
	mark: LaneMark;
	size?: LaneMarkSize;
	/** Inside a control that already says the lane's name: nothing for assistive tech, still the tooltip. */
	decorative?: boolean;
	/** The lane's name on hover. Off inside a control whose own tooltip names something else. */
	tooltip?: boolean;
	className?: string;
};

/** A lane mark as drawn: a rounded square in the lane's swatch with its white glyph, or the neutral tag for no lane. */
export function LaneMarkTile({ mark, size = 32, decorative = false, tooltip = true, className }: LaneMarkTileProps) {
	const name = laneMarkName(mark);
	return (
		<span
			{...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": name })}
			title={tooltip ? name : undefined}
			data-lane-mark={mark.kind === "lane" ? `${mark.shape} ${mark.swatch}` : "none"}
			className={cn(
				"flex shrink-0 items-center justify-center rounded-[26%] text-lane-glyph",
				LANE_MARK_SIZES[size],
				mark.kind === "lane" ? LANE_SWATCH_CLASS[mark.swatch] : "bg-lane-none",
				className,
			)}
		>
			<svg
				viewBox="0 0 32 32"
				aria-hidden="true"
				fill="none"
				stroke="currentColor"
				strokeWidth={2.6}
				strokeLinecap="round"
				strokeLinejoin="round"
				className="size-[70%]"
			>
				{mark.kind === "lane" ? SHAPES[mark.shape] : NO_LANE_GLYPH}
			</svg>
		</span>
	);
}

type LaneIconProps = Omit<LaneMarkTileProps, "mark"> & {
	/** The application's primary lane. The secondary lane never sets the mark. */
	lane: string | null | undefined;
};

/** An application's lane mark, from its primary lane and the choices made on this device. */
export function LaneIcon({ lane, ...props }: LaneIconProps) {
	const { marks } = useLaneMarks();
	return <LaneMarkTile mark={resolveLaneMark(lane, marks)} {...props} />;
}
