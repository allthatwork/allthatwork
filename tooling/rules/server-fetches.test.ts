import type { Node } from "./source";
import { describe, expect, it } from "vite-plus/test";
import { isTestFile, lineAt, read, sourceFiles, walk } from "./source";

const serverFolders = [
	"packages/api/src",
	"packages/auth/src",
	"packages/pdf/src",
	"packages/fonts/src",
	"packages/email/src",
	"packages/import/src",
	"packages/docx/src",
	"packages/odt/src",
	"packages/mcp/src",
	"packages/db/src",
	"packages/utils/src",
	"packages/ai/src",
	"packages/resume/src",
	"packages/schema/src",
	"packages/env/src",
	"apps/server/src",
];

type Allowance = { uses: number; reason: string };

/** Files that may open connections themselves, with how many uses each has and why its addresses are safe. */
const allowed: Record<string, Allowance> = {
	"packages/api/src/features/ai/url-policy.ts": {
		uses: 1,
		reason:
			"aiTransport() picks fetchPatiently only for the server's own connection or with the unsafe flag, both the operator's choice.",
	},
	"packages/api/src/features/auth/apple-revocation.ts": {
		uses: 1,
		reason: "Apple's fixed address, redirects refused.",
	},
	"packages/api/src/features/boards/ats.ts": {
		uses: 1,
		reason: "The job boards' fixed hosts with the board name encoded, redirects refused.",
	},
	"packages/api/src/features/custom-domain/suggestion.ts": {
		uses: 1,
		reason: "OlaCV's fixed address; the domain names go in the body.",
	},
	"packages/api/src/features/statistics/service.ts": {
		uses: 1,
		reason: "GitHub's fixed address for the star count.",
	},
	"packages/api/src/features/web-access/builtin.ts": {
		uses: 1,
		reason: "The guarded page reader itself: public HTTPS hosts, checked again on connecting and on each redirect.",
	},
	"packages/api/src/features/web-access/transport.ts": {
		uses: 1,
		reason: "The search services' fixed addresses, or the operator's from the environment, redirects refused.",
	},
	"packages/pdf/src/browser.tsx": {
		uses: 1,
		reason: "Runs in the browser and loads the app's own wasm file.",
	},
	"packages/pdf/src/forme/fonts.ts": {
		uses: 2,
		reason: "Font files from the catalog's fixed hosts or the operator's mirror; a resume only names a family.",
	},
	"packages/pdf/src/forme/images.node.ts": {
		uses: 2,
		reason:
			"The guarded picture reader itself: public hosts, checked again on connecting and on each redirect, or our own uploads.",
	},
	"packages/pdf/src/forme/images.ts": {
		uses: 1,
		reason: "The browser's picture reader; on the server readServerImage only passes it data: addresses.",
	},
	"packages/pdf/src/test/font-cache.ts": {
		uses: 2,
		reason: "Test setup that caches font downloads; it never runs on a server.",
	},
	"packages/utils/src/url-security.node.ts": {
		uses: 6,
		reason:
			"The guards themselves: the socket imports behind fetchPublic, and fetch on Cloudflare Workers. Also fetchPatiently, which hands a redirect to fetch and whose own uses are counted.",
	},
};

const fix =
	"The server may only fetch an address a user controls through fetchPublic, readBuiltinPage or readServerImage. " +
	"If this address is fixed or set by the operator, add the file to the list with the reason.";

/** Only a file with one of these words is parsed, which keeps the rule fast on a busy machine. */
const worthParsing = /\bfetch(?:Patiently)?\b|\bhttps?\b|\bhttp2\b|\bundici\b/;
const connectionModule = /^(?:(?:node:)?(?:https?|http2)|undici(?:\/.*)?)$/;
/** Our own fetch for the operator's addresses. It checks none, so it counts wherever a file takes it from its module. */
const unguarded = "fetchPatiently";
const globalObjects = new Set(["globalThis", "global", "window", "self"]);
/** `TS…` nodes that hold running code; every other one is a type. */
const runtimeTypeScript = new Set([
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSNonNullExpression",
	"TSInstantiationExpression",
	"TSTypeAssertion",
	"TSParameterProperty",
]);
const wrappers = new Set([
	"ParenthesizedExpression",
	"ChainExpression",
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSNonNullExpression",
	"TSTypeAssertion",
]);

const child = (node: Node | undefined, key: string) => node?.[key] as Node | null | undefined;
const isFunction = (node: Node) => /^(?:Function(?:Declaration|Expression)|ArrowFunctionExpression)$/.test(node.type);
const isBlock = (node: Node) =>
	isFunction(node) || /^(?:Program|BlockStatement|For\w*Statement|SwitchStatement|StaticBlock)$/.test(node.type);

function unwrap(node: Node | null | undefined): Node | null | undefined {
	let inner = node;
	while (inner && wrappers.has(inner.type)) inner = child(inner, "expression");
	return inner;
}

/** The value of a string literal, or of a template literal without placeholders. */
function text(node: Node | null | undefined): string | undefined {
	if (node?.type === "Literal" && typeof node.value === "string") return node.value;
	const [part, ...rest] = node?.type === "TemplateLiteral" ? (node.quasis as { value: { cooked: string } }[]) : [];
	return rest.length === 0 ? part?.value.cooked : undefined;
}

const keyName = (key: Node | null | undefined, computed: unknown) =>
	key?.type === "Identifier" && !computed ? (key.name as string) : text(key);

/** The part of the file where a name is declared by `node`, or nothing when `node` only uses the name. */
function declaredIn(node: Node, ancestors: Node[]): Node | undefined {
	let index = ancestors.length - 1;
	let binding = node;
	for (; index >= 0; index--) {
		const parent = ancestors[index] as Node;
		const inPattern =
			(parent.type === "Property" && parent.value === binding && ancestors[index - 1]?.type === "ObjectPattern") ||
			parent.type === "ObjectPattern" ||
			parent.type === "ArrayPattern" ||
			parent.type === "RestElement" ||
			(parent.type === "AssignmentPattern" && parent.left === binding) ||
			parent.type === "TSParameterProperty";
		if (!inPattern) break;
		binding = parent;
	}
	const parent = ancestors[index];
	const outer = ancestors.slice(0, index);
	if (!parent) return undefined;
	if (parent.type.startsWith("Import") && parent.local === binding) return ancestors[0];
	if (parent.type === "CatchClause" && parent.param === binding) return parent;
	if (isFunction(parent) && (parent.params as Node[]).includes(binding)) return parent;
	if (/^(?:Function|Class)Expression$/.test(parent.type) && parent.id === binding) return parent;
	if (/^(?:Function|Class)Declaration$/.test(parent.type) && parent.id === binding) return outer.findLast(isBlock);
	if (parent.type === "VariableDeclarator" && parent.id === binding) {
		const byFunction = outer.at(-1)?.kind === "var";
		return outer.findLast(
			byFunction ? (node) => isFunction(node) || /^(?:Program|StaticBlock)$/.test(node.type) : isBlock,
		);
	}
	return undefined;
}

/**
 * Every way a file opens connections itself: the global `fetch`, called or passed on, Node's HTTP modules, and our own
 * fetch that checks no address.
 */
export function serverFetches(path: string, source: string): string[] {
	if (!worthParsing.test(source)) return [];
	const uses: { name: string; at: number; found: string }[] = [];
	const declared: { name: string; scope: Node }[] = [];

	const useModule = (node: Node, module: Node | null | undefined) => {
		const name = text(module);
		if (name && connectionModule.test(name)) uses.push({ name: "", at: node.start, found: `imports ${name}` });
	};
	const useGlobalObject = (node: Node, object: Node | null | undefined) => {
		const name = unwrap(object)?.name;
		if (typeof name === "string" && globalObjects.has(name)) {
			uses.push({ name, at: node.start, found: `uses ${name}.fetch` });
		}
	};

	walk(path, source, (node, ancestors) => {
		if (node.type === "Identifier" && node.name !== "fetch" && !globalObjects.has(node.name as string)) return;
		const parent = ancestors.at(-1);
		const isType = ancestors.some(
			(ancestor) =>
				ancestor.declare === true || (ancestor.type.startsWith("TS") && !runtimeTypeScript.has(ancestor.type)),
		);

		if (isType) return;

		if (/^(?:Import|ExportNamed|ExportAll)Declaration$/.test(node.type)) {
			const names = (node.specifiers ?? []) as Node[];
			const onlyTypes =
				node.importKind === "type" ||
				node.exportKind === "type" ||
				(names.length > 0 && names.every((name) => name.importKind === "type" || name.exportKind === "type"));
			if (!onlyTypes) useModule(node, child(node, "source"));
		}
		// import { fetchPatiently }, export { fetchPatiently } from, module.fetchPatiently and const { fetchPatiently } = module.
		if (
			(node.type === "ImportSpecifier" && keyName(child(node, "imported"), false) === unguarded) ||
			(node.type === "ExportSpecifier" && parent?.source && keyName(child(node, "local"), false) === unguarded) ||
			(node.type === "MemberExpression" && keyName(child(node, "property"), node.computed) === unguarded) ||
			(node.type === "Property" &&
				parent?.type === "ObjectPattern" &&
				keyName(child(node, "key"), node.computed) === unguarded)
		) {
			uses.push({ name: "", at: node.start, found: `uses ${unguarded}` });
		}
		if (node.type === "ImportExpression") useModule(node, child(node, "source"));
		if (node.type === "CallExpression") {
			const callee = unwrap(child(node, "callee"));
			const name =
				callee?.type === "MemberExpression" ? keyName(child(callee, "property"), callee.computed) : callee?.name;
			if (name === "require" || name === "getBuiltinModule") useModule(node, (node.arguments as Node[])[0]);
		}

		if (node.type === "MemberExpression" && keyName(child(node, "property"), node.computed) === "fetch") {
			useGlobalObject(node, child(node, "object"));
		}
		// const { fetch } = globalThis, also as a default or an assignment.
		if (
			node.type === "Property" &&
			parent?.type === "ObjectPattern" &&
			keyName(child(node, "key"), node.computed) === "fetch"
		) {
			const holder = ancestors.at(-2);
			useGlobalObject(node, child(holder, "init") ?? child(holder, "right"));
		}

		if (node.type !== "Identifier") return;
		const name = node.name as string;
		const scope = declaredIn(node, ancestors);
		if (scope) {
			declared.push({ name, scope });
			return;
		}
		const isName = (parent?.key === node || parent?.property === node) && !parent.computed;
		if (name === "fetch" && !isName && !/^(?:Import|Export)\w*Specifier$/.test(parent?.type ?? "")) {
			uses.push({ name, at: node.start, found: "uses the global fetch" });
		}
	});

	return uses
		.filter(
			({ name, at }) =>
				!declared.some((local) => local.name === name && local.scope.start <= at && at < local.scope.end),
		)
		.sort((a, b) => a.at - b.at)
		.map(({ at, found }) => `${path}:${lineAt(source, at)} ${found}`);
}

/** One line per file whose uses differ from its number in `list`. */
export function fetchProblems(findings: Map<string, string[]>, list: Record<string, Allowance>): string[] {
	return [...new Set([...findings.keys(), ...Object.keys(list)])].flatMap((path) => {
		const lines = findings.get(path) ?? [];
		const uses = list[path]?.uses ?? 0;
		if (lines.length > uses) {
			return [`${path}: ${lines.length} uses, ${uses} allowed. ${fix}${lines.map((line) => `\n  ${line}`).join("")}`];
		}
		if (lines.length < uses) {
			return [
				`${path}: ${lines.length} uses, ${uses} allowed. Lower its number in the list in server-fetches.test.ts to ` +
					`${lines.length}, or remove the file at 0.`,
			];
		}
		return [];
	});
}

const checkedFiles = () => sourceFiles(serverFolders, [".ts", ".tsx"]).filter((path) => !isTestFile(path));

describe("the server fetches addresses users control only through the guards", () => {
	it.each([
		["a call", "export const read = (url: string) => fetch(url);", "uses the global fetch"],
		["globalThis.fetch", "await globalThis.fetch(url);", "uses globalThis.fetch"],
		["globalThis.fetch behind a cast", '(globalThis as any)?.["fetch"](url);', "uses globalThis.fetch"],
		["Node's other names for it", "await global.fetch(url);", "uses global.fetch"],
		["fetch taken off globalThis", "const { fetch: get } = globalThis;", "uses globalThis.fetch"],
		["fetch passed on", "createClient({ fetch });", "uses the global fetch"],
		["fetch passed under another name", "createClient({ transport: fetch });", "uses the global fetch"],
		["fetch assigned", "const transport = custom ?? fetch;", "uses the global fetch"],
		["fetch as a parameter's default", "const read = (get = fetch) => get(url);", "uses the global fetch"],
		["fetch as a constructor's default", "class A { constructor(private get = fetch) {} }", "uses the global fetch"],
		[
			"a fetch outside the function that has its own",
			"const a = (fetch) => fetch(1); fetch(url);",
			"uses the global fetch",
		],
		["a fetch TypeScript is told about", "declare const fetch: any; fetch(url);", "uses the global fetch"],
	])("reports %s", (_, source, found) => {
		expect(serverFetches("service.ts", source)).toEqual([`service.ts:1 ${found}`]);
	});

	it.each(["http", "https", "node:http", "node:https", "http2", "node:http2", "undici"])(
		"reports imports of %s",
		(name) => {
			const found = [`service.ts:1 imports ${name}`];
			expect(serverFetches("service.ts", `import { request } from "${name}";`)).toEqual(found);
			expect(serverFetches("service.ts", `export { request } from "${name}";`)).toEqual(found);
			expect(serverFetches("service.ts", `const client = await import("${name}");`)).toEqual(found);
			expect(serverFetches("service.ts", `const client = require("${name}");`)).toEqual(found);
		},
	);

	it.each([
		["imported", 'import { fetchPatiently } from "./guards";'],
		["imported under another name", 'import { fetchPatiently as get } from "./guards";'],
		["passed on by a re-export", 'export { fetchPatiently as get } from "./guards";'],
		["read off the module", "await guards.fetchPatiently(url);"],
		["taken off the module", 'const { fetchPatiently: get } = await import("./guards");'],
	])("reports the fetch that checks no address, %s", (_, source) => {
		expect(serverFetches("service.ts", source)).toEqual(["service.ts:1 uses fetchPatiently"]);
	});

	it.each([
		["a method named fetch", "class Worker { async fetch(request: Request) {} }"],
		["a property named fetch", "export const app = { fetch: handler };\nawait app.fetch(request);"],
		[
			"a type",
			'type Get = typeof fetch;\nexport let get: { fetch?: typeof fetch };\nimport type { Server } from "node:http";',
		],
		["a local variable", "const { fetch } = createClient();\nawait fetch(url);"],
		["a local function", "function read() { return fetch(url); }\nfunction fetch(url: string) {}"],
		["an imported function", 'import { fetch } from "./guarded";\nawait fetch(url);'],
		[
			"a parameter",
			"const read = (fetch: Fetcher) => fetch(url);\nfunction get({ fetch }: Options) { return fetch(url); }",
		],
	])("doesn't report %s", (_, source) => {
		expect(serverFetches("service.ts", source)).toEqual([]);
	});

	it("fails a file with more uses than its number, and asks for a lower number at fewer", () => {
		const list = { "a.ts": { uses: 1, reason: "Fixed." }, "gone.ts": { uses: 1, reason: "Fixed." } };
		const findings = (count: number) =>
			new Map([["a.ts", Array.from({ length: count }, (_, at) => `a.ts:${at + 1} uses it`)]]);
		expect(fetchProblems(findings(1), { "a.ts": list["a.ts"] })).toEqual([]);
		expect(fetchProblems(findings(2), { "a.ts": list["a.ts"] })).toEqual([
			`a.ts: 2 uses, 1 allowed. ${fix}\n  a.ts:1 uses it\n  a.ts:2 uses it`,
		]);
		expect(fetchProblems(findings(1), {})).toEqual([`a.ts: 1 uses, 0 allowed. ${fix}\n  a.ts:1 uses it`]);
		expect(fetchProblems(findings(1), list)).toEqual([
			expect.stringContaining("gone.ts: 0 uses, 1 allowed. Lower its number"),
		]);
	});

	it("holds in every package the server runs", () => {
		const problems = fetchProblems(
			new Map(checkedFiles().map((path) => [path, serverFetches(path, read(path))])),
			allowed,
		);
		expect(problems, problems.join("\n")).toEqual([]);
	});

	it("fails when a plain fetch is added to any API feature file", () => {
		const files = checkedFiles().filter((path) => path.startsWith("packages/api/src/features/"));
		expect(files.length).toBeGreaterThan(100);
		const missed = files.filter((path) => {
			const source = `${read(path)}\nexport const added = (url: string) => fetch(url);\n`;
			return (
				fetchProblems(new Map([[path, serverFetches(path, source)]]), {
					[path]: allowed[path] ?? { uses: 0, reason: "" },
				}).length !== 1
			);
		});
		expect(missed).toEqual([]);
	});
});
