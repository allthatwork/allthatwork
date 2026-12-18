import { describe, expect, it } from "vite-plus/test";
import { brandCheckedFiles, brandConstant, read, typedBrandValue } from "./source";

// Case-sensitive, so lowercase paths and keys such as `/dashboard/dorel` stay allowed.
const typedAssistantName = (path: string, source: string, name: string) =>
	typedBrandValue(path, source, name, "ASSISTANT_NAME");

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
		const name = brandConstant("ASSISTANT_NAME");
		expect(name).toBe("Dorel");
		const problems = brandCheckedFiles().flatMap((path) => typedAssistantName(path, read(path), name));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
