import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export const RESTORED_FOCUS_ATTRIBUTE = "data-restored-focus";

// When the user last typed in a field, from the first keystroke in the document.
let typedAt = -1;
if (typeof document !== "undefined")
	document.addEventListener(
		"input",
		() => {
			typedAt = performance.now();
		},
		true,
	);

/** Where a page's focus starts: its route-focus input, else its heading, else main; made focusable by script. */
export function pageFocusTarget() {
	const target =
		document.querySelector<HTMLElement>("[data-route-focus] input") ??
		document.querySelector<HTMLElement>("main h1, h1") ??
		document.querySelector<HTMLElement>("main, #main-content");
	if (target && !target.hasAttribute("tabindex") && target.tabIndex < 0) target.tabIndex = -1;
	return target;
}

/** Path changes move keyboard/AT focus; filter, editor-mode and dialog search changes keep it in place. */
export function NavigationFocus() {
	const pathname = useRouterState({ select: (state) => state.resolvedLocation?.pathname });
	// When focus was last moved here: typing in a field since then (while the new page loaded) wins.
	const [mountedAt] = useState(() => performance.now());
	const movedAt = useRef(mountedAt);
	useEffect(() => {
		if (!pathname) return;
		const frame = requestAnimationFrame(() => {
			if (
				document.querySelector(
					'[role="dialog"]:not([data-closed]):not([data-slot="toast"]), [role="alertdialog"]:not([data-closed]):not([data-slot="toast"]), dialog[open]',
				)
			)
				return;
			// A page that brought back its own place (Applications after a trip away) keeps the focus it restored, and a
			// field the user started typing in while the page was still loading keeps the cursor.
			const active = document.activeElement;
			if (active?.hasAttribute(RESTORED_FOCUS_ATTRIBUTE)) return;
			if (active?.closest("main") && typedAt > movedAt.current) return;
			movedAt.current = performance.now();
			pageFocusTarget()?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [pathname]);
	return null;
}
