import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite-plus";

/**
 * The tree the rules read, with a trailing slash: the repository, or `RULES_ROOT` when a rule is being proved against
 * an older checkout of it (`RULES_ROOT=/path/to/old/tree pnpm --filter @reactive-resume/tooling exec vp test run rules`).
 */
export const root = process.env.RULES_ROOT
	? `${process.env.RULES_ROOT.replace(/\/+$/, "")}/`
	: fileURLToPath(new URL("../../", import.meta.url));

const skippedFolders = new Set([
	"node_modules",
	"dist",
	"dist-prerender",
	"dist-cloudflare",
	"coverage",
	"reports",
	"playwright-report",
	"test-results",
]);
const skippedPaths = new Set(["apps/mobile"]);

export function sourceFiles(folders: string[], extensions: string[]): string[] {
	const found: string[] = [];
	const walk = (folder: string) => {
		if (!existsSync(join(root, folder))) return;
		for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
			const path = `${folder}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!entry.name.startsWith(".") && !skippedFolders.has(entry.name) && !skippedPaths.has(path)) walk(path);
			} else if (extensions.some((extension) => entry.name.endsWith(extension))) {
				found.push(path);
			}
		}
	};
	for (const folder of folders) walk(folder);
	return found.sort();
}

export const isTestFile = (path: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

export const read = (path: string) => readFileSync(join(root, path), "utf8");

export function lineAt(source: string, offset: number): number {
	let line = 1;
	for (let index = source.indexOf("\n"); index !== -1 && index < offset; index = source.indexOf("\n", index + 1)) {
		line++;
	}
	return line;
}

export type Node = { type: string; start: number; end: number; [key: string]: unknown };

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && typeof (value as Node).type === "string";

export function walk(path: string, source: string, visit: (node: Node, ancestors: Node[]) => void) {
	const { program, errors } = parseSync(path, source);
	if (errors.length > 0) throw new Error(`${path} doesn't parse: ${errors[0]?.message}`);
	const ancestors: Node[] = [];
	const descend = (node: Node) => {
		visit(node, ancestors);
		ancestors.push(node);
		for (const key in node) {
			const value = node[key];
			if (Array.isArray(value)) {
				for (const item of value) if (isNode(item)) descend(item);
			} else if (isNode(value)) {
				descend(value);
			}
		}
		ancestors.pop();
	};
	descend(program as unknown as Node);
}

export const brandFile = "packages/utils/src/brand.ts";

/** The value of a string constant `brand.ts` exports, such as `APP_NAME`. */
export function brandConstant(constant: string): string {
	const value = new RegExp(`export const ${constant} = "([^"]+)"`).exec(read(brandFile))?.[1];
	if (!value) throw new Error(`${brandFile} no longer exports ${constant} as a string literal; update this rule.`);
	return value;
}

/** Every string, template part or JSX text in a file that spells out `value` (case-sensitive) instead of using `constant`. */
export function typedBrandValue(path: string, source: string, value: string, constant: string): string[] {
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
		if (text?.includes(value)) {
			found.push(
				`${path}:${lineAt(source, node.start)} spells out "${value}". Use ${constant} from ` +
					`"@reactive-resume/utils/brand" (in Lingui strings as a placeholder), so a rename stays one line.`,
			);
		}
	});
	return found;
}

/** The apps' and packages' non-test source files, `brand.ts` left out. */
export const brandCheckedFiles = () =>
	sourceFiles(["apps", "packages"], [".ts", ".tsx", ".mts"]).filter(
		(path) => path !== brandFile && !isTestFile(path) && path.includes("/src/"),
	);
