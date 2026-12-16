import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vite-plus/test";

// The editors' back link returns to a job only when the address names it (`applicationId`), so every way into an
// editor has to decide: pass the job (or keep the address it came from), or say why it never does, in this list for
// a whole file or in a "Never from a job: <why>" comment just above its `to`. The address's job is also the one the
// assistant and Check work for, so a link passes it only for a document that job owns or was just made for.
// Each `to` of an editor route in the web app is read up to the end of its call or tag.
const root = join(import.meta.dirname, "../../..");

const neverFromJob: Record<string, string> = {
	"features/career/today.tsx": "Today returns to Documents (card #180's decision)",
	"features/command-palette/pages/ask.tsx": "the command palette returns to Documents",
	"features/command-palette/pages/resumes.tsx": "the command palette returns to Documents",
	"features/documents/document-card.tsx": "opened from Documents",
	"features/documents/documents-page.tsx": "opened from Documents",
	"features/documents/document-actions.tsx": "Documents' Share…",
	"features/documents/webmcp.ts": "the page's agent tools, not a job",
	"routes/dashboard/documents.tsx": "the old ?letter= address of Documents",
	"dialogs/resume/index.tsx": "Duplicate makes a resume no job owns",
	"features/assistant/translate-resume.tsx": "the translated copy belongs to no job",
	"routes/builder/letter/-components/letter-bar.tsx": "Duplicate makes a letter no job owns",
	"features/settings/ai/next-steps.tsx": "opened from Settings",
	"features/ats-checker/checker.tsx": "the public ATS checker",
	"routes/agent/new.tsx": "a link from outside the app",
	"routes/agent/$threadId.tsx": "a link from outside the app",
};

// The job passed on, or the address it came from kept.
const carries = /applicationId|fromJob|\.\.\.previous|\.\.\.current/;

function sources(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.tsx?$/.test(entry.name) && !/\.(test|gen)\./.test(entry.name) ? [path] : [];
	});
}

/** From a `to` to the end of the object it sits in (`navigate({ … })`) or of its JSX tag (`<Link … />`). */
function entryAt(source: string, index: number, jsx: boolean) {
	let depth = 0;
	for (let i = index; i < source.length; i++) {
		const char = source.charAt(i);
		if ("{([".includes(char)) depth++;
		else if ("})]".includes(char)) {
			if (depth === 0) return source.slice(index, i);
			depth--;
		} else if (jsx && char === ">" && depth === 0) return source.slice(index, i);
	}
	return source.slice(index);
}

const entries = sources(root).flatMap((path) => {
	const file = relative(root, path);
	if (file.startsWith("routes/builder/") && !file.includes("-components/")) return [];
	const source = readFileSync(path, "utf8");
	return [...source.matchAll(/\bto(=|: )"\/builder\/[^"]*"/g)].map((match) => ({
		file,
		entry: entryAt(source, match.index, match[1] === "="),
		// The line just above the `to`.
		above: source.slice(0, match.index).split("\n").slice(-2, -1)[0] ?? "",
	}));
});

it("finds the editors' entry points", () => {
	expect(entries.length).toBeGreaterThan(40);
});

it.each(entries.filter(({ file, above }) => !(file in neverFromJob) && !/Never from a job: \S/.test(above)))(
	"opens an editor from $file with the job in the address",
	({ file, entry }) => {
		expect(entry, `${file}: ${entry}`).toMatch(carries);
	},
);

it("lists only files that still open an editor", () => {
	const files = new Set(entries.map(({ file }) => file));
	expect(Object.keys(neverFromJob).filter((file) => !files.has(file))).toEqual([]);
});
