import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import { measureResume } from "@reactive-resume/pdf/measure";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { measureRenderedResume } from "./measure";
import { extractPdf, readRenderedPages } from "./pdf-analysis";

// The sample's picture points at a web path that doesn't exist in Node; hide it so renders stay quiet.
const sample = (): ResumeData => {
	const data = structuredClone(sampleResumeData);
	data.picture.hidden = true;
	return data;
};

const failing = (result: Awaited<ReturnType<typeof measureRenderedResume>>) =>
	Object.entries(result.measure.checks).flatMap(([name, check]) => (check.pass ? [] : [name]));

describe("measureRenderedResume", () => {
	it("passes every check on the sample at its own length but the last page fill, and all of them with no fill rule", async () => {
		const { pageCount } = (await measureRenderedResume({ data: sample(), targetPages: 1 })).measure.checks.length;
		const result = await measureRenderedResume({ data: sample(), targetPages: pageCount });
		expect(failing(result)).toEqual(["length"]);
		expect(result.measure.checks.length).toMatchObject({ pageCount, targetPages: pageCount, minLastPageFill: 0.85 });
		expect(result.measure.checks.length.lastPageFill).toBeLessThan(0.85);
		expect(result.measure.checks.contact.fields.map(({ field, found }) => ({ field, found }))).toEqual([
			{ field: "email", found: true },
			{ field: "phone", found: true },
		]);

		const unruled = await measureRenderedResume({ data: sample(), targetPages: pageCount, minLastPageFill: 0 });
		expect(unruled.measure.pass).toBe(true);
		// The bytes measured are the bytes returned: reading them doesn't take them away.
		expect(unruled.pdf.subarray(0, 5)).toEqual(new TextEncoder().encode("%PDF-"));
		expect(unruled.sha256).toBe(createHash("sha256").update(unruled.pdf).digest("hex"));
		expect(unruled.pageText).toHaveLength(pageCount);
		expect(unruled.pageText[0]).toContain("David Kowalski");
	}, 60_000);

	it("fails exactly the length, bold bullet and link checks for a bold bullet, a third page and a missing link", async () => {
		const data = sample();
		const [entry, ...entries] = data.sections.experience.items;
		const [profile, ...profiles] = data.sections.profiles.items;
		if (!entry || !profile) throw new Error("The sample has an experience entry and a profile");
		data.sections.experience.items = [
			{ ...entry, description: entry.description.replace("<li><p>Lead", "<li><p><strong>Lead</strong>") },
			...entries,
		];
		// Without a protocol the URL can't be a link, so the PDF prints the label alone.
		data.sections.profiles.items = [
			{ ...profile, website: { ...profile.website, url: "github.com/dkowalski-dev" } },
			...profiles,
		];

		const result = await measureRenderedResume({ data, targetPages: 2, minLastPageFill: 0 });
		expect(failing(result)).toEqual(["length", "boldBullets", "links"]);
		const { length, boldBullets, links } = result.measure.checks;
		expect(length).toMatchObject({ pageCount: 3, targetPages: 2 });
		expect(length.fills).toHaveLength(3);
		expect(boldBullets.items).toEqual([
			{ sectionId: "experience", itemId: entry.id, roleId: null, text: expect.stringMatching(/^Lead gameplay/) },
		]);
		expect(links.missing).toEqual([{ sectionId: "profiles", itemId: profile.id, url: "github.com/dkowalski-dev" }]);
	}, 60_000);
});

describe("measureRenderedResume on real templates", () => {
	it("finds an email wrapped in a narrow sidebar on page 1", async () => {
		const data = sample();
		data.basics.email = "alexandra.longername.example@example-mail.com";
		const result = await measureRenderedResume({ data, template: "glalie", targetPages: 3, minLastPageFill: 0 });
		expect(result.measure.checks.contact).toMatchObject({ pass: true });
		expect(result.measure.checks.contact.fields.map(({ field, found }) => ({ field, found }))).toEqual([
			{ field: "email", found: true },
			{ field: "phone", found: true },
		]);
	}, 60_000);

	it("checks the summary Leafish prints in its header even when the layout doesn't place it", async () => {
		const data = sample();
		data.summary.content = "<ul><li><p><strong>Header summary bullet</strong></p></li></ul>";
		data.metadata.layout.pages = data.metadata.layout.pages.map((page) => ({
			...page,
			main: page.main.filter((id) => id !== "summary"),
			sidebar: page.sidebar.filter((id) => id !== "summary"),
		}));
		const result = await measureRenderedResume({ data, template: "leafish", targetPages: 3, minLastPageFill: 0 });
		expect(result.pageText[0]).toContain("Header summary bullet");
		expect(result.measure.checks.boldBullets.items).toEqual([
			{ sectionId: "summary", itemId: null, roleId: null, text: "Header summary bullet" },
		]);
	}, 60_000);

	it("doesn't check a sidebar a full-width page leaves out", async () => {
		const data = sample();
		const [certification, ...certifications] = data.sections.certifications.items;
		if (!certification) throw new Error("The sample has a certification");
		data.sections.certifications.items = [
			{ ...certification, description: "<ul><li><b>Not printed</b></li></ul>" },
			...certifications,
		];
		data.metadata.layout.pages = data.metadata.layout.pages.map((page) =>
			page.sidebar.includes("certifications") ? { ...page, fullWidth: true } : page,
		);
		const result = await measureRenderedResume({ data, targetPages: 3, minLastPageFill: 0 });
		expect(result.pageText.join("\n")).not.toContain("Not printed");
		expect(result.measure.checks.boldBullets).toEqual({ pass: true, items: [] });
	}, 60_000);
});

/** A one-page PDF drawing `text` in one run with tiny Helvetica, so it stays on the page (WinAnsi: 0x97 is the em dash). */
const onePagePdf = (text: string) => pdfWithContent(`BT /F1 0.4 Tf 10 700 Td (${text}) Tj ET`);

/** A one-page PDF whose page draws `stream` with Helvetica as /F1. */
function pdfWithContent(stream: string) {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
	return new Uint8Array(Buffer.from(pdf, "latin1"));
}

describe("Unread text never passes", () => {
	it("doesn't pass when pages go unread: a 31-page PDF with an em dash on page 31", async () => {
		const data = sample();
		data.basics.website.url = "";
		const [template] = data.customSections;
		if (!template) throw new Error("The sample has a custom section");
		data.customSections = Array.from({ length: 31 }, (_, index) => ({
			...template,
			id: `proof-${index + 1}`,
			title: `Proof Heading ${index + 1}`,
			type: "summary" as const,
			items: [
				{
					id: `proof-item-${index + 1}`,
					hidden: false,
					content: index === 30 ? "<p>Final \u2014 page</p>" : `<p>Body ${index + 1}</p>`,
				},
			],
		})) as never;
		data.metadata.layout.pages = data.customSections.map((section) => ({
			fullWidth: true,
			main: [section.id],
			sidebar: [],
		}));

		const result = await measureRenderedResume({ data, targetPages: 31, minLastPageFill: 0 });
		expect(result.measure.checks.length.pageCount).toBe(31);
		expect(result.truncated).toBe(true);
		expect(result.pageText).toHaveLength(30);
		// The PDF's page 31 went unread; the renderer's own lines still show its dash.
		expect(result.measure.checks.emDash).toEqual({
			pass: false,
			lines: [{ page: 31, text: "Final \u2014 page" }],
			unreadPages: [31],
		});
		expect(result.measure.checks.links).toEqual({ pass: false, missing: [], unreadPages: [31] });
		expect(result.measure.checks.contact).toMatchObject({ pass: false, unreadPages: [31] });
		expect(result.measure.checks.contact.fields.every((field) => field.found)).toBe(true);
		expect(failing(result)).toEqual(["contact", "links", "emDash"]);
		expect(result.measure.pass).toBe(false);
	}, 120_000);

	it("finds an em dash past the reader's 100,000-character budget, on a page within its page cap", async () => {
		const data = sample();
		data.basics.website.url = "";
		const paragraph = "Ordinary experience text that fills the page with plain words. ".repeat(20);
		data.summary.content = `${Array.from({ length: 90 }, () => `<p>${paragraph}</p>`).join("")}<p>Final \u2014 page</p>`;
		data.metadata.layout.pages = [{ fullWidth: true, main: ["summary"], sidebar: [] }];

		const result = await measureRenderedResume({ data, targetPages: 1, minLastPageFill: 0 });
		const pageCount = result.measure.checks.length.pageCount;
		expect(pageCount).toBeLessThanOrEqual(30);
		expect(result.truncated).toBe(false);
		expect(result.pageText.join("").length).toBeGreaterThan(100_000);
		// The reader's capped lines lost the dash; the uncapped text the checks read has it.
		const read = await readRenderedPages(result.pdf);
		expect(read.pages.some((page) => page.lines.some((line) => line.includes("\u2014")))).toBe(false);
		expect(result.measure.checks.emDash).toEqual({
			pass: false,
			lines: [{ page: pageCount, text: "Final \u2014 page" }],
			unreadPages: [],
		});
	}, 120_000);

	it("finds an em dash in a line the reader cut at its line length cap", async () => {
		const read = await readRenderedPages(onePagePdf(`${"x".repeat(1_200)} Lead \x97 Platform`));
		const [page] = read.pages;
		expect(page?.lines.join("")).not.toContain("\u2014");
		expect(page?.text).toContain("Lead \u2014 Platform");
		const { emDash } = measureResume({
			data: sample(),
			layout: { pages: [] },
			pageMap: { pages: [{ width: 612, height: 792 }], nodes: [] },
			pages: read.pages,
			targetPages: 1,
			minLastPageFill: 0,
		}).checks;
		expect(emDash.pass).toBe(false);
		expect(emDash.lines[0]?.text).toMatch(/Lead \u2014 Platform$/);
	});

	it("produces no measure when the reader stops at its timeout or the caller's signal", async () => {
		await expect(readRenderedPages(onePagePdf("Plain"), AbortSignal.abort())).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			measureRenderedResume({ data: sample(), targetPages: 3, signal: AbortSignal.abort() }),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "The rendered PDF could not be read back to measure it.",
		});
	}, 60_000);

	it("refuses a page pdf.js could only read by recovering from an error in its content, and leaves uploads' recovery alone", async () => {
		// Text, then a broken drawing (a missing image), then a line with an em dash.
		const broken = pdfWithContent(
			"BT /F1 12 Tf 50 700 Td (Opening line) Tj ET /Missing Do BT /F1 12 Tf 50 650 Td (Final \x97 page) Tj ET",
		);
		await expect(readRenderedPages(broken)).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// The ATS checker and the importer read other people's files: pdf.js still recovers there.
		const raw = await extractPdf(new File([broken], "upload.pdf"), undefined, 0);
		expect(raw.pages[0]?.items.map((item) => item.str).join(" ")).toContain("Final \u2014 page");
	});

	it("still finds a dash the renderer drew when pdf.js drops the rest of a page without an error", async () => {
		// An unterminated string: pdf.js reads "Opening line" and silently loses everything after it, strict or not.
		const cut = pdfWithContent(
			"BT /F1 12 Tf 50 700 Td (Opening line) Tj ET BT /F1 12 Tf 50 680 Td (Middle Tj ET BT /F1 12 Tf 50 650 Td (Final \x97 page) Tj ET",
		);
		const read = await readRenderedPages(cut);
		expect(read.pages[0]?.text).not.toContain("Final");
		// The renderer's layout of that page has every line it drew.
		const drawn = (y: number, textContent: string) => ({
			x: 50,
			y,
			width: 200,
			height: 12,
			kind: "Text",
			nodeType: "TextLine",
			textContent,
			style: {},
			children: [],
		});
		const layout = {
			pages: [{ width: 612, height: 792, elements: [drawn(80, "Opening line"), drawn(130, "Final \u2014 page")] }],
		} as never;
		const { emDash } = measureResume({
			data: sample(),
			layout,
			pageMap: { pages: [{ width: 612, height: 792 }], nodes: [] },
			pages: read.pages,
			targetPages: 1,
			minLastPageFill: 0,
		}).checks;
		expect(emDash).toEqual({ pass: false, lines: [{ page: 1, text: "Final \u2014 page" }], unreadPages: [] });
	});

	it("produces no measure for a PDF over the reader's byte cap", async () => {
		const large = new Uint8Array(25_000_001);
		large.set(onePagePdf("Plain"));
		await expect(readRenderedPages(large)).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("readRenderedPages", () => {
	it("reads each page's lines and links, and rejects bytes that aren't a PDF", async () => {
		const { pdf } = await measureRenderedResume({ data: sample(), targetPages: 3 });
		const read = await readRenderedPages(pdf);
		expect(read.truncated).toBe(false);
		expect(read.pages).toHaveLength(read.pageCount);
		expect(read.pages[0]?.lines.join("\n")).toContain("david.kowalski@email.com");
		expect(read.pages[0]?.links).toEqual(
			expect.arrayContaining(["https://github.com/dkowalski-dev", "https://linkedin.com/in/davidkowalski"]),
		);
		await expect(readRenderedPages(new TextEncoder().encode("not a PDF"))).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	}, 60_000);
});
