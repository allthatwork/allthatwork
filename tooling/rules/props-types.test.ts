import { describe, expect, it } from "vite-plus/test";
import { ratchet } from "./ratchet";
import { isTestFile, lineAt, read, sourceFiles, walk, type Node } from "./source";

const isComponentName = (name: unknown) => typeof name === "string" && /^[A-Z]/.test(name);

/** The props parameter's type when it is written inline: an object type, alone or in an intersection. */
function inlinePropsType(fn: Node): Node | undefined {
	const param = (fn.params as Node[] | undefined)?.[0];
	const type = (param?.typeAnnotation as Node | undefined)?.typeAnnotation as Node | undefined;
	if (type?.type === "TSTypeLiteral") return type;
	if (type?.type === "TSIntersectionType" && (type.types as Node[]).some((part) => part.type === "TSTypeLiteral")) {
		return type;
	}
	return undefined;
}

/** Components (functions with a capitalised name) whose props are typed inline instead of with a named type. */
export function inlineProps(path: string, source: string): string[] {
	const found: string[] = [];
	walk(path, source, (node, ancestors) => {
		if (
			node.type !== "FunctionDeclaration" &&
			node.type !== "ArrowFunctionExpression" &&
			node.type !== "FunctionExpression"
		) {
			return;
		}
		// The name: a function declaration's own, or the variable it is assigned to, through memo() or forwardRef().
		let name = (node.id as { name?: string } | null)?.name;
		if (!name) {
			const declarator = [...ancestors].reverse().find((ancestor) => ancestor.type !== "CallExpression");
			if (declarator?.type === "VariableDeclarator") name = (declarator.id as { name?: string }).name;
		}
		if (!isComponentName(name) || !inlinePropsType(node)) return;
		found.push(`${path}:${lineAt(source, node.start)} ${name}`);
	});
	return found;
}

const fix =
	"Give the component a named props type (`type FooProps = { ... }`, then `function Foo({ ... }: FooProps)`) " +
	"instead of typing its props inline.";

describe("components use a named props type", () => {
	it("catches props typed inline, as in the resume length field from e9899f192", () => {
		const source =
			"export function ResumeLengthField({ className }: { className?: string }) { return null; }\n" +
			"function Row({ label }: { label: string }) { return <p>{label}</p>; }\n" +
			"const Cell = ({ id }: { id: string } & Base) => <td>{id}</td>;\n" +
			"type ChipProps = { text: string };\nfunction Chip({ text }: ChipProps) { return <span>{text}</span>; }\n" +
			"const toRow = ({ id }: { id: string }) => id;\n";
		expect(inlineProps("a.tsx", source)).toEqual(["a.tsx:1 ResumeLengthField", "a.tsx:2 Row", "a.tsx:3 Cell"]);
	});

	it("doesn't add inline props types", () => {
		const folders = ["apps/web/src", "apps/server/src", "packages"];
		const files = sourceFiles(folders, [".tsx"]).filter((path) => !isTestFile(path) && path.includes("/src/"));
		const findings = new Map(files.map((path) => [path, inlineProps(path, read(path))]));
		const problems = ratchet("props-types", findings, fix);
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
