import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vite-plus/test";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { measureRenderedResume } from "./measure";
import { extractPdf, readRenderedPages } from "./pdf-analysis";

const fixture = await readFile(new URL("./fixtures/ditto-short.pdf", import.meta.url));

/** Every form of bytes the reader's `Uint8Array` parameter accepts, each holding the same PDF. */
function forms(bytes: Uint8Array): [string, () => Uint8Array][] {
	return [
		["a Buffer from readFile", () => Buffer.from(bytes)],
		[
			"a Buffer whose byteOffset isn't 0",
			() => {
				const pool = Buffer.alloc(bytes.byteLength + 7);
				pool.set(bytes, 7);
				const view = pool.subarray(7);
				expect(view.byteOffset).toBe(7);
				return view;
			},
		],
		["a plain Uint8Array", () => new Uint8Array(bytes)],
		[
			"a subarray view over a larger ArrayBuffer",
			() => {
				const larger = new Uint8Array(bytes.byteLength + 32);
				larger.set(bytes, 16);
				const view = larger.subarray(16, 16 + bytes.byteLength);
				expect(view.byteOffset).toBe(16);
				return view;
			},
		],
	];
}

const unchanged = (input: Uint8Array, original: Uint8Array) => {
	expect(input.byteLength).toBe(original.byteLength);
	expect(Buffer.compare(Buffer.from(input.buffer, input.byteOffset, input.byteLength), Buffer.from(original))).toBe(0);
};

describe("readRenderedPages reads any bytes the type accepts the same, and leaves them as they were", () => {
	const expected = readRenderedPages(new Uint8Array(fixture));

	it.each(forms(fixture))("%s", async (_, make) => {
		const input = make();
		const read = await readRenderedPages(input);
		expect(read.pages.some((page) => page.lines.length > 0)).toBe(true);
		expect(read).toEqual(await expected);
		unchanged(input, fixture);
		// Read twice from the same view: the first read didn't take the bytes away.
		expect(await readRenderedPages(input)).toEqual(read);
	});
});

describe("extractPdf reads a file made from any of those forms the same", () => {
	const summary = async (file: File) => {
		const raw = await extractPdf(file, undefined, 0);
		return { pageCount: raw.pageCount, text: raw.pages.map((page) => page.items.map((item) => item.str).join("")) };
	};
	const expected = summary(new File([new Uint8Array(fixture)], "resume.pdf"));

	it.each(forms(fixture))("%s", async (_, make) => {
		const input = make();
		const read = await summary(new File([input as Uint8Array<ArrayBuffer>], "resume.pdf"));
		expect(read.text.join("").length).toBeGreaterThan(0);
		expect(read).toEqual(await expected);
		unchanged(input, fixture);
	});
});

describe("measureRenderedResume hands on the render's bytes intact", () => {
	it("returns bytes that read again as the page text it measured, in every form", async () => {
		const data: ResumeData = structuredClone(sampleResumeData);
		data.picture.hidden = true;
		const result = await measureRenderedResume({ data, targetPages: 3, minLastPageFill: 0 });
		const pdf = Buffer.from(result.pdf);
		for (const [, make] of forms(result.pdf)) {
			const read = await readRenderedPages(make());
			expect(read.pages.map((page) => page.lines.join("\n"))).toEqual(result.pageText);
		}
		unchanged(result.pdf, pdf);
	}, 60_000);
});
