// @vitest-environment happy-dom
import type { WindowMessage } from "./window-channel";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { Toaster } from "@reactive-resume/ui/components/toast";
import { DOCK_REPLY_MS, FOCUS_WAIT_MS } from "./limits";
import { useDorelPanel } from "./store";
import { WindowHost } from "./window-host";
import {
	focusWindow,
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
import { useEditorStore } from "@/features/resume/editor/store";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

const mocks = vi.hoisted(() => ({ update: vi.fn(), navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => mocks.navigate,
	useParams: () => ({ resumeId: "A" }),
	useSearch: () => ({}),
	useMatchRoute: () => () => false,
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		agent: { threads: { key: () => ["threads"] } },
		resume: { update: { call: mocks.update }, getById: { queryOptions: () => ({ queryKey: ["resume"] }) } },
	},
}));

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

const subject = { document: { kind: "resume", id: "A" }, onDorelPage: false, applicationId: null };
let receive: (data: WindowMessage) => void;
let probe: (lock: object | null) => void;
const held = new Set<string>();
const request = vi.fn(async (name: string, options: unknown, callback?: typeof probe) => {
	if (!callback) {
		held.add(name);
		await (options as () => Promise<void>)();
		held.delete(name);
		return;
	}
	if (name === windowLock("user", "mine")) {
		probe = callback;
		return;
	}
	if (held.has(name)) return callback(null);
	held.add(name);
	try {
		await callback({});
	} finally {
		held.delete(name);
	}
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
	held.clear();
	useEditorStore.setState({ assistantOpen: false });
	useDorelPanel.setState({ conversation: null });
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
			set onmessage(handler: (event: { data: WindowMessage }) => void) {
				receive = (data) => act(() => handler({ data }));
			}
			postMessage(data: WindowMessage) {
				if (data.type === "return") receive(data);
			}
			close = vi.fn();
		},
	);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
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
	act(() => {
		probe(null);
	});
	expect(useWindowStatus.getState().away).toBe(true);
	expect(mocks.update).not.toHaveBeenCalled();
	receive({ type: "goodbye", token: "mine" });
	act(() => {
		probe({});
	});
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
	act(() => {
		probe({});
	});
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
	act(() => {
		probe(null);
	});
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
	held.add(openerLock("user", "mine"));
	mount();
	act(() => {
		probe({});
	});
	expect(leaseFor("user")?.token).toBe("mine");
	expect(mocks.update).not.toHaveBeenCalled();
	expect(localStorage.getItem(entry)).not.toBeNull();
});

it("holds the opener lock while away and releases it on return", async () => {
	lease(Date.now());
	mount();
	expect(held.has(openerLock("user", "mine"))).toBe(true);
	receive({ type: "dock", token: "mine" });
	await Promise.resolve();
	expect(held.has(openerLock("user", "mine"))).toBe(false);
});

it.each(["silent", "answered", "free lock", "held lock"])("Dock back from the focus toast (%s)", async (result) => {
	vi.useFakeTimers();
	const locks = result.endsWith("lock");
	if (!locks) vi.stubGlobal("navigator", {});
	else lease(Date.now());
	vi.spyOn(window, "open").mockReturnValue(null);
	render(<Toaster />);
	mount();
	expect(focusWindow()).toBe(true);
	await act(async () => vi.advanceTimersByTimeAsync(FOCUS_WAIT_MS + 10));
	fireEvent.click(screen.getByRole("button", { name: "Dock back" }));
	expect(leaseFor("user")?.token).toBe("mine");
	if (result === "answered") {
		lease(Date.now());
		receive({ type: "heartbeat", token: "mine", visible: false });
	}
	await act(async () => vi.advanceTimersByTimeAsync(DOCK_REPLY_MS + 1));
	if (locks)
		await act(async () => {
			probe(result === "held lock" ? null : {});
		});
	if (result === "answered" || result === "held lock") {
		expect(leaseFor("user")?.token).toBe("mine");
		expect(mocks.update).not.toHaveBeenCalled();
		receive({ type: "dock", token: "mine" });
	} else {
		expect(mocks.update).toHaveBeenCalledOnce();
		expect(leaseFor("user")).toBeNull();
	}
	expect(useEditorStore.getState().assistantOpen).toBe(true);
	expect(useDorelPanel.getState().conversation).toBe("list");
});

it.each([true, false])("a dashboard tab retires the lease before this editor checks it (owner %s)", async (owner) => {
	if (owner) vi.stubGlobal("navigator", {});
	else sessionStorage.clear();
	lease(Date.now());
	store().initialize(resume);
	mount();
	const oldValue = JSON.stringify({ token: "mine", at: 0, departed: true });
	localStorage.setItem(windowKey("user"), oldValue);
	localStorage.removeItem(windowKey("user"));
	const update = () => window.dispatchEvent(new StorageEvent("storage", { key: windowKey("user"), oldValue }));
	await act(async () => {
		update();
		update();
	});
	expect(store().resume?.data.basics.name).toBe("Popup");
	expect(mocks.update).toHaveBeenCalledOnce();
	expect(useEditorStore.getState().assistantOpen).toBe(owner);
	expect(useDorelPanel.getState().conversation).toBe(owner ? "list" : null);
});

it("a failed recovery leaves one pending proposal which succeeds once on reopen", async () => {
	sessionStorage.clear();
	localStorage.removeItem(windowKey("user"));
	localStorage.setItem(
		entry,
		JSON.stringify({
			...JSON.parse(localStorage.getItem(entry) ?? "{}"),
			pendingProposalApplications: { proposal: true },
			proposalApplications: { proposal: true },
		}),
	);
	mocks.update.mockRejectedValueOnce(Error("offline"));
	store().initialize(resume);
	await act(async () => {
		await Promise.resolve();
	});
	expect(store().saveStatus).toBe("error");
	const dirty = () =>
		Object.keys(localStorage).filter(
			(key) => key.startsWith("reactive-resume:unsaved:A:") && !JSON.parse(localStorage.getItem(key) ?? "{}").clean,
		);
	expect(dirty()).toHaveLength(1);
	clearResumeDrafts();
	const saved = {
		...resume,
		data: { ...resume.data, basics: { ...resume.data.basics, name: "Popup" } },
		updatedAt: new Date(resume.updatedAt.getTime() + 1),
	};
	mocks.update.mockResolvedValueOnce(saved);
	store().initialize(resume);
	await act(async () => {
		await Promise.resolve();
	});
	expect(dirty()).toHaveLength(0);
	clearResumeDrafts();
	store().initialize(saved);
	expect(store().saveStatus).toBe("saved");
	expect(mocks.update).toHaveBeenCalledTimes(2);
	expect(mocks.update.mock.calls[1]?.[0].proposalApplications).toEqual({ proposal: true });
});

it.each([true, false])("a second editor cannot submit an in-flight recovery (locks %s)", async (locks) => {
	vi.useFakeTimers();
	if (!locks) vi.stubGlobal("navigator", {});
	sessionStorage.clear();
	localStorage.removeItem(windowKey("user"));
	let resolve!: (value: typeof resume) => void;
	const write = new Promise<typeof resume>((done) => {
		resolve = done;
	});
	mocks.update.mockReturnValueOnce(write);
	store().initialize(resume);
	await Promise.resolve();
	expect(mocks.update).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(40_000);
	vi.resetModules();
	const other = await import("@/features/resume/builder/draft");
	try {
		other.useResumeStore.getState().initialize(resume);
		await Promise.resolve();
		expect(mocks.update).toHaveBeenCalledOnce();
	} finally {
		resolve({ ...resume, data: store().resume?.data ?? resume.data });
		await write;
		other.clearResumeDrafts();
	}
});
