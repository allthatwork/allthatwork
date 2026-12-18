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

it("names a real role whose title and introductory paragraph end page 1 and whose first bullet starts page 2", async () => {
	const probe = structuredClone(data);
	const [entry] = probe.sections.experience.items;
	if (!entry) throw new Error("The sample has an experience entry");
	const paragraph = `<p>Probe intro ${"A paragraph of ordinary experience text. ".repeat(125)}</p>`;
	const bullets = "<ul><li><p>First probe bullet</p></li><li><p>Second probe bullet</p></li></ul>";
	probe.sections.experience.items = [
		{
			...entry,
			description: "",
			roles: [{ id: "probe-role", position: "Probe Role", period: "2023", description: paragraph + bullets }],
		},
	];
	probe.metadata.layout.pages = [{ fullWidth: true, main: ["experience"], sidebar: [] }];
	const rendered = await renderResumeForChecks({ data: probe });
	const { pageBreaks } = measureResume({
		data: probe,
		layout: rendered.layout,
		pageMap: rendered.pageMap,
		pages: [],
		targetPages: rendered.pageCount,
		minLastPageFill: 0,
	}).checks;
	expect(pageBreaks.roles).toEqual([
		{ sectionId: "experience", itemId: entry.id, roleId: "probe-role", headerPage: 1, bulletPage: 2 },
	]);
	expect(pageBreaks.pass).toBe(false);
}, 60_000);
