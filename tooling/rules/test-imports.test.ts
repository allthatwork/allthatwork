import { readdirSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { lineAt, read, root, sourceFiles, walk } from "./source";

const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/** Imports of Vitest itself. Tests and their configs run through Vite+ and import from `vite-plus/test`. */
export function vitestImports(path: string, source: string): string[] {
	const found: string[] = [];
	walk(path, source, (node) => {
		const specifier =
			node.type === "ImportDeclaration" ||
			node.type === "ExportNamedDeclaration" ||
			node.type === "ExportAllDeclaration" ||
			node.type === "ImportExpression"
				? (node.source as { value?: unknown } | null)?.value
				: undefined;
		if (typeof specifier === "string" && (specifier === "vitest" || specifier.startsWith("vitest/"))) {
			found.push(
				`${path}:${lineAt(source, node.start)} imports "${specifier}". Import from "vite-plus/test" ` +
					`(configs: "vite-plus/test/config"), which runs Vitest through Vite+.`,
			);
		}
	});
	return found;
}

describe("tests import from vite-plus/test", () => {
	it("catches a fork test written before the v6.0.9 sync moved tests to Vite+", () => {
		// packages/api/src/features/ai/service.ollama.test.ts as committed in 801482b11.
		const source =
			'import { afterEach, describe, expect, it, vi } from "vitest";\nimport { generateText } from "ai";\n';
		expect(vitestImports("service.ollama.test.ts", source)).toEqual([
			expect.stringContaining('service.ollama.test.ts:1 imports "vitest". Import from "vite-plus/test"'),
		]);
		expect(vitestImports("config.ts", 'export default await import("vitest/config");')).toHaveLength(1);
		expect(vitestImports("ok.test.ts", 'import { it } from "vite-plus/test";')).toEqual([]);
	});

	it("holds across the repository", () => {
		const rootFiles = readdirSync(root).filter((name) => extensions.some((extension) => name.endsWith(extension)));
		const files = [...rootFiles, ...sourceFiles(["apps", "packages", "tooling", "tests"], extensions)];
		const problems = files.flatMap((path) => vitestImports(path, read(path)));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
