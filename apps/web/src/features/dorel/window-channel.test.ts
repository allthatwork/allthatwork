import type { Subject, WindowState } from "./window-channel";
import { describe, expect, it } from "vite-plus/test";
import { WINDOW_TIMEOUT_MS } from "./limits";
import { alive, channelName, destinationChanged, dockTarget, follow } from "./window-channel";

const app: Subject = { applicationId: "one", document: null, tab: undefined, onDorelPage: false };
const empty = { ...app, applicationId: null };
const resume: Subject = { ...empty, document: { kind: "resume", id: "r" }, posting: "one" };
const initial: WindowState = {
	following: true,
	subject: app,
	main: app,
	tab: "application",
	offers: [],
	conversation: "chat",
};
describe("an assistant window", () => {
	it("follows applications, documents and the list, dropping the old selection", () => {
		const next = follow(initial, { ...app, applicationId: "two" });
		expect(next.subject.applicationId).toBe("two");
		expect(follow(next, resume).tab).toBe("document");
		expect(follow(next, empty)).toMatchObject({ conversation: "list", tab: "conversations" });
	});
	it("keeps a picked chat on repeated heartbeats and stops until Follow", () => {
		expect(follow(initial, app)).toEqual(initial);
		const stopped = follow({ ...initial, following: false }, resume);
		expect(stopped.subject).toEqual(app);
		expect(follow(stopped, stopped.main, true).subject).toEqual(resume);
	});
	it("docks on the pinned subject even when the main editor now shows a different posting", () => {
		expect(dockTarget(initial, resume)).toBe("application");
		expect(dockTarget(follow(initial, resume), { ...resume, posting: "two" })).toBe("resume");
		expect(dockTarget(initial, app)).toBe("here");
		expect(dockTarget({ ...initial, tab: "conversations" }, { ...empty, onDorelPage: true })).toBe("dashboard");
	});
	it("times out a silent window and isolates accounts", () => {
		const lease = { token: "popup", at: 100 };
		expect(alive(lease, 100 + WINDOW_TIMEOUT_MS - 1)).toBe(true);
		expect(alive(lease, 100 + WINDOW_TIMEOUT_MS)).toBe(false);
		expect(alive(null, 100)).toBe(false);
		expect(channelName("a")).not.toBe(channelName("b"));
	});
});

it("does not redirect a draft to a replacement thread or connection", () => {
	const original = { owner: "thread", providerId: "selected" };
	expect(destinationChanged(original, "thread", "selected")).toBe(false);
	expect(destinationChanged(original, null, "selected")).toBe(true);
	expect(destinationChanged(original, "replacement", "selected")).toBe(true);
	expect(destinationChanged(original, "thread", "default")).toBe(true);
});

it("docks away from a missing document even when the main editor still shows it", () => {
	expect(dockTarget({ ...follow(initial, resume), unavailable: true }, resume)).toBe("dashboard");
});
