import { describe, expect, it } from "vite-plus/test";
import { ratchet } from "./ratchet";
import { isTestFile, lineAt, read, sourceFiles, walk } from "./source";

/** The server's AI paths: what builds prompts, calls models or tools, and caps what goes in or comes out. */
const aiFolders = [
	"packages/ai/src",
	"packages/api/src/features/ai",
	"packages/api/src/features/agent",
	"packages/api/src/features/career",
	"packages/api/src/features/web-access",
	"packages/api/src/features/boards",
];
const aiFiles = [
	"packages/api/src/features/applications/ai.ts",
	"packages/api/src/features/applications/prepare.ts",
	"packages/api/src/features/applications/resume-review.ts",
	"packages/api/src/features/applications/posting.ts",
	"packages/api/src/features/cover-letters/draft.ts",
];

/** A `limits.ts` beside a feature holds the numbers that stay fixed on purpose, each with its reason. */
const isLimitsModule = (path: string) => path.endsWith("/limits.ts");

/** Numbers other than 0 and 1 in code, leaving out types and index access like `parts[2]`. */
export function fixedNumbers(path: string, source: string): string[] {
	const found: string[] = [];
	walk(path, source, (node, ancestors) => {
		if (node.type !== "Literal" || typeof node.value !== "number" || node.value === 0 || node.value === 1) return;
		const parent = ancestors.at(-1);
		if (parent?.type === "MemberExpression" && parent.computed && parent.property === node) return;
		const inType = ancestors.some(
			(ancestor) =>
				ancestor.type.startsWith("TS") &&
				!["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"].includes(ancestor.type),
		);
		if (!inType) found.push(`${path}:${lineAt(source, node.start)} ${source.slice(node.start, node.end)}`);
	});
	return found;
}

const fix =
	"A fixed number on an AI path (a budget, time limit, count or cap) can't be adjusted. Make it an AI limit " +
	"(aiLimitsSchema in packages/schema/src/career.ts, read through careerService.aiLimits), or, if it must stay " +
	"fixed, move it to the feature's limits.ts with the reason.";

describe("no new fixed numbers on AI paths", () => {
	it("catches the built-in search's pacing gap from 7979884ef", () => {
		const source =
			"export const BUILTIN_SEARCH_GAP_MS = 1_000;\nconst last = parts[2];\ntype T = [1, 2];\nconst n = 0 + 1;\n";
		expect(fixedNumbers("service.ts", source)).toEqual(["service.ts:1 1_000"]);
	});

	it("doesn't add fixed numbers on the AI paths", () => {
		const files = [...sourceFiles(aiFolders, [".ts", ".tsx"]), ...aiFiles].filter(
			(path) => !isTestFile(path) && !isLimitsModule(path),
		);
		const findings = new Map(files.map((path) => [path, fixedNumbers(path, read(path))]));
		const problems = ratchet("ai-numbers", findings, fix);
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
