import { useLayoutEffect } from "react";
import { create } from "zustand/react";
import { usePreference, writePreference } from "@/libs/device-preference";

/** Set while a page shows a list beside its detail (Applications in Split), where desktop navigation starts as a rail. */
export const useSplitScreen = create<{ active: boolean }>(() => ({ active: false }));

/** Marks the page as a Split screen while `active` holds. */
export function useMarkSplitScreen(active: boolean) {
	useLayoutEffect(() => {
		useSplitScreen.setState({ active });
		return () => useSplitScreen.setState({ active: false });
	}, [active]);
}

const navigationKey = (accountId: string) => `navigation:${accountId}`;

/**
 * Whether desktop navigation is the icon rail: the account's own choice on this device (Collapse navigation or Expand
 * navigation, for every desktop screen), else the rail on Split screens and the sidebar elsewhere.
 */
export function useNavigationCollapsed(accountId: string) {
	const stored = usePreference(navigationKey(accountId));
	const splitScreen = useSplitScreen((state) => state.active);
	const collapsed = stored === "collapsed" ? true : stored === "expanded" ? false : splitScreen;
	const setCollapsed = (next: boolean) => writePreference(navigationKey(accountId), next ? "collapsed" : "expanded");
	return [collapsed, setCollapsed] as const;
}
