import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./draft";
import type { FitOutput } from "./fit";
import type { ModelCall } from "./model";
import type { FilePart } from "ai";
import { rasterizePages } from "../resume/page-images";
import { PAGE_IMAGE_SCALE, PAGE_IMAGES_MAX } from "./limits";
import { renderCopy } from "./reviewed-copy";
import { fittedData } from "./reviewed-data";

/** What `draw` gives, or no images when it fails: a step then sends the text only. Only the run's own abort is thrown on. */
async function orNone(signal: AbortSignal, draw: () => Promise<FilePart[]>) {
	try {
		return await draw();
	} catch {
		signal.throwIfAborted();
		console.error("[build] The resume's pages could not be drawn. The step goes on with their text.");
		return [];
	}
}

/** The PDF's pages as image parts for a model call; none when they can't be drawn or are more than `PAGE_IMAGES_MAX`. */
export const pageImages = (pdf: Uint8Array, signal: AbortSignal) =>
	orNone(signal, async () => {
		const images = await rasterizePages(pdf, { scale: PAGE_IMAGE_SCALE, maxPages: PAGE_IMAGES_MAX, signal });
		return images.map((data): FilePart => ({ type: "file", data, mediaType: "image/png" }));
	});

/** The pages a fit step measured, rendered again; none when the PDF is no longer the one it measured. */
export const fittedPageImages = (context: Pick<StepContext, "run" | "signal">, setup: SetupOutput, fit: FitOutput) =>
	orNone(context.signal, async () => {
		const { pdf, sha256 } = await renderCopy(context, setup, fittedData(setup, fit.draft, fit.metadata));
		return sha256 === fit.sha256 ? pageImages(pdf, context.signal) : [];
	});

/** A call's text with the page images after it, and its text alone for a connection that refuses them. */
export function withPageImages(
	images: FilePart[],
	text: (images: boolean) => string,
): Pick<ModelCall, "content" | "withoutImages"> {
	const alone: ModelCall["content"] = [{ type: "text", text: text(false) }];
	return images.length
		? { content: [{ type: "text", text: text(true) }, ...images], withoutImages: alone }
		: { content: alone };
}
