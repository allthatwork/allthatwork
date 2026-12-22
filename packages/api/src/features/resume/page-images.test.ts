import { beforeAll, describe, expect, it } from "vite-plus/test";
import sharp from "sharp";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { measureRenderedResume } from "./measure";
import { rasterizePages } from "./page-images";

const live = () => new AbortController().signal;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
let rendered: Awaited<ReturnType<typeof measureRenderedResume>>;

beforeAll(async () => {
	const data = structuredClone(sampleResumeData);
	// The sample's picture points at a web path that doesn't exist in Node.
	data.picture.hidden = true;
	rendered = await measureRenderedResume({ data, targetPages: 2 });
}, 60_000);

describe("rasterizePages", () => {
	it("draws one PNG per page at the scale asked for, with something on it, and leaves the PDF's bytes alone", async () => {
		const before = Buffer.from(rendered.pdf).toString("base64");
		const images = await rasterizePages(rendered.pdf, { scale: 1.5, maxPages: 5, signal: live() });
		expect(rendered.pageText.length).toBeGreaterThan(1);
		expect(images).toHaveLength(rendered.pageText.length);
		const paper = pageSize(rendered.pdf);
		for (const image of images) {
			expect([...image.subarray(0, 8)]).toEqual(PNG);
			expect(await sharp(image).metadata()).toMatchObject({
				format: "png",
				width: Math.ceil(paper.width * 1.5),
				height: Math.ceil(paper.height * 1.5),
			});
			// A blank page has one color.
			expect((await sharp(image).greyscale().stats()).channels[0]?.stdev).toBeGreaterThan(5);
		}
		// In order: the pages differ.
		expect(Buffer.from(images[0] ?? []).equals(Buffer.from(images[1] ?? []))).toBe(false);
		expect(Buffer.from(rendered.pdf).toString("base64")).toBe(before);
	}, 60_000);

	it("draws nothing for a PDF of more pages than the most allowed", async () => {
		const pages = rendered.pageText.length;
		expect(await rasterizePages(rendered.pdf, { scale: 0.2, maxPages: pages - 1, signal: live() })).toEqual([]);
		expect(await rasterizePages(rendered.pdf, { scale: 0.2, maxPages: pages, signal: live() })).toHaveLength(pages);
	});

	it("stops at an aborted signal, before the first page and between two", async () => {
		const stopped = AbortSignal.abort(new Error("Stopped."));
		await expect(rasterizePages(rendered.pdf, { scale: 0.2, maxPages: 5, signal: stopped })).rejects.toThrow(
			"Stopped.",
		);
		// Not aborted at the start and for page one, aborted when the second page is due.
		let checks = 0;
		const later = {
			throwIfAborted: () => {
				if (++checks > 2) throw new Error("Stopped later.");
			},
		} as AbortSignal;
		await expect(rasterizePages(rendered.pdf, { scale: 0.2, maxPages: 5, signal: later })).rejects.toThrow(
			"Stopped later.",
		);
		expect(checks).toBe(3);
	});

	it("throws on a file that isn't a PDF", async () => {
		const bytes = new TextEncoder().encode("Not a PDF.");
		await expect(rasterizePages(bytes, { scale: 1, maxPages: 5, signal: live() })).rejects.toThrow();
	});
});

/** The first page's size in points, from the PDF's own page box. */
function pageSize(pdf: Uint8Array) {
	const box = /\/MediaBox\s*\[\s*0(?:\.0+)?\s+0(?:\.0+)?\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(
		Buffer.from(pdf).toString("latin1"),
	);
	if (!box) throw new Error("No page box");
	return { width: Number(box[1]), height: Number(box[2]) };
}
