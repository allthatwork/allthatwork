import { expect, it, vi } from "vite-plus/test";

// A reader whose second page's text (or first page's links) can't be read; everything else reads as empty.
const failing = vi.hoisted(() => ({ part: "text" as "text" | "links" }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
	getDocument: () => {
		const page = (pageNumber: number) => ({
			pageNumber,
			view: [0, 0, 612, 792],
			commonObjs: { get: () => null },
			getTextContent: () =>
				failing.part === "text" && pageNumber === 2
					? Promise.reject(new Error("unreadable"))
					: Promise.resolve({ items: [] }),
			getAnnotations: () =>
				failing.part === "links" && pageNumber === 1 ? Promise.reject(new Error("unreadable")) : Promise.resolve([]),
			getOperatorList: () => Promise.resolve({ fnArray: [], argsArray: [] }),
		});
		const document = { numPages: 2, getPage: async (number: number) => page(number), getMetadata: async () => ({}) };
		return { promise: Promise.resolve(document), destroy: async () => {} };
	},
}));
const { readRenderedPages } = await import("./pdf-analysis");

it.each(["text", "links"] as const)("refuses a PDF with a page whose %s couldn't be read", async (part) => {
	failing.part = part;
	await expect(readRenderedPages(new TextEncoder().encode("%PDF-1.4\n"))).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
});
