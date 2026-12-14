import { expect, it, vi } from "vite-plus/test";
import { QueryClient } from "@tanstack/react-query";
// @vitest-environment happy-dom
import { readPreference, writePreference } from "../device-preference";
import { getAccountGeneration, getAccountId, setAccountScope } from "./account-scope";
import { clearAccountData, syncAccountDataAcrossTabs } from "./clear-account-data";

vi.mock("@/features/resume/builder/draft", () => ({ clearResumeDrafts: vi.fn() }));
vi.mock("@/features/documents/thumbnail-store", () => ({ clearStoredThumbnails: vi.fn(async () => undefined) }));

it("removes contact snapshots, unsaved resumes, and career drafts from both browser stores", () => {
	const privateKeys = [
		"letter-sender:letter",
		"reactive-resume:unsaved:resume",
		"reactive-resume:unsaved:letter:letter:session",
		"career-story:user",
		"applications-split:alice",
		"documents-split:alice",
		"career-facts-split:alice",
		"directory-split:alice:contacts",
		"career:debrief:application",
		"new-documents",
		"applications-return:last",
		"applications-return:entries",
	];
	for (const storage of [localStorage, sessionStorage]) {
		for (const key of privateKeys) storage.setItem(key, "private");
		storage.setItem("theme", "dark");
		storage.setItem("directory-split-width:alice", "40");
	}
	const queryClient = new QueryClient();
	queryClient.setQueryData(["resume"], "private");
	clearAccountData(queryClient);
	for (const storage of [localStorage, sessionStorage]) {
		for (const key of privateKeys) expect(storage.getItem(key)).toBeNull();
		expect(storage.getItem("theme")).toBe("dark");
		// A pane width is a choice for this device, like the theme.
		expect(storage.getItem("directory-split-width:alice")).toBe("40");
	}
	expect(queryClient.getQueryData(["resume"])).toBeUndefined();
});

it("signing out fences saves queued for the old account and tells other tabs", () => {
	setAccountScope("alice");
	const generation = getAccountGeneration();
	const queryClient = new QueryClient();
	clearAccountData(queryClient);
	expect(getAccountId()).toBeNull();
	expect(getAccountGeneration()).toBe(generation + 1);
	expect(localStorage.getItem("reactive-resume:account-change")).not.toBeNull();
});

it("a sign-out in another tab drops this tab's account data and reloads into the new session", () => {
	const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
	setAccountScope("alice");
	const generation = getAccountGeneration();
	const queryClient = new QueryClient();
	queryClient.setQueryData(["preferences"], "Alice private priorities");
	syncAccountDataAcrossTabs(queryClient);
	window.dispatchEvent(new StorageEvent("storage", { key: "reactive-resume:account-change", newValue: "1" }));
	expect(queryClient.getQueryData(["preferences"])).toBeUndefined();
	expect(getAccountGeneration()).toBeGreaterThan(generation);
	expect(reload).toHaveBeenCalledOnce();
	reload.mockRestore();
});

it.each(["applications-split:blocked", "documents-split:blocked", "career-facts-split:blocked", "directory-split:blocked:contacts"])(
	"drops the in-memory Split selection even when session storage rejected the save (%s)",
	(key) => {
		const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		try {
			writePreference(key, "selection", "sessionStorage");
			expect(readPreference(key, "sessionStorage")).toBe("selection");
		} finally {
			blocked.mockRestore();
		}
		clearAccountData(new QueryClient());
		expect(readPreference(key, "sessionStorage")).toBeNull();
	},
);
