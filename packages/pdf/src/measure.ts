import type { PageMap } from "./page-map";
import type { ElementInfo, LayoutInfo } from "@formepdf/core";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { parse } from "node-html-parser";
import { LIST_ROLE } from "./forme/to-forme";
import { decode, NODE_CONTENT_PREFIX, NODE_SOURCE_PREFIX, parseResumeNodeKey } from "./page-map";

/**
 * Measures a rendered resume the way a reviewer would look at the printed pages: how many pages and how full the last
 * one is, what a page break cuts off, bold bullets, the contact line, links and em dashes. Pure: it reads the render
 * (`renderResumeForChecks` in `server.tsx`) and the PDF's own text and links, and never renders or reads files.
 */

/** The last page must be at least this full unless the account sets its own rule. */
export const DEFAULT_MIN_LAST_PAGE_FILL = 0.85;

/** What the PDF says on one page: its text lines and the URLs of its links. */
export type RenderedPageText = {
	/** The page's lines in reading order, as a reader lays them out; a reader may cut them short (the ATS caps). */
	lines: readonly string[];
	links: readonly string[];
	/**
	 * Every character the page draws, uncapped, in drawing order, with a line break where a line ends. The text checks
	 * read this, so no cap on `lines` hides anything; a value wrapped in a narrow column stays in one piece here too.
	 */
	text: string;
};

export type MeasureResumeInput = {
	data: ResumeData;
	layout: LayoutInfo;
	pageMap: PageMap;
	/**
	 * One entry per PDF page, in order. A reader that stops early (its page cap) leaves the rest unread, and then no check
	 * that reads the PDF's text or links can pass.
	 */
	pages: readonly RenderedPageText[];
	targetPages: number;
	/** 0 to 1: the lowest content's bottom divided by the page height. */
	minLastPageFill: number;
};

/** Page numbers are 1-based, as a reader counts them. */
export type CutEntry = { sectionId: string; itemId: string; headerPage: number; bodyPage: number };
/** A role's title line and its first bullet (a list item's text, not an introductory paragraph) on different pages. */
export type CutRole = { sectionId: string; itemId: string; roleId: string; headerPage: number; bulletPage: number };
export type CutHeading = { sectionId: string; page: number; bodyPage: number };
export type BoldBullet = { sectionId: string; itemId: string | null; roleId: string | null; text: string };
export type ContactField = { field: "email" | "phone"; value: string; found: boolean };
export type MissingLink = { sectionId: string; itemId: string | null; url: string };
export type EmDashLine = { page: number; text: string };

export type ResumeMeasure = {
	pass: boolean;
	checks: {
		length: {
			pass: boolean;
			pageCount: number;
			targetPages: number;
			minLastPageFill: number;
			lastPageFill: number;
			/** Each page's fill, 0 to 1, in page order. */
			fills: number[];
		};
		pageBreaks: { pass: boolean; entries: CutEntry[]; roles: CutRole[]; headings: CutHeading[] };
		boldBullets: { pass: boolean; items: BoldBullet[] };
		/** Can't pass while a page went unread, like every check that reads the PDF's text. */
		contact: { pass: boolean; fields: ContactField[]; unreadPages: number[] };
		/** Can't pass while a page went unread; a URL missing from the pages read may sit on one. */
		links: { pass: boolean; missing: MissingLink[]; unreadPages: number[] };
		/**
		 * Reads the PDF's uncapped text and the lines the renderer drew. Can't pass while a page went unread: an em dash
		 * there would go unseen.
		 */
		emDash: { pass: boolean; lines: EmDashLine[]; unreadPages: number[] };
	};
};

// Forme leaves a box it failed to place at ±Number.MAX_VALUE.
const placed = (element: ElementInfo) => Math.abs(element.y) < 1e6 && Math.abs(element.height) < 1e6;

/** How full each page is: the lowest text's bottom (see `extractPageMap`) divided by the page height. */
function pageFills(pageMap: PageMap) {
	return pageMap.pages.map((page) =>
		page.height > 0 && page.contentBounds ? Math.min(1, Math.max(0, page.contentBounds.bottom / page.height)) : 0,
	);
}

type Source = NonNullable<ElementInfo["sourceLocation"]>;

/** Calls `visit` for every placed box with a page-map key (`rr-node:` or `rr-in:`), with the source it inherits. */
function forEachKeyed(
	layout: LayoutInfo,
	visit: (key: string, element: ElementInfo, source: Source, page: number) => void,
) {
	for (const [pageIndex, page] of layout.pages.entries()) {
		const walk = (element: ElementInfo, parentSource?: Source) => {
			const source = element.sourceLocation ?? parentSource;
			if (
				source &&
				placed(element) &&
				(source.file.startsWith(NODE_SOURCE_PREFIX) || source.file.startsWith(NODE_CONTENT_PREFIX))
			)
				visit(source.file.slice(source.file.indexOf(":") + 1), element, source, pageIndex);
			for (const child of element.children) walk(child, source);
		};
		for (const element of page.elements) walk(element);
	}
}

/** An entry's key, as `entryPaginationRepairs` in `forme/render.ts` finds it. */
const entryKey = (key: string) => key.match(/^(.+\/section-items\/item-[^/]+)/)?.[1];
/** A role's key: an item inside an entry (`semantic/tree.ts` nests experience roles so). */
const roleKey = (key: string) => key.match(/^(.+\/section-items\/item-[^/]+\/item-(?!header(?:\/|$))[^/]+)/)?.[1];
const roleIdOf = (key: string) => decode(key.slice(key.lastIndexOf("/") + 1 + "item-".length));

/** The section a key sits in: the path up to its `section-<id>` segment (see `parseResumeNodeKey`). */
const sectionKey = (key: string) => {
	const segments = key.split("/");
	const index = segments.findIndex(
		(segment) => segment.startsWith("section-") && segment !== "section-items" && segment !== "section-heading",
	);
	return index < 0 ? undefined : segments.slice(0, index + 1).join("/");
};

const itemOf = (key: string) => {
	const target = parseResumeNodeKey(key);
	return target?.kind === "item" ? { sectionId: target.sectionId, itemId: target.itemId } : undefined;
};

export type RenderedList = { sectionId: string; itemId: string; roleId: string | null; bullets: string[] };

/** Forme keeps the same list item index (source.line) across wrapped lines and page breaks. */
export function renderedLists(layout: LayoutInfo): RenderedList[] {
	const lists = new Map<string, Omit<RenderedList, "bullets"> & { lines: Map<number, string> }>();
	forEachKeyed(layout, (key, element, source) => {
		if (source.column !== LIST_ROLE.content || element.kind !== "Text" || element.height <= 0 || !element.textContent)
			return;
		const entry = entryKey(key);
		if (!entry) return;
		const item = itemOf(entry);
		if (!item) return;
		const role = roleKey(key);
		const id = role ?? entry;
		let list = lists.get(id);
		if (!list) {
			list = { ...item, roleId: role ? roleIdOf(role) : null, lines: new Map() };
			lists.set(id, list);
		}
		list.lines.set(source.line, (list.lines.get(source.line) ?? "") + element.textContent);
	});
	return [...lists.values()].map(({ lines, ...list }) => ({ ...list, bullets: [...lines.values()] }));
}

type Span = { header?: number; body?: number };

/**
 * Where each entry's and section's first heading line and first body line land, and each role's title line and first
 * bullet, read from the layout's source keys the way `entryPaginationRepairs` in `forme/render.ts` reads them. List
 * markers aren't body lines. A role is checked against its first bullet only (a paragraph before it doesn't count), so
 * a role without bullets has nothing to be cut from.
 */
function pageBreaks(layout: LayoutInfo): ResumeMeasure["checks"]["pageBreaks"] {
	const entries = new Map<string, Span>();
	const roles = new Map<string, Span>();
	const sections = new Map<string, Span>();
	const note = (spans: Map<string, Span>, key: string, part: keyof Span, page: number) => {
		const span = spans.get(key) ?? {};
		span[part] ??= page;
		spans.set(key, span);
	};
	forEachKeyed(layout, (key, element, source, page) => {
		if (element.kind !== "Text" || element.height <= 0 || source.column === LIST_ROLE.marker) return;
		const entry = entryKey(key);
		if (entry) note(entries, entry, key.startsWith(`${entry}/item-header`) ? "header" : "body", page);
		const role = roleKey(key);
		if (role && key.startsWith(`${role}/item-header`)) note(roles, role, "header", page);
		else if (role && source.column === LIST_ROLE.content) note(roles, role, "body", page);
		const section = sectionKey(key);
		// A section's heading is drawn inside the section's own box; everything else sits deeper.
		if (section) note(sections, section, key === section ? "header" : "body", page);
	});

	const cut = (spans: Map<string, Span>) =>
		[...spans].flatMap(([key, { header, body }]) =>
			header !== undefined && body !== undefined && body > header
				? [{ key, headerPage: header + 1, bodyPage: body + 1 }]
				: [],
		);
	const cutEntries = cut(entries).flatMap(({ key, ...pages }) => {
		const target = itemOf(key);
		return target ? [{ ...target, ...pages }] : [];
	});
	const cutRoles = cut(roles).flatMap(({ key, ...pages }) => {
		const target = itemOf(key.slice(0, key.lastIndexOf("/")));
		return target
			? [{ ...target, roleId: roleIdOf(key), headerPage: pages.headerPage, bulletPage: pages.bodyPage }]
			: [];
	});
	const cutHeadings = cut(sections).flatMap(({ key, headerPage, bodyPage }) => {
		const target = parseResumeNodeKey(key);
		return target?.kind === "section" ? [{ sectionId: target.sectionId, page: headerPage, bodyPage }] : [];
	});
	return {
		pass: cutEntries.length === 0 && cutRoles.length === 0 && cutHeadings.length === 0,
		entries: cutEntries,
		roles: cutRoles,
		headings: cutHeadings,
	};
}

type PrintedItem = { id: string; description?: unknown; content?: unknown; roles?: unknown; website?: unknown };

/**
 * The sections, items and roles the render printed, read from the layout's keys rather than guessed from the data:
 * a full-width page drops its sidebar, and some templates print the summary in their header wherever it's placed.
 * Items come in the data's order, roles with them.
 */
function printedParts(data: ResumeData, layout: LayoutInfo) {
	const sections = new Set<string>();
	const items = new Set<string>();
	const roles = new Set<string>();
	const id = (...parts: string[]) => JSON.stringify(parts);
	forEachKeyed(layout, (key) => {
		const section = sectionKey(key);
		const target = section ? parseResumeNodeKey(section) : undefined;
		if (target?.kind === "section") sections.add(target.sectionId);
		const entry = entryKey(key);
		const item = entry ? itemOf(entry) : undefined;
		if (!item) return;
		items.add(id(item.sectionId, item.itemId));
		const role = roleKey(key);
		if (role) roles.add(id(item.sectionId, item.itemId, roleIdOf(role)));
	});
	return [...sections].map((sectionId) => {
		const standard = (data.sections as Record<string, { items: PrintedItem[] } | undefined>)[sectionId];
		const custom = data.customSections.find((section) => section.id === sectionId);
		const all = (standard?.items ?? custom?.items ?? []) as PrintedItem[];
		return {
			sectionId,
			items: all
				.filter((item) => items.has(id(sectionId, item.id)))
				.map((item) => ({
					item,
					roles: (Array.isArray(item.roles) ? (item.roles as { id: string; description?: unknown }[]) : []).filter(
						(role) => roles.has(id(sectionId, item.id, role.id)),
					),
				})),
		};
	});
}

type Printed = ReturnType<typeof printedParts>;

/** Every list item in the HTML whose own text (not a nested list's) holds `<strong>` or `<b>`. */
function boldListItems(html: unknown): string[] {
	if (typeof html !== "string") return [];
	const root = parse(html);
	return root.querySelectorAll("li").flatMap((li) => {
		const bold = li.querySelectorAll("strong, b").some((mark) => mark.closest("li") === li);
		return bold ? [li.textContent.trim()] : [];
	});
}

function boldBullets(data: ResumeData, printed: Printed): ResumeMeasure["checks"]["boldBullets"] {
	const found: BoldBullet[] = [];
	for (const { sectionId, items } of printed) {
		if (sectionId === "summary")
			for (const text of boldListItems(data.summary.content))
				found.push({ sectionId, itemId: null, roleId: null, text });
		for (const { item, roles } of items) {
			// A custom summary section's items keep their text in `content`.
			for (const text of [...boldListItems(item.description), ...boldListItems(item.content)])
				found.push({ sectionId, itemId: item.id, roleId: null, text });
			for (const role of roles)
				for (const text of boldListItems(role.description))
					found.push({ sectionId, itemId: item.id, roleId: role.id, text });
		}
	}
	return { pass: found.length === 0, items: found };
}

const compact = (value: string) => value.replace(/\s+/g, "").toLowerCase();

function contactLine(
	data: ResumeData,
	pages: readonly RenderedPageText[],
	unreadPages: number[],
): ResumeMeasure["checks"]["contact"] {
	const firstPage = pages[0];
	// Lines interleave two columns, so a value wrapped in a narrow sidebar is whole only in drawing order.
	const texts = [compact(firstPage?.lines.join("\n") ?? ""), compact(firstPage?.text ?? "")];
	const fields = (["email", "phone"] as const).flatMap((field) => {
		const value = data.basics[field].trim();
		return value ? [{ field, value, found: texts.some((text) => text.includes(compact(value))) }] : [];
	});
	return { pass: fields.every((field) => field.found) && unreadPages.length === 0, fields, unreadPages };
}

/** Compares URLs the way a PDF writes them: `toSafeLink` sends each through `URL`, which adds a bare origin's slash. */
const sameUrl = (value: string) => {
	try {
		return new URL(value.trim()).toString();
	} catch {
		return value.trim();
	}
};

function links(
	data: ResumeData,
	printed: Printed,
	pages: readonly RenderedPageText[],
	unreadPages: number[],
): ResumeMeasure["checks"]["links"] {
	const inPdf = new Set(pages.flatMap((page) => page.links.map(sameUrl)));
	const wanted: MissingLink[] = [];
	if (data.basics.website.url.trim()) wanted.push({ sectionId: "basics", itemId: null, url: data.basics.website.url });
	// The built-in profiles section and any custom section of the profiles type.
	const isProfiles = (sectionId: string) =>
		sectionId === "profiles" ||
		data.customSections.some((section) => section.id === sectionId && section.type === "profiles");
	for (const { sectionId, items } of printed.filter(({ sectionId }) => isProfiles(sectionId)))
		for (const { item } of items) {
			const url = (item.website as { url?: unknown } | undefined)?.url;
			if (typeof url === "string" && url.trim()) wanted.push({ sectionId, itemId: item.id, url });
		}
	const missing = wanted.filter(({ url }) => !inPdf.has(sameUrl(url)));
	return { pass: missing.length === 0 && unreadPages.length === 0, missing, unreadPages };
}

/** Each page's lines as the renderer laid them out: Forme's layout gives every drawn line's text. */
function layoutLines(layout: LayoutInfo) {
	return layout.pages.map((page) => {
		const lines: string[] = [];
		const visit = (element: ElementInfo) => {
			if (element.textContent && placed(element)) lines.push(element.textContent);
			for (const child of element.children) visit(child);
		};
		for (const element of page.elements) visit(element);
		return lines;
	});
}

function emDashes(
	pages: readonly RenderedPageText[],
	layout: LayoutInfo,
	unreadPages: number[],
): ResumeMeasure["checks"]["emDash"] {
	// The PDF's uncapped text, so a line a reader cut short or text past its character budget still counts, and the
	// lines the renderer drew, so text a reader dropped without an error (pdf.js can lose the rest of a page that way)
	// still counts too.
	const drawn = layoutLines(layout);
	const dashed = (lines: readonly string[]) => [
		...new Set(lines.filter((line) => line.includes("\u2014")).map((line) => line.replace(/\s+/g, " ").trim())),
	];
	const lines = Array.from({ length: Math.max(pages.length, drawn.length) }, (_, index) => {
		const own = dashed(drawn[index] ?? []);
		const longestFirst = own.toSorted((a, b) => b.length - a.length);
		// One dash is named once, by the line drawn: the PDF's text can spell its spaces another way, and join it to
		// what stands beside it. A line of the PDF's text stays when it has a dash no drawn line has.
		const read = dashed(pages[index]?.text.split("\n") ?? []).filter((line) =>
			longestFirst.reduce((rest, text) => rest.replaceAll(text, " "), line).includes("\u2014"),
		);
		return [...read, ...own].map((text) => ({ page: index + 1, text }));
	}).flat();
	return { pass: lines.length === 0 && unreadPages.length === 0, lines, unreadPages };
}

/** Runs every check on one render. `pass` is true only when each check passes. */
export function measureResume({
	data,
	layout,
	pageMap,
	pages,
	targetPages,
	minLastPageFill,
}: MeasureResumeInput): ResumeMeasure {
	const fills = pageFills(pageMap);
	const printed = printedParts(data, layout);
	const lastPageFill = fills.at(-1) ?? 0;
	const pageCount = pageMap.pages.length;
	// The pages the PDF reader didn't get to, 1-based.
	const unreadPages = Array.from(
		{ length: Math.max(0, pageCount - pages.length) },
		(_, index) => pages.length + index + 1,
	);
	const checks: ResumeMeasure["checks"] = {
		length: {
			pass: pageCount === targetPages && lastPageFill >= minLastPageFill,
			pageCount,
			targetPages,
			minLastPageFill,
			lastPageFill,
			fills,
		},
		pageBreaks: pageBreaks(layout),
		boldBullets: boldBullets(data, printed),
		contact: contactLine(data, pages, unreadPages),
		links: links(data, printed, pages, unreadPages),
		emDash: emDashes(pages, layout, unreadPages),
	};
	return { pass: Object.values(checks).every((check) => check.pass), checks };
}
