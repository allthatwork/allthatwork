import { useLayoutEffect, useRef, useState } from "react";
import { tabLabelsFit } from "./saved-views";

export const VIEWS_LABEL_ATTRIBUTE = "data-views-label";

/** Rounded up: a pixel lost to rounding would cut the Views label. */
const widthOf = (element: HTMLElement) => Math.ceil(element.getBoundingClientRect().width);

function naturalWidth(element: HTMLElement) {
	const label = element.querySelector<HTMLElement>(`[${VIEWS_LABEL_ATTRIBUTE}]`);
	return widthOf(element) + (label ? Math.max(0, label.scrollWidth - label.clientWidth) : 0);
}

export function useTabLabels(active: boolean, watch: string) {
	const rowRef = useRef<HTMLElement>(null);
	const titleRef = useRef<HTMLHeadingElement>(null);
	const tabsRef = useRef<HTMLDivElement>(null);
	const viewsRef = useRef<HTMLSpanElement>(null);
	const actionsRef = useRef<HTMLDivElement>(null);
	const [fits, setFits] = useState(true);
	const fullTabs = useRef(0);

	useLayoutEffect(() => {
		if (!active) return;
		const measure = () => {
			const row = rowRef.current;
			const title = titleRef.current;
			const tabs = tabsRef.current;
			const actions = actionsRef.current;
			if (!row || !title || !tabs || !actions) return;
			if (fits || fullTabs.current === 0) fullTabs.current = widthOf(tabs);
			setFits(
				tabLabelsFit({
					row: row.clientWidth,
					title: widthOf(title),
					tabs: fullTabs.current,
					views: viewsRef.current ? naturalWidth(viewsRef.current) : 0,
					actions: widthOf(actions),
				}),
			);
		};
		// The observer reports each element once when it starts watching, which takes the first measure.
		const observer = new ResizeObserver(measure);
		for (const element of [rowRef.current, viewsRef.current, tabsRef.current]) if (element) observer.observe(element);
		return () => observer.disconnect();
	}, [active, fits, watch]);

	return { labels: active ? fits : true, rowRef, titleRef, tabsRef, viewsRef, actionsRef };
}
