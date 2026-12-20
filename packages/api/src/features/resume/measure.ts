import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { Template } from "@reactive-resume/schema/templates";
import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { DEFAULT_MIN_LAST_PAGE_FILL, measureResume, renderedLists } from "@reactive-resume/pdf/measure";
import { parseResumeData } from "@reactive-resume/schema/resume/data";
import { readRenderedPages } from "./pdf-analysis";

export type MeasureRenderedResumeInput = {
	data: ResumeData;
	/** The resume's own length, else the account's (`resumePages`). */
	targetPages: number;
	/** 0 to 1; the account's last page fill rule, else 85%. */
	minLastPageFill?: number | undefined;
	template?: Template | undefined;
	/** Operator-configured app origin, as for `createResumePdfFile`: its uploaded pictures may be read. */
	uploadOrigin?: string | undefined;
	signal?: AbortSignal | undefined;
};

/**
 * Renders a resume as the PDF export does, reads the PDF back, and measures it (`measureResume`). Returns the measure
 * with the exact bytes it was taken from, their sha256 and each page's text, so a caller can keep the file it judged.
 */
export async function measureRenderedResume({
	data,
	targetPages,
	minLastPageFill = DEFAULT_MIN_LAST_PAGE_FILL,
	template,
	uploadOrigin,
	signal,
}: MeasureRenderedResumeInput) {
	const parsed = parseResumeData(data);
	// Loaded on use, as the export does: the renderer and its WASM stay out of server startup.
	const { renderResumeForChecks } = await import("@reactive-resume/pdf/server");
	const rendered = await renderResumeForChecks({ data: parsed, template, uploadOrigin });
	// The server made this PDF, so a failed read (a page it can't read, the timeout, the caller's signal) is no upload
	// problem: it surfaces as the server's, and no measure comes back.
	const read = await readRenderedPages(rendered.pdf, signal).catch((cause: unknown) => {
		throw new ORPCError("INTERNAL_SERVER_ERROR", {
			message: "The rendered PDF could not be read back to measure it.",
			cause,
		});
	});
	const measure = measureResume({
		data: parsed,
		layout: rendered.layout,
		pageMap: rendered.pageMap,
		pages: read.pages,
		targetPages,
		minLastPageFill,
	});
	return {
		measure,
		pdf: rendered.pdf,
		lists: renderedLists(rendered.layout),
		sha256: createHash("sha256").update(rendered.pdf).digest("hex"),
		/**
		 * Every character each page read draws, uncapped, as the checks read it. Past the reader's page cap the rest stays
		 * unread, and the measure can't pass.
		 */
		pageText: read.pages.map((page) => page.text),
		truncated: read.truncated,
		warnings: rendered.warnings,
	};
}
