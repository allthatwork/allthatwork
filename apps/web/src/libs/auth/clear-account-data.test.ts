// @vitest-environment happy-dom
import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { QueryClient } from "@tanstack/react-query";
import { DEFAULT_APPLICATION_VIEW_FILTERS } from "@reactive-resume/schema/applications/views";
import { readPreference, writePreference } from "../device-preference";
import { getAccountGeneration, getAccountId, setAccountScope } from "./account-scope";
import { clearAccountData, syncAccountDataAcrossTabs } from "./clear-account-data";
import { REMEMBERED_FILTERS_KEY, useRememberedFilters } from "@/features/applications/use-remembered-filters";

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
		"applications-list-layout:alice",
		"applications-from-navigation",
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

it.each([
	"applications-split:blocked",
	"applications-list-layout:blocked",
	"documents-split:blocked",
	"career-facts-split:blocked",
	"directory-split:blocked:contacts",
])("drops the in-memory Split selection even when session storage rejected the save (%s)", (key) => {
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
});

it("a second account in the same tab opens Applications with no search and the default view", () => {
	const views: ApplicationView[] = [
		{
			id: "default",
			name: "Ready to apply",
			filters: { ...DEFAULT_APPLICATION_VIEW_FILTERS, stage: ["saved"] },
			layout: { sort: { sort: "fit", dir: "desc" }, listColumns: ["fit"] },
			isDefault: true,
			position: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	];
	const first = renderHook(() =>
		useRememberedFilters({ search: { q: "role" }, views, onRestore: vi.fn(), storage: sessionStorage }),
	);
	first.unmount();
	expect(sessionStorage.getItem(REMEMBERED_FILTERS_KEY)).toContain("role");

	clearAccountData(new QueryClient());
	expect(sessionStorage.getItem(REMEMBERED_FILTERS_KEY)).toBeNull();

	const onRestore = vi.fn();
	const second = renderHook(() => useRememberedFilters({ search: {}, views, onRestore, storage: sessionStorage }));
	expect(second.result.current.viewId).toBe("default");
	expect(onRestore).toHaveBeenCalledOnce();
	expect(onRestore.mock.calls[0]?.[0]).toMatchObject({ q: undefined, stage: "saved" });
	second.unmount();
});

// Every storage key the Applications screen names either carries the account or is removed at sign-out.
it("no Applications storage key outlives a sign-out without the account in it", () => {
	const root = join(import.meta.dirname, "../..");
	const sources = ["features/applications", "routes/dashboard/applications"].flatMap((dir) =>
		readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
			.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
			.map((file) => readFileSync(join(root, dir, file), "utf8")),
	);
	const code = sources.join("\n");
	// A key or key prefix: a quoted name that ends the string, or ends in ":" before the account (DOM ids end in "-").
	const names = new Set(
		[...code.matchAll(/["'`]((?:applications|lane)-[a-z-]*[a-z]:?)(?=["'`$])/g)].map((m) => m[1] ?? ""),
	);
	expect(names).toContain(REMEMBERED_FILTERS_KEY);

	const escape = (text: string) => text.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&");
	const keyedByAccount = (name: string) => {
		const constant = code.match(new RegExp(`const (\\w+) = ["'\`]${escape(name)}["'\`]`))?.[1];
		const head = constant ? `\\$\\{${constant}\\}` : escape(name);
		return name.endsWith(":") && new RegExp(`${head}\\$\\{(?:accountId|userId)\\}`).test(code);
	};
	const leftBehind = [...names].filter((name) => {
		if (keyedByAccount(name)) return false;
		const key = name.endsWith(":") ? `${name}someone` : name;
		localStorage.setItem(key, "private");
		sessionStorage.setItem(key, "private");
		clearAccountData(new QueryClient());
		return localStorage.getItem(key) !== null || sessionStorage.getItem(key) !== null;
	});
	expect(leftBehind).toEqual([]);
});
