import { useLayoutEffect, useRef, useState } from "react";
import { toolbarFitsOneLine } from "./toolbar-lines";

const widthOf = (element: Element | null) => (element ? element.getBoundingClientRect().width : 0);

export function useToolbarLines(active: boolean, watch: string) {
	const toolbarRef = useRef<HTMLDivElement>(null);
	const filtersRef = useRef<HTMLDivElement>(null);
	const endRef = useRef<HTMLDivElement>(null);
	const [oneLine, setOneLine] = useState(true);

	useLayoutEffect(() => {
		if (!active) return;
		const measure = () => {
			const toolbar = toolbarRef.current;
			const filters = filtersRef.current;
			if (!toolbar || !filters) return;
			setOneLine(
				toolbarFitsOneLine({
					toolbar: toolbar.clientWidth,
					filters: [...filters.children].map(widthOf),
					end: widthOf(endRef.current),
				}),
			);
		};
		// The observer reports each element once when it starts watching, which takes the first measure.
		const resize = new ResizeObserver(measure);
		for (const element of [toolbarRef.current, filtersRef.current, endRef.current])
			if (element) resize.observe(element);
		const mutation = new MutationObserver(measure);
		if (filtersRef.current) {
			mutation.observe(filtersRef.current, { childList: true, subtree: true, characterData: true });
		}
		return () => {
			resize.disconnect();
			mutation.disconnect();
		};
	}, [active, watch]);

	return { twoLines: active && !oneLine, toolbarRef, filtersRef, endRef };
}
