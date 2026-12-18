import { describe, expect, it } from "vite-plus/test";
import { brandCheckedFiles, brandConstant, read, typedBrandValue } from "./source";

const hardCodedName = (path: string, source: string, name: string) => typedBrandValue(path, source, name, "APP_NAME");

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
		const name = brandConstant("APP_NAME");
		const problems = brandCheckedFiles().flatMap((path) => hardCodedName(path, read(path), name));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
