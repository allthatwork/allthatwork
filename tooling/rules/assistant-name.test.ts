import { describe, expect, it } from "vite-plus/test";
import { isTestFile, lineAt, read, sourceFiles, walk } from "./source";

const brandFile = "packages/utils/src/brand.ts";

export function assistantName(): string {
	const name = /export const ASSISTANT_NAME = "([^"]+)"/.exec(read(brandFile))?.[1];
	if (!name) throw new Error(`${brandFile} no longer exports ASSISTANT_NAME as a string literal; update this rule.`);
	return name;
}

/** Case-sensitive, so lowercase paths and keys such as `/dashboard/dorel` stay allowed. */
export function typedAssistantName(path: string, source: string, name: string): string[] {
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
				`${path}:${lineAt(source, node.start)} spells out "${name}". Use ASSISTANT_NAME from ` +
					`"@reactive-resume/utils/brand" (in Lingui strings as a placeholder), so the name stays one line.`,
			);
		}
	});
	return found;
}

describe("the assistant's name only through ASSISTANT_NAME", () => {
	it("catches the name typed out in a sample file", () => {
		const source =
			"const label = t`Ask Dorel`;\n" +
			"const fixed = t`Ask ${ASSISTANT_NAME}`;\n" +
			'const route = "/dashboard/dorel";\n' +
			"// Dorel, in a comment\n";
		expect(typedAssistantName("bar.tsx", source, "Dorel")).toEqual([
			expect.stringContaining('bar.tsx:1 spells out "Dorel". Use ASSISTANT_NAME'),
		]);
		expect(typedAssistantName("a.tsx", "export const A = () => <p>Dorel</p>;", "Dorel")).toHaveLength(1);
		expect(typedAssistantName("b.ts", 'export const key = "dorel";', "Dorel")).toEqual([]);
	});

	it("holds across the apps and packages", () => {
		const name = assistantName();
		const files = sourceFiles(["apps", "packages"], [".ts", ".tsx", ".mts"]).filter(
			(path) => path !== brandFile && !isTestFile(path) && path.includes("/src/"),
		);
		const problems = files.flatMap((path) => typedAssistantName(path, read(path), name));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
