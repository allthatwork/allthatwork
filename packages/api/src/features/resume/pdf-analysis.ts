import type { PdfDocumentLike } from "@reactive-resume/resume/ats-pdf";
import { ORPCError } from "@orpc/server";
import { buildExtractedDocument, harvestPdfDocument } from "@reactive-resume/resume/ats-pdf";

const MAX_PDF_BYTES = 25_000_000;
const READ_TIMEOUT_MS = 45_000;

/**
 * Opens a PDF with pdf.js under the caps every server reader shares: 25 MB, real PDF bytes and a 45 second limit. Any
 * bytes the type accepts read the same: pdf.js refuses a Node `Buffer` and takes over the buffer it's given, so it
 * reads its own plain copy, whatever view the caller holds, and the caller's bytes stay as they were.
 */
async function readPdf<T>(
	data: Uint8Array,
	signal: AbortSignal | undefined,
	read: (document: PdfDocumentLike, signal: AbortSignal) => Promise<T>,
	/** Refuse a page pdf.js would have to recover from an error in (its `stopAtErrors`); uploads keep recovery. */
	strict = false,
): Promise<T> {
	if (data.byteLength > MAX_PDF_BYTES || ![0x25, 0x50, 0x44, 0x46].every((byte, index) => data[index] === byte)) {
		throw new ORPCError("BAD_REQUEST", { message: "Provide a PDF no larger than 25 MB." });
	}
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const copy = new Uint8Array(data.byteLength);
	copy.set(data);
	const task = getDocument({ data: copy, fontExtraProperties: true, useSystemFonts: false, stopAtErrors: strict });
	const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
	const aborted = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const cancel = () => {
		void task.destroy().catch(() => {});
	};
	aborted.addEventListener("abort", cancel, { once: true });
	try {
		aborted.throwIfAborted();
		return await read(await task.promise, aborted);
	} catch (cause) {
		throw new ORPCError("BAD_REQUEST", {
			message: "The PDF could not be read. Use an unencrypted PDF with a readable text layer.",
			cause,
		});
	} finally {
		aborted.removeEventListener("abort", cancel);
		await task.destroy().catch(() => {});
	}
}

/** Server adapter for the same bounded extraction used by the browser's checker and importer. */
export async function extractPdf(file: File, signal?: AbortSignal, operatorBudgetMs = 30_000) {
	if (file.size > MAX_PDF_BYTES) throw new ORPCError("BAD_REQUEST", { message: "Provide a PDF no larger than 25 MB." });
	return readPdf(new Uint8Array(await file.arrayBuffer()), signal, (document, aborted) =>
		harvestPdfDocument(document, {
			file: { name: file.name, sizeBytes: file.size, magicBytesOk: true },
			signal: aborted,
			operatorBudgetMs,
		}),
	);
}

/**
 * What a PDF says on each page: its text lines in reading order, every character it draws in drawing order, and the URLs
 * of its links. Reads with the same reader, caps and timeout as `extractPdf`, skipping the operator pass the ATS checks
 * need. The lines come through the ATS checker's line builder, which caps them (a line's length, the document's
 * characters); `text` is the reader's own text, uncapped. Pages past the page cap aren't read: `truncated` says so. It
 * reads strictly: a page pdf.js could only read by recovering from an error refuses the PDF.
 */
export async function readRenderedPages(pdf: Uint8Array, signal?: AbortSignal) {
	const raw = await readPdf(
		pdf,
		signal,
		async (document, aborted) => {
			const harvested = await harvestPdfDocument(document, {
				file: { name: "resume.pdf", sizeBytes: pdf.byteLength, magicBytesOk: true },
				signal: aborted,
				operatorBudgetMs: 0,
			});
			// A page whose text or links couldn't be read would look empty, and an empty page passes the text checks.
			if (harvested.textReadFailed || harvested.annotationReadFailed) throw new Error("A page could not be read.");
			return harvested;
			// Our own renders read strictly: where pdf.js would recover from an error in a page's content (and drop what
			// follows it), the read fails instead.
		},
		true,
	);
	const document = buildExtractedDocument(raw);
	return {
		pageCount: raw.pageCount,
		/** Only the first pages are read past the reader's page cap. */
		truncated: raw.truncated,
		pages: document.pages.map((page, index) => ({
			lines: page.lines.map((line) => line.text),
			links: raw.links.flatMap((link) => (link.page === page.pageNumber && link.url ? [link.url] : [])),
			// Lines join both columns by height; drawing order keeps a value wrapped in one column in one piece.
			text: (raw.pages[index]?.items ?? []).map((item) => (item.hasEol ? `${item.str}\n` : item.str)).join(""),
		})),
	};
}
