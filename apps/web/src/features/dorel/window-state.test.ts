// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import {
	focusWindow,
	launchWindow,
	leaseFor,
	ownerKey,
	ownsLiveWindow,
	pendingInputs,
	releasePopup,
	snapshot,
	useWindowStatus,
	windowKey,
	windowName,
} from "./window-state";
import { getAccountGeneration, invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));
const selection = {
	subject: { applicationId: "job", document: null, onDorelPage: false, tab: undefined },
	tab: "application" as const,
	conversation: null,
	offers: [],
};
beforeEach(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	setAccountScope("one");
	vi.stubGlobal(
		"BroadcastChannel",
		class {
			postMessage() {}
			close() {}
		},
	);
	vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
});
afterEach(() => {
	releasePopup();
	useWindowStatus.setState({ away: false });
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	invalidateAccountScope();
	localStorage.clear();
	sessionStorage.clear();
	pendingInputs.clear();
});

it("leaves the original panel usable when opening is blocked", () => {
	vi.spyOn(window, "open").mockReturnValue(null);
	expect(launchWindow(selection)).toBe(false);
	expect(leaseFor("one")).toBeNull();
	expect(sessionStorage.getItem(ownerKey("one"))).toBeNull();
	expect(useWindowStatus.getState().away).toBe(false);
});
it("opens once and focuses the same named window on a repeat", () => {
	const focus = vi.fn();
	const open = vi
		.spyOn(window, "open")
		.mockReturnValue({ closed: false, location: { href: "/dorel" }, focus } as unknown as Window);
	expect(launchWindow(selection)).toBe(true);
	expect(open).toHaveBeenCalledWith("/dorel", windowName, expect.stringContaining("width=420"));
	expect(snapshot("one")).toMatchObject({ following: true, tab: "application" });
	expect(launchWindow(selection)).toBe(false);
	expect(open).toHaveBeenLastCalledWith("", windowName);
	expect(focus).toHaveBeenCalledOnce();
	setAccountScope("two");
	expect(focusWindow()).toBe(false);
	expect(snapshot("two")).toBeNull();
});
it("never transfers a draft typed before sign-out, even on the same account", () => {
	const key = windowKey("one") + ":input:application:job";
	pendingInputs.set(key, { value: "private", generation: getAccountGeneration() });
	invalidateAccountScope();
	setAccountScope("one");
	vi.spyOn(window, "open").mockReturnValue({ closed: false } as Window);
	expect(launchWindow(selection)).toBe(true);
	expect(sessionStorage.getItem(key)).toBeNull();
});

it("rejects late named launches after expiration or replacement", () => {
	sessionStorage.setItem(ownerKey("one"), "launch");
	localStorage.setItem(windowKey("one"), JSON.stringify({ token: "launch", at: Date.now() }));
	expect(ownsLiveWindow("one")).toBe(true);
	localStorage.setItem(windowKey("one"), JSON.stringify({ token: "launch", at: 0 }));
	expect(ownsLiveWindow("one")).toBe(false);
	localStorage.setItem(windowKey("one"), JSON.stringify({ token: "replacement", at: Date.now() }));
	expect(ownsLiveWindow("one")).toBe(false);
	localStorage.clear();
	expect(ownsLiveWindow("one")).toBe(false);
});
