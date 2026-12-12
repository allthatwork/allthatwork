import type { DayPeriod } from "./today-brief";
import type { SceneShape } from "./today-scene-shapes";
import { useId } from "react";
import { cn } from "@reactive-resume/utils/style";
import { SCENE_BEHIND_WATER, SCENE_FRONT, SCENE_HEIGHT, SCENE_STARS, SCENE_WIDTH, SUN_X } from "./today-scene-shapes";
import "./today-scene.css";

const colour = (shape: SceneShape) => (shape.slot === "sail" ? "var(--scene-sail)" : `var(--scene-${shape.slot})`);

type ShapeProps = { shape: SceneShape };

function Shape({ shape }: ShapeProps) {
	return (
		<path
			d={shape.d}
			transform={shape.transform}
			opacity={shape.opacity}
			strokeWidth={shape.width}
			strokeLinecap={shape.width ? "round" : undefined}
			style={shape.stroke ? { stroke: colour(shape), fill: "none" } : { fill: colour(shape) }}
		/>
	);
}

type TodaySceneProps = {
	period: DayPeriod;
	/** Beside the date (it fades in from the text's side) or, on phones, below it. */
	placement: "beside" | "below";
	className?: string;
};

/**
 * Today's mountain lake: a fixed picture whose colours follow the period's palette (today-scene.css), with stars at
 * night. The sun or moon is its own round element between the sky and the ridges, so stretching the picture to the
 * hero never makes it oval. Decorative: hidden from assistive technology.
 */
export function TodayScene({ period, placement, className }: TodaySceneProps) {
	// Plain letters only: the gradients are referenced through url(#…).
	const id = `scene${useId().replace(/[^\w-]/g, "")}`;
	const sky = `${id}-sky`;
	const water = `${id}-water`;
	const box = `0 0 ${SCENE_WIDTH} ${SCENE_HEIGHT}`;

	return (
		<div
			aria-hidden="true"
			data-today-scene={placement}
			data-period={period}
			className={cn("pointer-events-none overflow-hidden", className)}
		>
			<svg viewBox={box} preserveAspectRatio="none" className="absolute inset-0 size-full" focusable="false">
				<defs>
					<linearGradient id={sky} x2="0" y2="1">
						<stop style={{ stopColor: "var(--scene-1)" }} />
						<stop offset=".72" style={{ stopColor: "var(--scene-0)" }} />
					</linearGradient>
				</defs>
				<rect width={SCENE_WIDTH} height={SCENE_HEIGHT} fill={`url(#${sky})`} />
				{period === "night" && <path data-scene="stars" d={SCENE_STARS} style={{ fill: "var(--scene-star)" }} />}
			</svg>
			<span
				data-scene="sun"
				className="absolute aspect-square h-[36%] -translate-1/2 rounded-full bg-(--scene-2)"
				style={{ left: `${SUN_X * 100}%`, top: "var(--scene-sun-y)" }}
			/>
			<svg viewBox={box} preserveAspectRatio="none" className="absolute inset-0 size-full" focusable="false">
				<defs>
					<linearGradient id={water} x2="0" y2="1">
						<stop style={{ stopColor: "var(--scene-0)" }} />
						<stop offset="1" style={{ stopColor: "var(--scene-3)" }} />
					</linearGradient>
				</defs>
				{SCENE_BEHIND_WATER.map((shape, index) => (
					// oxlint-disable-next-line react/no-array-index-key -- a fixed, generated list that never reorders
					<Shape key={index} shape={shape} />
				))}
				<path d={`M0 133H${SCENE_WIDTH}V${SCENE_HEIGHT}H0Z`} fill={`url(#${water})`} />
				{SCENE_FRONT.map((shape, index) => (
					// oxlint-disable-next-line react/no-array-index-key -- a fixed, generated list that never reorders
					<Shape key={index} shape={shape} />
				))}
			</svg>
		</div>
	);
}
