import type { MeasureResumeInput, RenderedPageText } from "./measure";
import type { PageMap } from "./page-map";
import type { ElementInfo, LayoutInfo } from "@formepdf/core";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { describe, expect, it } from "vite-plus/test";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { LIST_ROLE } from "./forme/to-forme";
import { DEFAULT_MIN_LAST_PAGE_FILL, measureResume } from "./measure";

const MAIN = "page-1/region-main";
const EXPERIENCE = `${MAIN}/section-experience`;
const ENTRY = `${EXPERIENCE}/section-items/item-entry-1`;
const ROLE = `${ENTRY}/item-role-1`;
const EDUCATION = `${MAIN}/section-education`;

/** A Text line drawn inside `key`; `column` marks list markers and content (see `LIST_ROLE`). */
const text = (y: number, key: string, column = 1) =>
	({
		x: 40,
		y,
		width: 400,
		height: 15,
		kind: "View",
		style: {},
		sourceLocation: { file: `rr-in:${key}`, line: 1, column },
		children: [{ x: 40, y, width: 400, height: 15, kind: "Text", style: {}, children: [] }],
	}) as unknown as ElementInfo;

const page = (...elements: ElementInfo[]) => ({ width: 600, height: 800, elements });
const layoutOf = (...pages: ElementInfo[][]) =>
	({ pages: pages.map((elements) => page(...elements)) }) as unknown as LayoutInfo;
const pageMapOf = (...bottoms: (number | undefined)[]): PageMap => ({
	pages: bottoms.map((bottom) => ({
		width: 600,
		height: 800,
		...(bottom === undefined ? {} : { contentBounds: { top: 20, bottom } }),
	})),
	nodes: [],
});

/** What the sample's first page says, with its contact line and every link it should carry. */
const samplePages = (): RenderedPageText[] => [
	{
		lines: ["David Kowalski", "david.kowalski@email.com +1 (555) 291-4756 Seattle, WA davidkowalski.games"],
		links: [
			"https://davidkowalski.games/",
			"https://github.com/dkowalski-dev",
			"https://linkedin.com/in/davidkowalski",
		],
	},
];

const measure = (input: Partial<MeasureResumeInput> = {}) =>
	measureResume({
		data: sampleResumeData,
		layout: layoutOf([]),
		pageMap: pageMapOf(760),
		pages: samplePages(),
		targetPages: 1,
		minLastPageFill: DEFAULT_MIN_LAST_PAGE_FILL,
		...input,
	});

const withExperienceDescription = (description: string, patch: Record<string, unknown> = {}): ResumeData => {
	const data = structuredClone(sampleResumeData);
	const [first, ...rest] = data.sections.experience.items;
	if (!first) throw new Error("The sample has an experience entry");
	data.sections.experience.items = [{ ...first, description, ...patch }, ...rest];
	return data;
};

describe("measureResume", () => {
	it("passes every check on a full single page with its contact line and links", () => {
		const result = measure();
		expect(result.pass).toBe(true);
		expect(result.checks.length).toMatchObject({ pass: true, pageCount: 1, fills: [0.95] });
	});

	it("fails the length check one page over the target and reports each page's fill", () => {
		const result = measure({ pageMap: pageMapOf(780, 760, 400), targetPages: 2, minLastPageFill: 0 });
		expect(result.pass).toBe(false);
		expect(result.checks.length).toEqual({
			pass: false,
			pageCount: 3,
			targetPages: 2,
			minLastPageFill: 0,
			lastPageFill: 0.5,
			fills: [0.975, 0.95, 0.5],
		});
		const { length: _length, ...others } = result.checks;
		expect(Object.values(others).every((check) => check.pass)).toBe(true);
	});

	it("fails the length check when the last page is less full than the rule, and a page without text is empty", () => {
		expect(measure({ pageMap: pageMapOf(780, 600), targetPages: 2 }).checks.length).toMatchObject({
			pass: false,
			lastPageFill: 0.75,
		});
		expect(measure({ pageMap: pageMapOf(780, 600), targetPages: 2, minLastPageFill: 0.75 }).checks.length.pass).toBe(
			true,
		);
		expect(
			measure({ pageMap: pageMapOf(780, undefined), targetPages: 2, minLastPageFill: 0 }).checks.length,
		).toMatchObject({ pass: true, fills: [0.975, 0] });
	});

	it("names an entry whose header sits at the foot of a page and its first bullet on the next", () => {
		const layout = layoutOf(
			[text(30, EXPERIENCE), text(760, `${ENTRY}/item-header`), text(775, ENTRY, LIST_ROLE.marker)],
			[text(20, ENTRY, LIST_ROLE.content), text(35, ENTRY, LIST_ROLE.content)],
		);
		const { pageBreaks } = measure({ layout }).checks;
		expect(pageBreaks.pass).toBe(false);
		// The marker left on page 1 isn't a body line: the bullet's text starts on page 2.
		expect(pageBreaks.entries).toEqual([{ sectionId: "experience", itemId: "entry-1", headerPage: 1, bodyPage: 2 }]);
		expect(pageBreaks.roles).toEqual([]);
		expect(pageBreaks.headings).toEqual([]);
	});

	it("names a section heading left last on a page", () => {
		const layout = layoutOf(
			[text(30, EXPERIENCE), text(50, `${ENTRY}/item-header`), text(65, ENTRY), text(780, EDUCATION)],
			[
				text(20, `${EDUCATION}/section-items/item-school/item-header`),
				text(35, `${EDUCATION}/section-items/item-school`),
			],
		);
		const { pageBreaks } = measure({ layout }).checks;
		expect(pageBreaks.headings).toEqual([{ sectionId: "education", page: 1, bodyPage: 2 }]);
		expect(pageBreaks.entries).toEqual([]);
		expect(pageBreaks.pass).toBe(false);
	});

	it("names a role whose title line is cut from its first bullet, and not one that runs on with its bullets", () => {
		const second = `${ENTRY}/item-role-2`;
		const layout = layoutOf(
			[
				text(30, EXPERIENCE),
				text(50, `${ENTRY}/item-header`),
				text(65, `${second}/item-header`),
				text(80, second, LIST_ROLE.content),
				text(760, `${ROLE}/item-header`),
			],
			[text(20, second, LIST_ROLE.content), text(35, ROLE, LIST_ROLE.content)],
		);
		const { pageBreaks } = measure({ layout }).checks;
		expect(pageBreaks.roles).toEqual([
			{ sectionId: "experience", itemId: "entry-1", roleId: "role-1", headerPage: 1, bodyPage: 2 },
		]);
		// The entry's own header has its first role on the same page; roles landing on two pages is allowed.
		expect(pageBreaks.entries).toEqual([]);
		expect(pageBreaks.pass).toBe(false);
	});

	it("passes page breaks when every header keeps its first line, and skips boxes Forme couldn't place", () => {
		const unplaced = text(Number.MAX_VALUE, ENTRY);
		const layout = layoutOf(
			[text(30, EXPERIENCE), text(50, `${ENTRY}/item-header`), unplaced],
			[text(20, ENTRY, LIST_ROLE.content)],
		);
		expect(measure({ layout }).checks.pageBreaks.entries).toHaveLength(1);
		const kept = layoutOf([text(30, EXPERIENCE), text(50, `${ENTRY}/item-header`), text(65, ENTRY)], [text(20, ENTRY)]);
		expect(measure({ layout: kept }).checks.pageBreaks).toEqual({ pass: true, entries: [], roles: [], headings: [] });
	});

	it("names the item whose bullet holds <strong>", () => {
		const data = withExperienceDescription(
			"<ul><li><p>Shipped the <strong>combat system</strong></p></li><li><p>Plain bullet</p></li></ul>",
		);
		const entry = data.sections.experience.items[0];
		const { boldBullets } = measure({ data }).checks;
		expect(boldBullets).toEqual({
			pass: false,
			items: [{ sectionId: "experience", itemId: entry?.id, roleId: null, text: "Shipped the combat system" }],
		});
	});

	it("finds <b> in a role's bullets and the summary's, and skips bold paragraphs, hidden items and nested lists' owners", () => {
		const data = withExperienceDescription("<p><strong>Bold paragraph, not a bullet</strong></p>", {
			roles: [
				{
					id: "role-1",
					position: "Lead",
					period: "2023",
					description: "<ul><li>Outer<ul><li>Inner <b>bold</b></li></ul></li></ul>",
				},
			],
		});
		data.summary = { ...data.summary, content: "<ul><li><strong>Summary bullet</strong></li></ul>" };
		const hidden = data.sections.experience.items[1];
		if (hidden)
			data.sections.experience.items[1] = { ...hidden, hidden: true, description: "<ul><li><b>Hidden</b></li></ul>" };
		const entry = data.sections.experience.items[0];
		expect(measure({ data }).checks.boldBullets.items).toEqual([
			{ sectionId: "summary", itemId: null, roleId: null, text: "Summary bullet" },
			{ sectionId: "experience", itemId: entry?.id, roleId: "role-1", text: "Inner bold" },
		]);
	});

	it("passes the sample's bold summary paragraph", () => {
		expect(sampleResumeData.summary.content).toContain("<strong>");
		expect(measure().checks.boldBullets).toEqual({ pass: true, items: [] });
	});

	it("fails the contact check when the phone isn't on page 1, and skips fields the resume leaves empty", () => {
		const pages = [{ lines: ["david.kowalski@email.com"], links: samplePages()[0]?.links ?? [] }];
		expect(measure({ pages }).checks.contact).toEqual({
			pass: false,
			fields: [
				{ field: "email", value: "david.kowalski@email.com", found: true },
				{ field: "phone", value: "+1 (555) 291-4756", found: false },
			],
		});
		const data = structuredClone(sampleResumeData);
		data.basics.phone = "";
		expect(measure({ data, pages }).checks.contact.pass).toBe(true);
		// Line breaks inside a value don't hide it.
		const wrapped = [{ lines: ["david.kowalski@", "email.com +1 (555)", "291-4756"], links: pages[0]?.links ?? [] }];
		expect(measure({ pages: wrapped }).checks.contact.pass).toBe(true);
	});

	it("names each website and visible profile URL that isn't a link in the PDF", () => {
		const pages = [{ lines: samplePages()[0]?.lines ?? [], links: ["https://davidkowalski.games/"] }];
		const profiles = sampleResumeData.sections.profiles.items;
		expect(measure({ pages }).checks.links).toEqual({
			pass: false,
			missing: profiles.map((item) => ({ sectionId: "profiles", itemId: item.id, url: item.website.url })),
		});
		const data = structuredClone(sampleResumeData);
		data.sections.profiles.hidden = true;
		expect(measure({ data, pages }).checks.links).toEqual({ pass: true, missing: [] });
	});

	it("reports each line with an em dash", () => {
		const pages = [...samplePages(), { lines: ["Plain line", "Lead \u2014 Platform"], links: [] }];
		expect(measure({ pages }).checks.emDash).toEqual({
			pass: false,
			lines: [{ page: 2, text: "Lead \u2014 Platform" }],
		});
	});
});
