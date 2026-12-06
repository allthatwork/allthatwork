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

// Folders no rule reads: dependencies, build output, reports and tool caches (hidden folders are skipped as well),
// and the native app, which the fork keeps as upstream has it and doesn't build.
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

/** Repository-relative paths of the files under `folders` whose names end in one of `extensions`, sorted. */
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

/** The 1-based line of a character offset. */
export function lineAt(source: string, offset: number): number {
	let line = 1;
	for (let index = source.indexOf("\n"); index !== -1 && index < offset; index = source.indexOf("\n", index + 1)) {
		line++;
	}
	return line;
}

/** A node of the syntax tree: ESTree with TypeScript and JSX nodes, as the bundled parser returns it. */
export type Node = { type: string; start: number; end: number; [key: string]: unknown };

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && typeof (value as Node).type === "string";

/**
 * Parses a TypeScript or TSX file and calls `visit` for every node, parents first, with the node's ancestors
 * (nearest last). Throws when the file doesn't parse.
 */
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
