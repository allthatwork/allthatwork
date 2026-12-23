import type { CSSProperties } from "react";
import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@reactive-resume/utils/style";

type TagChipsProps = {
	tags: readonly string[];
	/** When set, a chip filters by its tag; without it, chips are labels only (for example inside a drag overlay). */
	onSelect?: ((tag: string) => void) | undefined;
	className?: string;
	fit?: boolean;
};

const MOST = 2;
/** Out of sight and out of the way, but still there to measure. */
const OUT: CSSProperties = { visibility: "hidden", position: "absolute" };

/**
 * Up to two of an application's tags, as small chips beside its company; the rest are counted, and named on hover.
 * With `fit`, the ones that don't fit whole in the element's own width are counted too.
 */
export function TagChips({ tags, onSelect, className, fit = false }: TagChipsProps) {
	const container = useRef<HTMLSpanElement>(null);
	const [fitting, setFitting] = useState({ count: MOST, rest: true });
	useLayoutEffect(() => {
		const element = container.current;
		if (!fit || !element) return;
		const measure = () => {
			const gap = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
			const widths = [...element.querySelectorAll("[data-tag]")].map((chip) => chip.getBoundingClientRect().width);
			const restWidth = element.querySelector("[data-tags-rest]")?.getBoundingClientRect().width ?? 0;
			const room = (count: number) => {
				const parts = [...widths.slice(0, count), ...(tags.length > count ? [restWidth] : [])];
				return parts.reduce((sum, width) => sum + width, gap * (parts.length - 1)) <= element.clientWidth;
			};
			let count = widths.length;
			while (count > 0 && !room(count)) count--;
			const rest = room(count);
			setFitting((current) => (current.count === count && current.rest === rest ? current : { count, rest }));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		for (const part of element.children) observer.observe(part);
		return () => observer.disconnect();
	}, [fit, tags]);
	if (tags.length === 0) return null;
	const count = Math.min(tags.length, fit ? fitting.count : MOST);
	const left = tags.length - count;
	const chip = "shrink-0 rounded-sm bg-sunken px-1.5 text-xs leading-4 whitespace-nowrap text-ink-2";
	return (
		<span ref={container} className={cn("relative ms-1.5 inline-flex items-center gap-1 align-middle", className)}>
			{tags.slice(0, MOST).map((tag, index) =>
				onSelect ? (
					<button
						key={tag}
						data-tag
						type="button"
						tabIndex={index >= count ? -1 : undefined}
						dir="auto"
						aria-label={t`Filter by ${tag}`}
						onClick={(event) => {
							// The row (and board card) opens on click; filtering is its own action.
							event.stopPropagation();
							onSelect(tag);
						}}
						style={index >= count ? OUT : undefined}
						className={cn(chip, "touch-target relative transition-colors duration-quick hover:bg-hover hover:text-ink")}
					>
						{tag}
					</button>
				) : (
					<span key={tag} data-tag dir="auto" style={index >= count ? OUT : undefined} className={chip}>
						{tag}
					</span>
				),
			)}
			{(fit || left > 0) && (
				<span
					data-tags-rest
					title={tags.slice(count).join(", ")}
					style={left === 0 || (fit && !fitting.rest) ? OUT : undefined}
					className="shrink-0 text-xs leading-4 text-ink-3"
				>
					+{i18n.number(left)}
				</span>
			)}
		</span>
	);
}
