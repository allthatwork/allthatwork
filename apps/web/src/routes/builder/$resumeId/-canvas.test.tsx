// @vitest-environment happy-dom

import { expect, it, vi } from "vite-plus/test";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { Route } from "./index";

let finishLoading!: () => void;
const loading = new Promise<void>((resolve) => {
	finishLoading = resolve;
});
vi.mock("./-components/editor-pending", () => ({ PagePlaceholder: () => <div>Loading page</div> }));
vi.mock("./-components/page-canvas", async () => {
	await loading;
	return { PageCanvas: () => <div>Resume page</div> };
});

it("keeps the editor visible while the canvas loads and reopens it without a suspension error", async () => {
	const Canvas = Route.options.component;
	if (!Canvas) throw new Error("Missing canvas route component.");

	const errors = vi.spyOn(console, "error");
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await act(() =>
			root.render(
				<Suspense fallback="Loading editor">
					Editor | <Canvas />
				</Suspense>,
			),
		);
		expect(container.textContent).toBe("Editor | Loading page");
		await act(async () => {
			finishLoading();
			await vi.dynamicImportSettled();
		});
		expect(container.textContent).toBe("Editor | Resume page");
		await act(() => root.render(null));
		await act(() => root.render(<Canvas />));
		expect(container.textContent).toBe("Resume page");
		expect(errors).not.toHaveBeenCalled();
	} finally {
		await act(() => root.unmount());
		errors.mockRestore();
	}
});
