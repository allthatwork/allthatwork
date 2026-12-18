import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { expect, it } from "vite-plus/test";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { DEFAULT_MIN_LAST_PAGE_FILL, measureResume } from "./measure";
import { renderResumeForChecks } from "./server";

// The sample's picture points at a web path that doesn't exist in Node; hide it so renders stay quiet.
const data: ResumeData = { ...sampleResumeData, picture: { ...sampleResumeData.picture, hidden: true } };

it("renders the sample for checks and measures its pages, each page's fill and its bullets", async () => {
	const rendered = await renderResumeForChecks({ data });
	const loading = getDocument({ data: rendered.pdf.slice(), useSystemFonts: true });
	try {
		expect((await loading.promise).numPages).toBe(rendered.pageCount);
	} finally {
		await loading.destroy();
	}
	expect(rendered.pageCount).toBe(rendered.pageMap.pages.length);
	expect(rendered.layout.pages).toHaveLength(rendered.pageCount);

	const { checks } = measureResume({
		data,
		layout: rendered.layout,
		pageMap: rendered.pageMap,
		pages: [],
		targetPages: rendered.pageCount,
		minLastPageFill: DEFAULT_MIN_LAST_PAGE_FILL,
	});
	expect(checks.length.pageCount).toBe(rendered.pageCount);
	expect(checks.length.fills).toHaveLength(rendered.pageCount);
	for (const fill of checks.length.fills) {
		expect(fill).toBeGreaterThan(0);
		expect(fill).toBeLessThanOrEqual(1);
	}
	expect(checks.boldBullets).toEqual({ pass: true, items: [] });
	// The renderer keeps every entry header with its first line, so the real layout has nothing cut.
	expect(checks.pageBreaks).toEqual({ pass: true, entries: [], roles: [], headings: [] });
}, 60_000);
