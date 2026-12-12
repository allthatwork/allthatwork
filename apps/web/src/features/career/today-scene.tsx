import type { DayPeriod } from "./today-brief";
import { cn } from "@reactive-resume/utils/style";
import sceneSvg from "./today-scene.svg?raw";
import "./today-scene.css";

type TodaySceneProps = {
	period: DayPeriod;
	/** Beside the date (it fades in from the text's side) or, on phones, below it. */
	placement: "beside" | "below";
	className?: string;
};

/**
 * Today's mountain lake: one static SVG (today-scene.svg, generated from the mockup by tooling/today-scene/build.mjs)
 * whose colours are the period's palette in today-scene.css, with the period's sun or moon and, at night, stars.
 * Drawn once per page, so its gradient ids stay unique. Decorative: hidden from assistive technology.
 */
export function TodayScene({ period, placement, className }: TodaySceneProps) {
	return (
		<div
			aria-hidden="true"
			data-today-scene={placement}
			data-period={period}
			className={cn("pointer-events-none overflow-hidden", className)}
			// oxlint-disable-next-line react/no-danger -- the app's own generated SVG file, no user content.
			dangerouslySetInnerHTML={{ __html: sceneSvg }}
		/>
	);
}
