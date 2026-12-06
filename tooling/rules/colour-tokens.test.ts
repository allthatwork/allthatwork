import { describe, expect, it } from "vite-plus/test";
import { ratchet } from "./ratchet";
import { isTestFile, lineAt, read, sourceFiles, walk } from "./source";

const colourLiteral =
	/(?<![\w&/-])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[\d.][^)]*\)?/i;

/** Colour values written out in strings, templates and JSX text, instead of a token. */
export function colourLiterals(path: string, source: string): string[] {
	const found: string[] = [];
	walk(path, source, (node) => {
		const text =
			node.type === "Literal" && typeof node.value === "string"
				? node.value
				: node.type === "TemplateElement"
					? (node.value as { raw: string }).raw
					: undefined;
		const match = text === undefined ? null : colourLiteral.exec(text);
		if (match) found.push(`${path}:${lineAt(source, node.start)} ${match[0]}`);
	});
	return found;
}

const fix =
	"Write colours through the tokens in packages/ui/src/styles/globals.css (classes like text-ink-2, bg-sunken, " +
	"border-line, or var(--accent-text)), never a literal: every token has a Cobalt and an Original value and follows " +
	"light and dark. A colour that is data rather than styling (a resume colour preset) can raise the baseline with " +
	"UPDATE_RULE_BASELINE=1, saying why in the commit.";

describe("colours only through tokens", () => {
	it("catches the homepage green that didn't follow the accent token", () => {
		// apps/web/src/features/homepage/prepare.tsx before 5d0252b6a, which had to recolour it by hand.
		expect(colourLiterals("prepare.tsx", 'export const A = () => <path stroke="oklch(0.42 0.1 150)" />;')).toEqual([
			"prepare.tsx:1 oklch(0.42 0.1 150)",
		]);
		expect(colourLiterals("a.tsx", 'export const A = () => <div className="bg-[#1f6feb] text-ink" />;')).toEqual([
			"a.tsx:1 #1f6feb",
		]);
		expect(colourLiterals("b.tsx", 'export const style = { color: "rgba(0, 0, 0, 0.4)" };')).toHaveLength(1);
		expect(colourLiterals("c.tsx", 'const a = "#section"; const b = "var(--line)"; const c = "&#160;";')).toEqual([]);
	});

	it("doesn't add colour literals to the web app or the UI package", () => {
		const files = sourceFiles(["apps/web/src", "packages/ui/src"], [".ts", ".tsx"]).filter((path) => !isTestFile(path));
		const findings = new Map(files.map((path) => [path, colourLiterals(path, read(path))]));
		const problems = ratchet("colour-tokens", findings, fix);
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
