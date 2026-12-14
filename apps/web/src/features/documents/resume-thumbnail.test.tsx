// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ResumeThumbnail } from "./resume-thumbnail";

vi.hoisted(() => vi.stubGlobal("__APP_VERSION__", "0.0.0"));

vi.mock("motion/react", async (importOriginal) => ({
	...(await importOriginal<typeof import("motion/react")>()),
	useInView: () => true,
}));
vi.mock("./thumbnail-store", () => ({ readStoredThumbnail: async () => undefined, storeThumbnail: async () => {} }));
// The "image" is the PDF itself, named after the document it came from.
vi.mock("@/features/resume/preview/pdf-thumbnail", () => ({
	createPdfFirstPageImage: async (pdf: Blob) => pdf,
	releaseThumbnailUrls: () => {},
}));
vi.mock("@/features/resume/preview/resume-thumbnail.shared", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/resume/preview/resume-thumbnail.shared")>()),
	enqueueThumbnailRender: (task: () => Promise<unknown>) => task(),
}));
vi.mock("@/features/resume/export/pdf-document", () => ({ createResumePdfBlob: vi.fn() }));
vi.mock("@/libs/orpc/client", () => ({ orpc: {} }));

const names = new WeakMap<Blob, string>();
const pdf = (name: string) => {
	const blob = new Blob([name]);
	names.set(blob, name);
	return blob;
};
const deferred = () => {
	let resolve!: (blob: Blob) => void;
	const promise = new Promise<Blob>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private callback: ResizeObserverCallback) {}
			observe() {
				this.callback([{ contentRect: { width: 300, height: 424 } } as ResizeObserverEntry], this as never);
			}
			disconnect() {}
		},
	);
	vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => `blob:${names.get(blob as Blob)}`);
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const resume = (id: string) => ({ id, updatedAt: new Date("2026-12-01T00:00:00.000Z") });
const page = (name: string) => document.querySelector(`[style*="blob:${name}"], img[src="blob:${name}"]`);

function renderThumbnail(id: string, renderPdf: () => Promise<Blob>) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const unavailable = (retry: () => void) => (
		<button type="button" onClick={retry}>
			Try again
		</button>
	);
	const tree = (nextId: string, next: () => Promise<Blob>) => (
		<QueryClientProvider client={client}>
			<ResumeThumbnail resume={resume(nextId)} renderPdf={next} unavailable={unavailable} />
		</QueryClientProvider>
	);
	const view = render(tree(id, renderPdf));
	return { update: (nextId: string, next: () => Promise<Blob>) => view.rerender(tree(nextId, next)) };
}

it("offers Try again when the page can't be drawn, and draws it on a retry", async () => {
	const renderPdf = vi.fn().mockRejectedValueOnce(new Error("render failed")).mockResolvedValue(pdf("A"));
	vi.spyOn(console, "error").mockImplementation(() => {});
	renderThumbnail("a", renderPdf);

	fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

	await waitFor(() => expect(page("A")).not.toBeNull());
	expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	expect(renderPdf).toHaveBeenCalledTimes(2);
});

it("starts a switched preview empty: the previous document's page never shows while the next one loads", async () => {
	const view = renderThumbnail("a", async () => pdf("A"));
	await waitFor(() => expect(page("A")).not.toBeNull());

	const slowB = deferred();
	view.update("b", () => slowB.promise);
	await waitFor(() => expect(page("A")).toBeNull());
	expect(document.querySelector("[data-slot='skeleton']")).not.toBeNull();

	await act(async () => slowB.resolve(pdf("B")));
	await waitFor(() => expect(page("B")).not.toBeNull());
});

it("ignores a late result for the previous document, even once its render has started", async () => {
	const lateA = deferred();
	const renderA = vi.fn(() => lateA.promise);
	const view = renderThumbnail("a", renderA);
	// A's render is under way before the switch.
	await waitFor(() => expect(renderA).toHaveBeenCalledOnce());
	const slowB = deferred();
	view.update("b", () => slowB.promise);

	await act(async () => lateA.resolve(pdf("A")));
	expect(page("A")).toBeNull();
	expect(document.querySelector("[data-slot='skeleton']")).not.toBeNull();

	await act(async () => slowB.resolve(pdf("B")));
	await waitFor(() => expect(page("B")).not.toBeNull());
	expect(page("A")).toBeNull();
});

it("draws the preview page in its own proportions, in an A4 box only until it's drawn", async () => {
	const later = deferred();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { container } = render(
		<QueryClientProvider client={client}>
			<ResumeThumbnail resume={resume("letter-size")} renderPdf={() => later.promise} natural />
		</QueryClientProvider>,
	);
	const box = container.firstElementChild as HTMLElement;
	await waitFor(() => expect(box.className).toContain("aspect-page"));
	await act(async () => later.resolve(pdf("L")));
	await waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:L"));
	// The image sets the height: no fixed page box around it.
	expect(box.className).not.toContain("aspect-page");
	expect(box.className).not.toContain("size-full");
});
