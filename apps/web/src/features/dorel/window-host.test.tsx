// @vitest-environment happy-dom
import type { WindowMessage } from "./window-channel";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WindowHost } from "./window-host";
import { leaseFor, ownerKey, snapshotKey, useWindowStatus, windowKey, windowLock } from "./window-state";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

const mocks = vi.hoisted(() => ({ recover: vi.fn(), navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("@/libs/orpc/client", () => ({ orpc: { agent: { threads: { key: () => ["threads"] } } } }));
vi.mock("@/features/resume/builder/draft", () => ({
	hasWindowResumeDraft: () => true,
	recoverWindowResume: mocks.recover,
}));
vi.mock("./window-controls", () => ({ useWindowSubject: () => subject }));

const subject = { document: { kind: "resume", id: "A" }, onDorelPage: false, applicationId: null };
let receive: (data: WindowMessage) => void;
let probe: (lock: object | null) => void;
const request = vi.fn(async (_name: string, _options: unknown, callback: typeof probe) => {
	probe = callback;
});
const lease = (at: number, token = "mine") => localStorage.setItem(windowKey("user"), JSON.stringify({ token, at }));
function mount() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<WindowHost user="user" />
		</QueryClientProvider>,
	);
}
beforeEach(() => {
	setAccountScope("user");
	sessionStorage.setItem(ownerKey("user"), "mine");
	sessionStorage.setItem(
		snapshotKey("user"),
		JSON.stringify({ subject, main: subject, tab: "document", conversation: "list", offers: [] }),
	);
	lease(0);
	vi.stubGlobal("navigator", { locks: { request } });
	vi.stubGlobal(
		"BroadcastChannel",
		class {
			onmessage?: (event: { data: WindowMessage }) => void;
			constructor() {
				receive = (data) => act(() => this.onmessage?.({ data }));
			}
			postMessage = vi.fn();
			close = vi.fn();
		},
	);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	invalidateAccountScope();
	sessionStorage.clear();
	localStorage.clear();
	useWindowStatus.setState({ away: false });
});

it("after opener reload waits out a throttled writer and recovers its token only once when gone", () => {
	mount();
	expect(request).toHaveBeenCalledWith(windowLock("user", "mine"), { ifAvailable: true }, expect.any(Function));
	act(() => probe(null));
	expect(useWindowStatus.getState().away).toBe(true);
	expect(mocks.recover).not.toHaveBeenCalled();
	receive({ type: "goodbye", token: "mine" });
	act(() => probe({}));
	expect(mocks.recover).toHaveBeenCalledExactlyOnceWith("A", "mine");
	expect(leaseFor("user")).toBeNull();
	expect(useWindowStatus.getState().away).toBe(false);
	receive({ type: "dock", token: "mine" });
	expect(mocks.recover).toHaveBeenCalledOnce();
});

it.each(["reload", "replacement", "account", "owner", "dock"])("rechecks a delayed lock after %s", (event) => {
	mount();
	if (event === "reload") lease(Date.now());
	if (event === "replacement") lease(0, "new");
	if (event === "owner") sessionStorage.removeItem(ownerKey("user"));
	if (event === "account") {
		invalidateAccountScope();
		setAccountScope("user");
	}
	if (event === "dock") receive({ type: "dock", token: "mine" });
	act(() => probe({}));
	expect(mocks.recover).not.toHaveBeenCalled();
	expect(leaseFor("user") === null).toBe(event === "dock");
});

it("does not treat a goodbye, stale dock or repeated heartbeat as a close", () => {
	lease(Date.now());
	mount();
	receive({ type: "goodbye", token: "mine" });
	receive({ type: "dock", token: "earlier" });
	receive({ type: "heartbeat", visible: true, token: "mine" });
	expect(leaseFor("user")?.token).toBe("mine");
	expect(request).not.toHaveBeenCalled();
	expect(mocks.recover).not.toHaveBeenCalled();
});

it.each([false, true])(
	"without Web Locks requires a real departure before timeout recovery (departed %s)",
	(departed) => {
		vi.stubGlobal("navigator", {});
		localStorage.setItem(windowKey("user"), JSON.stringify({ token: "mine", at: 0, departed }));
		mount();
		expect(mocks.recover).toHaveBeenCalledTimes(departed ? 1 : 0);
		expect(leaseFor("user")).toBeNull();
	},
);
