import type { PageMap } from "./page-map";
import type { ElementInfo, LayoutInfo } from "@formepdf/core";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { parse } from "node-html-parser";
import { LIST_ROLE } from "./forme/to-forme";
import { NODE_CONTENT_PREFIX, NODE_SOURCE_PREFIX, parseResumeNodeKey } from "./page-map";
import { filterItems, filterSections } from "./templates/shared/filtering";

/**
 * Measures a rendered resume the way a reviewer would look at the printed pages: how many pages and how full the last
 * one is, what a page break cuts off, bold bullets, the contact line, links and em dashes. Pure: it reads the render
 * (`renderResumeForChecks` in `server.tsx`) and the PDF's own text and links, and never renders or reads files.
 */

/** The last page must be at least this full unless the account sets its own rule. */
export const DEFAULT_MIN_LAST_PAGE_FILL = 0.85;

/** What the PDF says on one page: its text lines and the URLs of its links. */
export type RenderedPageText = { lines: readonly string[]; links: readonly string[] };

export type MeasureResumeInput = {
	data: ResumeData;
	layout: LayoutInfo;
	pageMap: PageMap;
	/** One entry per PDF page, in order. */
	pages: readonly RenderedPageText[];
	targetPages: number;
	/** 0 to 1: the lowest content's bottom divided by the page height. */
	minLastPageFill: number;
};

/** Page numbers are 1-based, as a reader counts them. */
export type CutEntry = { sectionId: string; itemId: string; headerPage: number; bodyPage: number };
export type CutRole = CutEntry & { roleId: string };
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
		contact: { pass: boolean; fields: ContactField[] };
		links: { pass: boolean; missing: MissingLink[] };
		emDash: { pass: boolean; lines: EmDashLine[] };
	};
};

// Forme leaves a box it failed to place at ±Number.MAX_VALUE.
const placed = (element: ElementInfo) => Math.abs(element.y) < 1e6 && Math.abs(element.height) < 1e6;

const decode = (value: string) => {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};

/** How full each page is: the lowest text's bottom (see `extractPageMap`) divided by the page height. */
function pageFills(pageMap: PageMap) {
	return pageMap.pages.map((page) =>
		page.height > 0 && page.contentBounds ? Math.min(1, Math.max(0, page.contentBounds.bottom / page.height)) : 0,
	);
}

type Span = { header?: number; body?: number };

/** The section a key sits in: the path up to its `section-<id>` segment (see `parseResumeNodeKey`). */
const sectionKey = (key: string) => {
	const segments = key.split("/");
	const index = segments.findIndex(
		(segment) => segment.startsWith("section-") && segment !== "section-items" && segment !== "section-heading",
	);
	return index < 0 ? undefined : segments.slice(0, index + 1).join("/");
};

/**
 * Where each entry's, role's and section's first heading line and first body line land, read from the layout's source
 * keys the way `entryPaginationRepairs` in `forme/render.ts` reads them. List markers aren't body lines.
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
	for (const [pageIndex, page] of layout.pages.entries()) {
		const visit = (element: ElementInfo, parentSource?: ElementInfo["sourceLocation"]) => {
			const source = element.sourceLocation ?? parentSource;
			if (
				source &&
				placed(element) &&
				element.kind === "Text" &&
				element.height > 0 &&
				source.column !== LIST_ROLE.marker &&
				(source.file.startsWith(NODE_SOURCE_PREFIX) || source.file.startsWith(NODE_CONTENT_PREFIX))
			) {
				const key = source.file.slice(source.file.indexOf(":") + 1);
				const entry = key.match(/^(.+\/section-items\/item-[^/]+)/)?.[1];
				if (entry) note(entries, entry, key.startsWith(`${entry}/item-header`) ? "header" : "body", pageIndex);
				const role = key.match(/^(.+\/section-items\/item-[^/]+\/item-(?!header(?:\/|$))[^/]+)/)?.[1];
				if (role) note(roles, role, key.startsWith(`${role}/item-header`) ? "header" : "body", pageIndex);
				const section = sectionKey(key);
				// A section's heading is drawn inside the section's own box; everything else sits deeper.
				if (section) note(sections, section, key === section ? "header" : "body", pageIndex);
			}
			for (const child of element.children) visit(child, source);
		};
		for (const element of page.elements) visit(element);
	}

	const cut = (spans: Map<string, Span>) =>
		[...spans].flatMap(([key, { header, body }]) =>
			header !== undefined && body !== undefined && body > header
				? [{ key, headerPage: header + 1, bodyPage: body + 1 }]
				: [],
		);
	const item = (key: string) => {
		const target = parseResumeNodeKey(key);
		return target?.kind === "item" ? { sectionId: target.sectionId, itemId: target.itemId } : undefined;
	};
	const cutEntries = cut(entries).flatMap(({ key, ...pages }) => {
		const target = item(key);
		return target ? [{ ...target, ...pages }] : [];
	});
	const cutRoles = cut(roles).flatMap(({ key, ...pages }) => {
		const split = key.lastIndexOf("/");
		const target = item(key.slice(0, split));
		return target ? [{ ...target, roleId: decode(key.slice(split + 1 + "item-".length)), ...pages }] : [];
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

type DescribedItem = { id: string; hidden: boolean; description?: unknown; roles?: unknown; website?: unknown };

/** The sections the layout places and that have something to show, with their visible items. */
function visibleSections(data: ResumeData) {
	const placedIds = [
		...new Set(data.metadata.layout.pages.flatMap((page) => [...page.main, ...page.sidebar])),
	] as string[];
	return filterSections(placedIds, data).map((sectionId) => {
		if (sectionId === "summary") return { sectionId, items: [] as DescribedItem[] };
		const standard = (data.sections as Record<string, { items: DescribedItem[] } | undefined>)[sectionId];
		const custom = data.customSections.find((section) => section.id === sectionId);
		const items = (standard?.items ?? custom?.items ?? []) as DescribedItem[];
		return { sectionId, items: filterItems(items, custom?.type ?? sectionId) };
	});
}

/** Every list item in the HTML whose own text (not a nested list's) holds `<strong>` or `<b>`. */
function boldListItems(html: string): string[] {
	const root = parse(html);
	return root.querySelectorAll("li").flatMap((li) => {
		const bold = li.querySelectorAll("strong, b").some((mark) => mark.closest("li") === li);
		return bold ? [li.textContent.trim()] : [];
	});
}

function boldBullets(data: ResumeData): ResumeMeasure["checks"]["boldBullets"] {
	const found: BoldBullet[] = [];
	for (const { sectionId, items } of visibleSections(data)) {
		if (sectionId === "summary")
			for (const text of boldListItems(data.summary.content))
				found.push({ sectionId, itemId: null, roleId: null, text });
		for (const item of items) {
			if (typeof item.description === "string")
				for (const text of boldListItems(item.description))
					found.push({ sectionId, itemId: item.id, roleId: null, text });
			if (!Array.isArray(item.roles)) continue;
			for (const role of item.roles as { id: string; description?: unknown }[])
				if (typeof role.description === "string")
					for (const text of boldListItems(role.description))
						found.push({ sectionId, itemId: item.id, roleId: role.id, text });
		}
	}
	return { pass: found.length === 0, items: found };
}

const compact = (value: string) => value.replace(/\s+/g, "").toLowerCase();

function contactLine(data: ResumeData, pages: readonly RenderedPageText[]): ResumeMeasure["checks"]["contact"] {
	const firstPage = compact(pages[0]?.lines.join("\n") ?? "");
	const fields = (["email", "phone"] as const).flatMap((field) => {
		const value = data.basics[field].trim();
		return value ? [{ field, value, found: firstPage.includes(compact(value)) }] : [];
	});
	return { pass: fields.every((field) => field.found), fields };
}

/** Compares URLs the way a PDF writes them: `toSafeLink` sends each through `URL`, which adds a bare origin's slash. */
const sameUrl = (value: string) => {
	try {
		return new URL(value.trim()).toString();
	} catch {
		return value.trim();
	}
};

function links(data: ResumeData, pages: readonly RenderedPageText[]): ResumeMeasure["checks"]["links"] {
	const inPdf = new Set(pages.flatMap((page) => page.links.map(sameUrl)));
	const wanted: MissingLink[] = [];
	if (data.basics.website.url.trim()) wanted.push({ sectionId: "basics", itemId: null, url: data.basics.website.url });
	const profiles = visibleSections(data).find(({ sectionId }) => sectionId === "profiles");
	for (const item of profiles?.items ?? []) {
		const url = (item.website as { url?: unknown } | undefined)?.url;
		if (typeof url === "string" && url.trim()) wanted.push({ sectionId: "profiles", itemId: item.id, url });
	}
	const missing = wanted.filter(({ url }) => !inPdf.has(sameUrl(url)));
	return { pass: missing.length === 0, missing };
}

function emDashes(pages: readonly RenderedPageText[]): ResumeMeasure["checks"]["emDash"] {
	const lines = pages.flatMap((page, index) =>
		page.lines.filter((line) => line.includes("\u2014")).map((text) => ({ page: index + 1, text })),
	);
	return { pass: lines.length === 0, lines };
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
	const lastPageFill = fills.at(-1) ?? 0;
	const pageCount = pageMap.pages.length;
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
		boldBullets: boldBullets(data),
		contact: contactLine(data, pages),
		links: links(data, pages),
		emDash: emDashes(pages),
	};
	return { pass: Object.values(checks).every((check) => check.pass), checks };
}
