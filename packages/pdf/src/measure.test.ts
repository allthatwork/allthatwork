import type { MeasureResumeInput, RenderedPageText } from "./measure";
import type { PageMap } from "./page-map";
import type { ElementInfo, LayoutInfo } from "@formepdf/core";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { describe, expect, it } from "vite-plus/test";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { LIST_ROLE } from "./forme/to-forme";
import { DEFAULT_MIN_LAST_PAGE_FILL, measureResume, renderedLists } from "./measure";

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

it("joins wrapped content by list index across pages and keeps each role separate", () => {
	const line = (key: string, index: number, value: string, column: number = LIST_ROLE.content) => {
		const box = text(20, key, column);
		return {
			...box,
			sourceLocation: { file: `rr-in:${key}`, line: index, column },
			children: box.children.map((child) => ({ ...child, textContent: value })),
		};
	};
	const layout = layoutOf(
		[line(ENTRY, 1, "Repeated"), line(ROLE, 2, "•", LIST_ROLE.marker), line(ROLE, 2, "Wrapped ")],
		[line(ROLE, 2, "line"), line(ROLE, 3, "Repeated"), line(ROLE, 4, "Repeated")],
	);
	expect(renderedLists(layout)).toEqual([
		{ sectionId: "experience", itemId: "entry-1", roleId: null, bullets: ["Repeated"] },
		{ sectionId: "experience", itemId: "entry-1", roleId: "role-1", bullets: ["Wrapped line", "Repeated", "Repeated"] },
	]);
});

const pageMapOf = (...bottoms: (number | undefined)[]): PageMap => ({
	pages: bottoms.map((bottom) => ({
		width: 600,
		height: 800,
		...(bottom === undefined ? {} : { contentBounds: { top: 20, bottom } }),
	})),
	nodes: [],
});

const itemKey = (sectionId: string, itemId: string, region = "main") =>
	`page-1/region-${region}/section-${sectionId}/section-items/item-${itemId}`;
/** A one-page layout that prints a line inside each key, the way the render tags what it draws. */
const printed = (...keys: string[]) => layoutOf(keys.map((key, index) => text(20 + index * 15, key)));
/** What the sample prints with its default layout: the summary, the profiles and the experience entries, among others. */
const samplePrinted = (data: ResumeData = sampleResumeData, ...extra: string[]) =>
	printed(
		`${MAIN}/section-summary/section-items/item-content`,
		...data.sections.profiles.items.map((item) => itemKey("profiles", item.id, "sidebar")),
		...data.sections.experience.items.map((item) => itemKey("experience", item.id)),
		...extra,
	);

/** A page as the reader gives it: its lines and, unless given, the same text uncapped. */
const pageOf = (lines: string[], links: string[] = [], text = lines.join("\n")): RenderedPageText => ({
	lines,
	links,
	text,
});

const SAMPLE_LINKS = [
	"https://davidkowalski.games/",
	"https://github.com/dkowalski-dev",
	"https://linkedin.com/in/davidkowalski",
];

/** What the sample's first page says, with its contact line and every link it should carry. */
const samplePages = (): RenderedPageText[] => [
	pageOf(
		["David Kowalski", "david.kowalski@email.com +1 (555) 291-4756 Seattle, WA davidkowalski.games"],
		SAMPLE_LINKS,
	),
];

const measure = (input: Partial<MeasureResumeInput> = {}) =>
	measureResume({
		data: sampleResumeData,
		layout: samplePrinted(input.data),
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
		const pages = [...samplePages(), pageOf(["Page 2"]), pageOf(["Page 3"])];
		const result = measure({ pageMap: pageMapOf(780, 760, 400), pages, targetPages: 2, minLastPageFill: 0 });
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
			{ sectionId: "experience", itemId: "entry-1", roleId: "role-1", headerPage: 1, bulletPage: 2 },
		]);
		// The entry's own header has its first role on the same page; roles landing on two pages is allowed.
		expect(pageBreaks.entries).toEqual([]);
		expect(pageBreaks.pass).toBe(false);
	});

	it("checks a role against its first bullet, past an introductory paragraph, and leaves a role without bullets alone", () => {
		const role = (id: string) => `${ENTRY}/item-${id}`;
		const PAGE_1 = [text(30, EXPERIENCE), text(50, `${ENTRY}/item-header`)];
		const layout = layoutOf(
			[
				...PAGE_1,
				// Title and intro on page 1, first bullet on page 2: cut.
				text(100, `${role("intro-then-bullet")}/item-header`),
				text(115, role("intro-then-bullet")),
				// Title on page 1, intro and first bullet on page 2: cut.
				text(200, `${role("intro-moved")}/item-header`),
				// Title, intro and first bullet on page 1, more bullets on page 2: kept.
				text(300, `${role("kept")}/item-header`),
				text(315, role("kept")),
				text(330, role("kept"), LIST_ROLE.content),
				// No bullets at all, the paragraph on page 2: no first bullet to be cut from.
				text(400, `${role("no-bullets")}/item-header`),
				// No bullets, the paragraph running on across the break: same.
				text(500, `${role("long-paragraph")}/item-header`),
				text(515, role("long-paragraph")),
				// A bullet's marker left on page 1 isn't the bullet: its text is on page 2.
				text(760, `${role("marker-left")}/item-header`),
				text(775, role("marker-left"), LIST_ROLE.marker),
			],
			[
				text(20, role("intro-then-bullet"), LIST_ROLE.content),
				text(35, role("intro-moved")),
				text(50, role("intro-moved"), LIST_ROLE.content),
				text(65, role("kept"), LIST_ROLE.content),
				text(80, role("no-bullets")),
				text(95, role("long-paragraph")),
				text(110, role("marker-left"), LIST_ROLE.content),
			],
		);
		const cut = (roleId: string) => ({
			sectionId: "experience",
			itemId: "entry-1",
			roleId,
			headerPage: 1,
			bulletPage: 2,
		});
		expect(measure({ layout }).checks.pageBreaks.roles).toEqual([
			cut("intro-then-bullet"),
			cut("intro-moved"),
			cut("marker-left"),
		]);
	});

	it("checks an entry against its first body line, an introductory paragraph or a bullet", () => {
		const entry = (id: string) => `${EXPERIENCE}/section-items/item-${id}`;
		const layout = layoutOf(
			[
				text(30, EXPERIENCE),
				// Header and intro on page 1, bullets on page 2: the first body line stays with the header.
				text(100, `${entry("intro-kept")}/item-header`),
				text(115, entry("intro-kept")),
				// Header on page 1, intro on page 2: cut.
				text(200, `${entry("intro-moved")}/item-header`),
				// Header on page 1, no bullets, the paragraph on page 2: cut.
				text(300, `${entry("paragraph-only")}/item-header`),
				// Header on page 1, its first role's title on page 2: cut.
				text(400, `${entry("roles")}/item-header`),
			],
			[
				text(20, entry("intro-kept"), LIST_ROLE.content),
				text(35, entry("intro-moved")),
				text(50, entry("paragraph-only")),
				text(65, `${entry("roles")}/item-role-1/item-header`),
				text(80, `${entry("roles")}/item-role-1`, LIST_ROLE.content),
			],
		);
		const cut = (itemId: string) => ({ sectionId: "experience", itemId, headerPage: 1, bodyPage: 2 });
		const { pageBreaks } = measure({ layout }).checks;
		expect(pageBreaks.entries).toEqual([cut("intro-moved"), cut("paragraph-only"), cut("roles")]);
		expect(pageBreaks.roles).toEqual([]);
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

	it("finds <b> in a role's bullets and the summary's, and skips bold paragraphs, unprinted items and nested lists' owners", () => {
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
		const [entry] = data.sections.experience.items;
		if (!entry) throw new Error("The sample has an experience entry");
		data.sections.experience.items.push({
			...entry,
			id: "entry-2",
			roles: [],
			description: "<ul><li><b>Not printed</b></li></ul>",
		});
		// Only the first entry and its role are printed: the second entry's bold bullet isn't in the PDF.
		const layout = printed(
			`${MAIN}/section-summary/section-items/item-content`,
			`${itemKey("experience", entry.id)}/item-role-1`,
		);
		expect(measure({ data, layout }).checks.boldBullets.items).toEqual([
			{ sectionId: "summary", itemId: null, roleId: null, text: "Summary bullet" },
			{ sectionId: "experience", itemId: entry.id, roleId: "role-1", text: "Inner bold" },
		]);
	});

	it("checks what the render printed: not a sidebar a full-width page drops, but a summary drawn in the header and a custom summary's items", () => {
		const data = structuredClone(sampleResumeData);
		const [certification] = data.sections.certifications.items;
		if (!certification) throw new Error("The sample has a certification");
		data.sections.certifications.items[0] = { ...certification, description: "<ul><li><b>Not printed</b></li></ul>" };
		data.summary = { ...data.summary, content: "<ul><li><b>Header summary</b></li></ul>" };
		data.metadata.layout.pages = data.metadata.layout.pages.map((page) => ({
			...page,
			main: page.main.filter((id) => id !== "summary"),
		}));
		data.customSections = [
			{
				...data.sections.certifications,
				id: "custom-1",
				title: "Highlights",
				type: "summary",
				items: [{ id: "note-1", hidden: false, content: "<ul><li><strong>Custom bullet</strong></li></ul>" }],
			} as never,
		];
		// The certification sits in a sidebar the page doesn't print; the summary is in the header (as Leafish draws it).
		const layout = printed(
			"page-1/region-header/header/section-summary/section-items/item-content",
			itemKey("custom-1", "note-1"),
		);
		expect(measure({ data, layout }).checks.boldBullets.items).toEqual([
			{ sectionId: "summary", itemId: null, roleId: null, text: "Header summary" },
			{ sectionId: "custom-1", itemId: "note-1", roleId: null, text: "Custom bullet" },
		]);
	});

	it("passes the sample's bold summary paragraph", () => {
		expect(sampleResumeData.summary.content).toContain("<strong>");
		expect(measure().checks.boldBullets).toEqual({ pass: true, items: [] });
	});

	it("fails the contact check when the phone isn't on page 1, and skips fields the resume leaves empty", () => {
		const pages = [pageOf(["david.kowalski@email.com"], SAMPLE_LINKS)];
		expect(measure({ pages }).checks.contact).toEqual({
			pass: false,
			fields: [
				{ field: "email", value: "david.kowalski@email.com", found: true },
				{ field: "phone", value: "+1 (555) 291-4756", found: false },
			],
			unreadPages: [],
		});
		const data = structuredClone(sampleResumeData);
		data.basics.phone = "";
		expect(measure({ data, pages }).checks.contact.pass).toBe(true);
		// Line breaks inside a value don't hide it.
		const wrapped = [pageOf(["david.kowalski@", "email.com +1 (555)", "291-4756"], SAMPLE_LINKS)];
		expect(measure({ pages: wrapped }).checks.contact.pass).toBe(true);
		// Nor does the main column's line landing between a sidebar value's halves: drawing order keeps it whole.
		const lines = ["david.kowalski@", "functional teams including designers", "email.com", "+1 (555) 291-4756"];
		const drawn = "David Kowalski\ndavid.kowalski@\nemail.com\n+1 (555) 291-4756\nfunctional teams including designers";
		expect(measure({ pages: [pageOf(lines, SAMPLE_LINKS, drawn)] }).checks.contact.pass).toBe(true);
		expect(measure({ pages: [pageOf(lines, SAMPLE_LINKS)] }).checks.contact.pass).toBe(false);
	});

	it("names each website and printed profile URL that isn't a link in the PDF", () => {
		const pages = [pageOf(samplePages()[0]?.lines.slice() ?? [], ["https://davidkowalski.games/"])];
		const profiles = sampleResumeData.sections.profiles.items;
		expect(measure({ pages }).checks.links).toEqual({
			pass: false,
			missing: profiles.map((item) => ({ sectionId: "profiles", itemId: item.id, url: item.website.url })),
			unreadPages: [],
		});
		// Profiles the render didn't print (a full-width page drops its sidebar) aren't links it owes.
		const layout = printed(itemKey("experience", "entry-1"));
		expect(measure({ layout, pages }).checks.links).toEqual({ pass: true, missing: [], unreadPages: [] });
	});

	it("checks the links of a custom profiles section too", () => {
		const data = structuredClone(sampleResumeData);
		const [profile] = data.sections.profiles.items;
		if (!profile) throw new Error("The sample has a profile");
		data.customSections = [
			{
				...data.sections.profiles,
				id: "custom-profiles",
				title: "Elsewhere",
				type: "profiles",
				items: [{ ...profile, id: "elsewhere-1", website: { ...profile.website, url: "linkedin.com/in/x" } }],
			} as never,
		];
		const layout = samplePrinted(data, itemKey("custom-profiles", "elsewhere-1"));
		expect(measure({ data, layout }).checks.links).toEqual({
			pass: false,
			missing: [{ sectionId: "custom-profiles", itemId: "elsewhere-1", url: "linkedin.com/in/x" }],
			unreadPages: [],
		});
	});

	it("reports each line with an em dash", () => {
		const pages = [...samplePages(), pageOf(["Plain line", "Lead \u2014 Platform"])];
		expect(measure({ pages }).checks.emDash).toEqual({
			pass: false,
			lines: [{ page: 2, text: "Lead \u2014 Platform" }],
			unreadPages: [],
		});
	});

	it("doesn't pass a check that reads the PDF's text or links while pages went unread", () => {
		// Three pages rendered, the reader stopped after the first (its page cap).
		const pageMap = pageMapOf(780, 780, 780);
		const read = measure({ pageMap, targetPages: 3 });
		expect(read.checks.emDash).toEqual({ pass: false, lines: [], unreadPages: [2, 3] });
		// Every link was found and the contact line is on page 1, but the unread pages could hold what they look for.
		expect(read.checks.links).toEqual({ pass: false, missing: [], unreadPages: [2, 3] });
		expect(read.checks.contact).toMatchObject({ pass: false, unreadPages: [2, 3] });
		expect(read.checks.contact.fields.every((field) => field.found)).toBe(true);
		// Nothing read at all: each value is missing too.
		expect(measure({ pageMap, targetPages: 3, pages: [] }).checks.contact).toMatchObject({
			pass: false,
			fields: [
				{ field: "email", found: false },
				{ field: "phone", found: false },
			],
			unreadPages: [1, 2, 3],
		});
		// The checks that read the render, not the PDF's text, are unaffected.
		expect(read.checks.length.pass).toBe(true);
		expect(read.checks.pageBreaks.pass).toBe(true);
		expect(read.checks.boldBullets.pass).toBe(true);
		expect(read.pass).toBe(false);
		// Every page read: nothing is unread, and the same checks pass.
		const all = measure({ pageMap, targetPages: 3, pages: [...samplePages(), pageOf([]), pageOf([])] });
		expect(all.pass).toBe(true);
		expect(all.checks.emDash).toEqual({ pass: true, lines: [], unreadPages: [] });
	});

	it("reads the lines the renderer drew too, so a dash a reader dropped without an error still counts", () => {
		// The renderer drew a dashed line on page 2; the PDF's text for that page came back short.
		const line = (textContent: string, y: number) =>
			({
				...text(y, ENTRY),
				children: [{ ...text(y, ENTRY).children[0], nodeType: "TextLine", textContent }],
			}) as unknown as ElementInfo;
		const layout = layoutOf([line("David Kowalski", 20)], [line("Opening line", 20), line("Lead \u2014 Platform", 35)]);
		const pages = [...samplePages(), pageOf(["Opening line"])];
		expect(measure({ layout, pages, pageMap: pageMapOf(780, 780), targetPages: 2 }).checks.emDash).toEqual({
			pass: false,
			lines: [{ page: 2, text: "Lead \u2014 Platform" }],
			unreadPages: [],
		});
		// The same line in both the PDF's text and the layout is reported once.
		const both = [...samplePages(), pageOf(["Opening line", "Lead \u2014 Platform"])];
		expect(measure({ layout, pages: both, pageMap: pageMapOf(780, 780), targetPages: 2 }).checks.emDash.lines).toEqual([
			{ page: 2, text: "Lead \u2014 Platform" },
		]);
	});

	describe("with a line both in the PDF's text and drawn", () => {
		const lines = (read: string[], drawn: string[]) => {
			const elements = drawn.map((textContent, index) => {
				const element = text(20 + 15 * index, ENTRY);
				return { ...element, children: [{ ...element.children[0], nodeType: "TextLine", textContent }] };
			}) as unknown as ElementInfo[];
			const { emDash } = measure({ layout: layoutOf(elements), pages: [pageOf(read)], pageMap: pageMapOf(780) }).checks;
			return emDash.lines.map((line) => line.text);
		};

		it.each([
			["other spaces", ["Honours \u2014 top"], ["Honours\u00a0\u2014  top"], ["Honours \u2014 top"]],
			["what stands beside it", ["Uni \u2014 Campus Seattle, WA"], ["Uni \u2014 Campus"], ["Uni \u2014 Campus"]],
			[
				"another that starts the same",
				["Uni \u2014 Campus", "Uni \u2014 Campus North"],
				["Uni \u2014 Campus", "Uni \u2014 Campus North"],
				["Uni \u2014 Campus", "Uni \u2014 Campus North"],
			],
			[
				"a dash only the PDF's text has",
				["Uni \u2014 Campus Lead \u2014 Platform"],
				["Uni \u2014 Campus"],
				["Uni \u2014 Campus Lead \u2014 Platform", "Uni \u2014 Campus"],
			],
		])("names a dash once, by the line drawn: %s", (_, read, drawn, named) => {
			expect(lines(read, drawn)).toEqual(named);
		});

		it("never leaves a dash unnamed, nor names one line twice", () => {
			const some = ["A \u2014 B", "A\u00a0\u2014 B", "A  \u2014 B C", "C \u2014 D A \u2014 B", "Plain"];
			const upToTwo = [[], ...some.map((one) => [one]), ...some.flatMap((one) => some.map((two) => [one, two]))];
			const plain = (line: string) => line.replace(/\s+/g, " ");
			for (const read of upToTwo)
				for (const drawn of upToTwo) {
					const named = lines(read, drawn);
					expect(new Set(named).size).toBe(named.length);
					const longestFirst = named.toSorted((a, b) => b.length - a.length);
					for (const line of [...read, ...drawn])
						expect(longestFirst.reduce((rest, one) => rest.replaceAll(one, ""), plain(line))).not.toContain("\u2014");
				}
		});
	});

	it("reads the uncapped text, so a dash past a reader's line or character cap still counts", () => {
		// The reader cut the line short (as the ATS line builder does past its caps); the uncapped text has the dash.
		const long = `${"x".repeat(1_200)} Lead \u2014 Platform`;
		const pages = [...samplePages(), pageOf([long.slice(0, 1_000)], [], `Plain line\n${long}`)];
		const { emDash } = measure({ pages, pageMap: pageMapOf(780, 780), targetPages: 2 }).checks;
		expect(emDash).toEqual({ pass: false, lines: [{ page: 2, text: long }], unreadPages: [] });
		// Text past a document's character budget reaches the reader's lines as nothing at all.
		const budget = [...samplePages(), pageOf([], [], "Final \u2014 page")];
		expect(measure({ pages: budget, pageMap: pageMapOf(780, 780), targetPages: 2 }).checks.emDash.lines).toEqual([
			{ page: 2, text: "Final \u2014 page" },
		]);
	});
});
