import { describe, expect, it } from "vite-plus/test";
import { isTestFile, lineAt, read, sourceFiles, walk } from "./source";

const brandFile = "packages/utils/src/brand.ts";

/** The product name, read from `APP_NAME` in the tree being checked. */
export function appName(): string {
	const name = /export const APP_NAME = "([^"]+)"/.exec(read(brandFile))?.[1];
	if (!name) throw new Error(`${brandFile} no longer exports APP_NAME as a string literal; update this rule.`);
	return name;
}

/** Strings and JSX text that spell out the product name instead of using `APP_NAME`. Comments don't count. */
export function hardCodedName(path: string, source: string, name: string): string[] {
	const found: string[] = [];
	walk(path, source, (node) => {
		const text =
			node.type === "Literal" && typeof node.value === "string"
				? node.value
				: node.type === "TemplateElement"
					? (node.value as { raw: string }).raw
					: node.type === "JSXText"
						? (node.value as string)
						: undefined;
		if (text?.includes(name)) {
			found.push(
				`${path}:${lineAt(source, node.start)} spells out "${name}". Use APP_NAME from ` +
					`"@reactive-resume/utils/brand" (in Lingui strings as a placeholder), so a rename stays one line.`,
			);
		}
	});
	return found;
}

describe("the product name only through APP_NAME", () => {
	it("catches the name typed out a day after APP_NAME existed", () => {
		// packages/api/src/features/auth/router.ts as committed in d03fe79b8, a file that already imported APP_NAME.
		const source =
			"const description =\n\t'Imports one area of an \"Export everything\" archive from Reactive Resume or All That Work.';\n" +
			"const fixed = `Imports one area of an archive from Reactive Resume or ${APP_NAME}.`;\n";
		expect(hardCodedName("router.ts", source, "All That Work")).toEqual([
			expect.stringContaining('router.ts:2 spells out "All That Work". Use APP_NAME'),
		]);
		expect(hardCodedName("a.tsx", "export const A = () => <p>All That Work</p>;", "All That Work")).toHaveLength(1);
		expect(hardCodedName("b.ts", "// All That Work, in a comment\nexport {};", "All That Work")).toEqual([]);
	});

	it("holds across the apps and packages", () => {
		const name = appName();
		const files = sourceFiles(["apps", "packages"], [".ts", ".tsx", ".mts"]).filter(
			(path) => path !== brandFile && !isTestFile(path) && path.includes("/src/"),
		);
		const problems = files.flatMap((path) => hardCodedName(path, read(path), name));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
