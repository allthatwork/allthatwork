// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vite-plus/test";
import { CatchBoundary } from "@tanstack/react-router";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { lazyBuilderComponent } from "./lazy-builder-component";

afterEach(() => {
	vi.restoreAllMocks();
	sessionStorage.clear();
});

async function renderFailure(error: Error) {
	const Panel = lazyBuilderComponent(() => Promise.reject(error), "Panel");
	const caught = vi.fn();
	const root = createRoot(document.createElement("div"), { onCaughtError: caught });
	try {
		await act(async () => {
			root.render(
				<CatchBoundary getResetKey={() => 0} errorComponent={() => null}>
					<Suspense>
						<Panel />
					</Suspense>
				</CatchBoundary>,
			);
		});
		return caught.mock.calls[0]?.[0];
	} finally {
		await act(() => root.unmount());
	}
}

it("reloads once per missing chunk and sends a repeat failure to the boundary", async () => {
	const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
	const missing = (file: string) => new TypeError(`Failed to fetch dynamically imported module: /assets/${file}.js`);

	await renderFailure(missing("canvas-a"));
	expect(reload).toHaveBeenCalledOnce();
	const repeat = missing("canvas-a");
	expect(await renderFailure(repeat)).toBe(repeat);
	expect(reload).toHaveBeenCalledOnce();
	await renderFailure(missing("share-b"));
	expect(reload).toHaveBeenCalledTimes(2);
});

it("passes unrelated errors to the boundary without reloading", async () => {
	const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
	const error = new TypeError("Panel initialization failed");
	expect(await renderFailure(error)).toBe(error);
	expect(reload).not.toHaveBeenCalled();
});

it("does not reload if the user left before the import failed", async () => {
	const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
	let fail!: (error: Error) => void;
	const loading = new Promise<never>((_, reject) => {
		fail = reject;
	});
	const Panel = lazyBuilderComponent(() => loading, "Panel");
	const root = createRoot(document.createElement("div"));
	await act(() =>
		root.render(
			<Suspense>
				<Panel />
			</Suspense>,
		),
	);
	await act(() => root.unmount());
	await act(async () => {
		fail(new TypeError("Importing a module script failed."));
	});
	expect(reload).not.toHaveBeenCalled();
});
