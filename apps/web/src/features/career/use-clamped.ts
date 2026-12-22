import type { RefObject } from "react";
import { useLayoutEffect, useState } from "react";

/** Whether the text a line clamp cuts is longer than what shows. It keeps its answer while the text is `open`. */
export function useClamped(ref: RefObject<HTMLElement | null>, text: string, open: boolean) {
	const [clamped, setClamped] = useState(false);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element || open) return;
		const measure = () => setClamped(element.scrollHeight > element.clientHeight + 1);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref, open, text]);
	return clamped;
}
