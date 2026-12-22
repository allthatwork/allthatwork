import { fileURLToPath } from "node:url";

type Surface = {
	canvas: HTMLCanvasElement & { toBuffer(type: "image/png"): Uint8Array };
	context: CanvasRenderingContext2D;
};
type CanvasFactory = { create(width: number, height: number): Surface; destroy(surface: Surface): void };

/**
 * Draws a PDF's pages as PNGs, one per page in order; none at all for a PDF of more than `maxPages`. The images are
 * for one model call: never save or log them.
 */
export async function rasterizePages(
	pdf: Uint8Array,
	{ scale, maxPages, signal }: { scale: number; maxPages: number; signal: AbortSignal },
): Promise<Uint8Array[]> {
	signal.throwIfAborted();
	// Loaded on use, as `readPdf` does: pdf.js stays out of server startup.
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = getDocument({
		// pdf.js refuses a Node `Buffer` and takes over the bytes it's given, so it gets its own plain copy.
		data: new Uint8Array(pdf),
		standardFontDataUrl: fileURLToPath(new URL("standard_fonts/", import.meta.resolve("pdfjs-dist/package.json"))),
	});
	try {
		const document = await task.promise;
		if (document.numPages > maxPages) return [];
		// pdf.js's own canvas: one resolved separately can refuse its paths.
		const canvases = document.canvasFactory as CanvasFactory;
		const images: Uint8Array[] = [];
		for (let number = 1; number <= document.numPages; number++) {
			signal.throwIfAborted();
			const page = await document.getPage(number);
			const viewport = page.getViewport({ scale });
			const surface = canvases.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
			try {
				await page.render({ canvas: surface.canvas, canvasContext: surface.context, viewport }).promise;
				images.push(surface.canvas.toBuffer("image/png"));
			} finally {
				canvases.destroy(surface);
			}
		}
		signal.throwIfAborted();
		return images;
	} finally {
		await task.destroy();
	}
}
