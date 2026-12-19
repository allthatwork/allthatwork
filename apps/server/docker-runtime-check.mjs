// Run inside the final image with production dependencies, without a database or network.
import assert from "node:assert/strict";
import { access, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderDocument } from "@formepdf/core";
import { Document, Page, Text } from "@formepdf/react";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createElement } from "react";
import sharp from "sharp";

assert.notEqual(process.getuid(), 0);
assert.notEqual(process.getgid(), 0);
await access("apps/server/dist/index.mjs");
await access("migrations");

// Exercise Forme, PDF.js's native canvas and sharp/libvips with one small document.
const pdf = await renderDocument(
	createElement(Document, null, createElement(Page, null, createElement(Text, null, "OK"))),
);
const task = getDocument({
	data: new Uint8Array(pdf),
	standardFontDataUrl: fileURLToPath(new URL("standard_fonts/", import.meta.resolve("pdfjs-dist/package.json"))),
});
try {
	const doc = await task.promise;
	const page = await doc.getPage(1);
	const viewport = page.getViewport({ scale: 0.25 });
	const { canvas, context } = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
	await page.render({ canvas, canvasContext: context, viewport }).promise;
	const thumbnail = await sharp(canvas.toBuffer("image/png")).resize(16).jpeg().toBuffer();
	const path = join(process.env.LOCAL_STORAGE_PATH, ".runtime-check.jpg");
	await writeFile(path, thumbnail, { flag: "wx" });
	await unlink(path);
} finally {
	await task.destroy();
}
