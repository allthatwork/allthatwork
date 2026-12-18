import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { measureRenderedResume } from "./measure";
import { readRenderedPages } from "./pdf-analysis";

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

describe("measureRenderedResume past the reader's page cap", () => {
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
		expect(result.measure.checks.emDash).toEqual({ pass: false, lines: [], unreadPages: [31] });
		expect(result.measure.checks.links.unreadPages).toEqual([31]);
		expect(failing(result)).toEqual(["emDash"]);
		expect(result.measure.pass).toBe(false);
	}, 120_000);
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
