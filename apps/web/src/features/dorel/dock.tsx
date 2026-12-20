import type { DorelContext } from "./context";
import type { Variants } from "motion/react";
import type { ReactNode } from "react";
import { useDirection } from "@base-ui/react/direction-provider";
import { useHotkey } from "@tanstack/react-hotkeys";
import { AnimatePresence, m } from "motion/react";
import { lazy, Suspense, useEffect } from "react";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { useDorelContext } from "./context";
import { toggleDorelPanel, useDorelPanel } from "./store";
import { useWindowStatus } from "./window-state";
import { assistantShortcutEnabled } from "@/features/assistant/shortcut";
import { BesideApplication } from "@/features/runs/run-card";
import { D3, EASE, EXIT } from "@/libs/motion";

type SlideCustom = { instant: boolean; hidden: string; shown: string };

/** Enters from off-screen over 320ms and leaves the same way in 70% of that; ⌘J (`instant`) skips both. */
const slideMotion: Variants = {
	hidden: ({ instant, hidden }: SlideCustom) => ({
		transform: hidden,
		transition: instant ? { duration: 0 } : { duration: D3 * EXIT, ease: EASE },
	}),
	shown: ({ instant, shown }: SlideCustom) => ({
		transform: shown,
		transition: instant ? { duration: 0 } : { duration: D3, ease: EASE },
	}),
};

type SlideOverProps = {
	open: boolean;
	instant: boolean;
	/** `drawer` slides in from the end edge; `screen` rises from the bottom. */
	place: "drawer" | "screen";
	className: string;
	children: ReactNode;
};

/** The assistant's drawer (tablets) and full-screen sheet (phones), in the editor and beside dashboard pages alike. */
export function SlideOver({ open, instant, place, className, children }: SlideOverProps) {
	const rtl = useDirection() === "rtl";
	const custom: SlideCustom =
		place === "drawer"
			? { instant, hidden: rtl ? "translateX(-100%)" : "translateX(100%)", shown: "translateX(0%)" }
			: { instant, hidden: "translateY(100%)", shown: "translateY(0%)" };

	return (
		<AnimatePresence initial={false} custom={custom}>
			{open && (
				<m.div
					key={place}
					custom={custom}
					variants={slideMotion}
					initial="hidden"
					animate="shown"
					exit="hidden"
					className={className}
				>
					{children}
				</m.div>
			)}
		</AnimatePresence>
	);
}

// The panel (the chat, Markdown) loads when it first opens.
const DorelPanel = lazy(() => import("./panel").then((module) => ({ default: module.DorelPanel })));

type DorelDockProps = { context: DorelContext; shown: boolean };

/** The page and its navigation, as the dashboard shell marks them. */
const PAGE = '[data-design="main"], [data-design="side"], [data-design="top"], [data-tabbar]';

/**
 * Dorel's panel beside a dashboard page: from 1280px a 400px column at the end side (the shell narrows the page to make
 * room), from 640 a 400px drawer over the page from the end edge, and on phones the whole screen.
 */
export function DorelDock({ context, shown }: DorelDockProps) {
	const breakpoint = useBreakpoint();
	const instant = useDorelPanel((state) => state.instant);
	// The drawer covers the page's Dorel button, so a press on the page beside it closes it too (focus stays where the
	// press put it). Menus opened from the panel sit outside it, so only the page and its navigation count.
	const drawer = shown && (breakpoint === "tablet" || breakpoint === "desktop");
	useEffect(() => {
		if (!drawer) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest(PAGE) && !target.closest("[data-dorel-toggle]")) useDorelPanel.setState({ open: false });
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [drawer]);
	const panel = (
		<Suspense
			fallback={
				<div className="grid flex-1 place-items-center">
					<Spinner />
				</div>
			}
		>
			<BesideApplication value={breakpoint === "wide" ? context.applicationId : null}>
				<DorelPanel context={context} />
			</BesideApplication>
		</Suspense>
	);
	// On Dorel's own page the panel goes at once, without sliding out over the same conversation.
	if (context.onDorelPage) return null;
	if (breakpoint === "wide")
		return shown ? (
			<div className="fixed inset-y-0 end-0 z-30 flex w-[400px] flex-col border-s border-line bg-surface">{panel}</div>
		) : null;
	return (
		<SlideOver
			open={shown}
			instant={instant}
			place={breakpoint === "mobile" ? "screen" : "drawer"}
			className={
				breakpoint === "mobile"
					? "fixed inset-0 z-40 flex flex-col bg-surface pb-[env(safe-area-inset-bottom)]"
					: "fixed inset-y-0 end-0 z-40 flex w-[400px] max-w-full flex-col border-s border-line bg-surface shadow-e3"
			}
		>
			{panel}
		</SlideOver>
	);
}

/**
 * For the dashboard shell: where the page is, whether the panel shows beside it, and ⌘J. Never beside Dorel's own
 * page, also after a reload with the panel kept open, so a conversation never shows twice.
 */
export function useDorelHost() {
	const context = useDorelContext();
	const away = useWindowStatus((s) => s.away);
	const open = useDorelPanel((state) => state.open);
	useEffect(() => {
		if (context.onDorelPage && open) useDorelPanel.setState({ open: false });
	}, [context.onDorelPage, open]);
	useHotkey("Mod+J", () => toggleDorelPanel(true), {
		enabled: (away || !context.onDorelPage) && assistantShortcutEnabled(open),
		meta: { name: ASSISTANT_NAME },
	});
	return { context, shown: !away && open && !context.onDorelPage };
}

/**
 * ⌘J again, inside an exclusive hotkey scope (Applications while an application's details are open), where the
 * shell's own shortcut doesn't fire.
 */
export function DorelShortcut() {
	const open = useDorelPanel((state) => state.open);
	useHotkey("Mod+J", () => toggleDorelPanel(true), { enabled: assistantShortcutEnabled(open) });
	return null;
}
