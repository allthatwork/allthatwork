// @vitest-environment happy-dom
import type { WindowMessage } from "./window-channel";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { WindowHost } from "./window-host";
import {
	launchWindow,
	leaseFor,
	openerLock,
	ownerKey,
	snapshotKey,
	useWindowStatus,
	windowKey,
	windowLock,
} from "./window-state";
import { clearResumeDrafts, useResumeStore } from "@/features/resume/builder/draft";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

const mocks = vi.hoisted(() => ({ update: vi.fn(), navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		agent: { threads: { key: () => ["threads"] } },
		resume: { update: { call: mocks.update }, getById: { queryOptions: () => ({ queryKey: ["resume"] }) } },
	},
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));
const resume = {
	id: "A",
	name: "Resume",
	slug: "resume",
	tags: [],
	data: defaultResumeData,
	isLocked: false,
	createdAt: new Date(),
	updatedAt: new Date(),
};
const entry = "reactive-resume:unsaved:A:window:mine";
const store = useResumeStore.getState;
vi.mock("./window-controls", () => ({ useWindowSubject: () => subject }));

const subject = { document: { kind: "resume", id: "A" }, onDorelPage: false, applicationId: null };
let receive: (data: WindowMessage) => void;
let probe: (lock: object | null) => void;
let openerAlive = false;
const request = vi.fn(async (name: string, _options: unknown, callback?: typeof probe) => {
	if (!callback) return;
	if (name === openerLock("user", "mine")) callback(openerAlive ? null : {});
	else probe = callback;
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
	openerAlive = false;
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	setAccountScope("user");
	mocks.update.mockImplementation(async ({ data }) => ({ ...resume, data }));
	store().initialize(resume);
	localStorage.setItem(
		entry,
		JSON.stringify({
			storedAt: Date.now(),
			baseUpdatedAt: resume.updatedAt,
			data: { ...resume.data, basics: { ...resume.data.basics, name: "Popup" } },
		}),
	);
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
	clearResumeDrafts();
	vi.restoreAllMocks();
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
	expect(mocks.update).not.toHaveBeenCalled();
	receive({ type: "goodbye", token: "mine" });
	act(() => probe({}));
	expect(store().resume?.data.basics.name).toBe("Popup");
	expect(leaseFor("user")).toBeNull();
	expect(useWindowStatus.getState().away).toBe(false);
	receive({ type: "dock", token: "mine" });
	expect(mocks.update).toHaveBeenCalledOnce();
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
	expect(mocks.update).not.toHaveBeenCalled();
	expect(leaseFor("user") === null).toBe(event === "dock");
});

it("does not treat a goodbye, stale dock or repeated heartbeat as a close", () => {
	lease(Date.now());
	mount();
	receive({ type: "goodbye", token: "mine" });
	receive({ type: "dock", token: "earlier" });
	receive({ type: "heartbeat", visible: true, token: "mine" });
	expect(leaseFor("user")?.token).toBe("mine");
	expect(request).not.toHaveBeenCalledWith(windowLock("user", "mine"), expect.anything(), expect.anything());
	expect(mocks.update).not.toHaveBeenCalled();
});

it.each([false, true])(
	"without Web Locks requires a real departure before timeout recovery (departed %s)",
	(departed) => {
		vi.stubGlobal("navigator", {});
		localStorage.setItem(windowKey("user"), JSON.stringify({ token: "mine", at: 0, departed }));
		mount();
		expect(mocks.update).toHaveBeenCalledTimes(departed ? 1 : 0);
		if (departed) expect(leaseFor("user")).toBeNull();
		else {
			expect(leaseFor("user")?.token).toBe("mine");
			store().initialize(resume);
			expect(mocks.update).not.toHaveBeenCalled();
		}
	},
);

it.each([true, false])("a fresh editor recovers an abandoned lease once (departed %s)", async (departed) => {
	sessionStorage.clear();
	localStorage.setItem(windowKey("user"), JSON.stringify({ token: "mine", at: 0, departed }));
	store().initialize(resume);
	mount();
	expect(request).toHaveBeenCalledWith(windowLock("user", "mine"), { ifAvailable: true }, expect.any(Function));
	await act(async () => {
		probe({});
	});
	expect(leaseFor("user")).toBeNull();
	expect(store().resume?.data.basics.name).toBe("Popup");
	expect(mocks.update).toHaveBeenCalledOnce();
	expect(localStorage.getItem(entry)).toBeNull();
	store().initialize(resume);
	expect(mocks.update).toHaveBeenCalledOnce();
	expect(mocks.navigate).not.toHaveBeenCalled();
});

it("a second tab treats a throttled popup as live before and after the lock check", () => {
	sessionStorage.clear();
	const open = vi.spyOn(window, "open").mockReturnValue(null);
	vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
	mount();
	const selection = {
		subject: { ...subject, tab: undefined, document: null },
		tab: "conversations" as const,
		conversation: null,
		offers: [],
	};
	expect(useWindowStatus.getState().away).toBe(true);
	expect(launchWindow(selection)).toBe(false);
	act(() => probe(null));
	expect(useWindowStatus.getState().away).toBe(true);
	expect(launchWindow(selection)).toBe(false);
	expect(open.mock.calls.map(([url]) => url)).toEqual(["", ""]);
	expect(leaseFor("user")?.token).toBe("mine");
	store().initialize(resume);
	expect(mocks.update).not.toHaveBeenCalled();
	expect(localStorage.getItem(entry)).not.toBeNull();
});

it("leaves a closed popup to its original tab while the opener is still present", () => {
	sessionStorage.clear();
	openerAlive = true;
	mount();
	act(() => probe({}));
	expect(leaseFor("user")?.token).toBe("mine");
	expect(mocks.update).not.toHaveBeenCalled();
	expect(localStorage.getItem(entry)).not.toBeNull();
});
