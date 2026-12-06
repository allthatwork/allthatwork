import { describe, expect, it } from "vite-plus/test";
import { read, walk, type Node } from "./source";

const serverEnvFile = "packages/env/src/server.ts";
const testTasks = ["test", "test:coverage", "test:ci"] as const;

/**
 * Upstream's variables that miss a place, with the reason. The fork doesn't edit upstream's turbo.json for them; a
 * fork variable never goes here.
 */
const upstreamGaps: Record<string, { places: string[]; reason: string }> = {
	CLOUDFLARE: { places: [".env.example"], reason: "set by the Cloudflare build itself, never by hand" },
	OLACV_API_KEY: { places: testTasks.map((task) => `turbo.json ${task} env`), reason: "upstream's, no test reads it" },
	OPENAI_APPS_CHALLENGE_TOKEN: {
		places: testTasks.map((task) => `turbo.json ${task} env`),
		reason: "upstream's, no test reads it",
	},
	MCP_API_TOOLS: { places: testTasks.map((task) => `turbo.json ${task} env`), reason: "upstream's, no test reads it" },
};

/** The keys of the `server` object passed to `createEnv`. */
export function serverEnvKeys(source: string): string[] {
	const keys: string[] = [];
	walk(serverEnvFile, source, (node, ancestors) => {
		const parent = ancestors.at(-1);
		const call = ancestors.at(-3);
		if (
			node.type === "Property" &&
			parent?.type === "ObjectExpression" &&
			ancestors.at(-2)?.type === "Property" &&
			((ancestors.at(-2) as Node & { key: { name?: string } }).key.name ?? "") === "server" &&
			call?.type === "ObjectExpression" &&
			ancestors.at(-4)?.type === "CallExpression" &&
			((ancestors.at(-4) as Node & { callee: { name?: string } }).callee.name ?? "") === "createEnv"
		) {
			const key = (node as Node & { key: { name?: string; value?: string } }).key;
			const name = key.name ?? key.value;
			if (name) keys.push(name);
		}
	});
	return keys;
}

const matches = (patterns: string[], key: string) =>
	patterns.some((pattern) => (pattern.endsWith("*") ? key.startsWith(pattern.slice(0, -1)) : pattern === key));

type Turbo = { globalPassThroughEnv: string[]; tasks: Record<string, { env?: string[] }> };

/** One line per server variable missing from `.env.example`, turbo's pass-through list or a test task's env. */
export function missingEnv(keys: string[], envExample: string, turbo: Turbo, gaps = upstreamGaps): string[] {
	const documented = new Set([...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]));
	const problems: string[] = [];
	for (const key of keys) {
		const missing = [
			...(documented.has(key) ? [] : [".env.example"]),
			...(matches(turbo.globalPassThroughEnv, key) ? [] : ["turbo.json globalPassThroughEnv"]),
			...testTasks
				.filter((task) => !matches(turbo.tasks[task]?.env ?? [], key))
				.map((task) => `turbo.json ${task} env`),
		].filter((place) => !gaps[key]?.places.includes(place));
		if (missing.length > 0) {
			problems.push(
				`${key} is in ${serverEnvFile} but not in ${missing.join(", ")}. Add it there too: .env.example documents it ` +
					"for self-hosters, and turbo's strict env mode drops a variable that isn't listed.",
			);
		}
	}
	return problems;
}

describe("a server env var is listed in all three places", () => {
	it("catches upstream's MCP_API_TOOLS, added in 3c38165ae without reaching the test env", () => {
		const turbo: Turbo = {
			globalPassThroughEnv: ["MCP_*"],
			tasks: { test: { env: ["AI_*"] }, "test:coverage": { env: ["AI_*"] }, "test:ci": { env: ["AI_*"] } },
		};
		expect(missingEnv(["MCP_API_TOOLS"], "# MCP_API_TOOLS=all\n", turbo, {})).toEqual([
			"MCP_API_TOOLS is in packages/env/src/server.ts but not in turbo.json test env, turbo.json test:coverage env, " +
				"turbo.json test:ci env. Add it there too: .env.example documents it for self-hosters, and turbo's strict " +
				"env mode drops a variable that isn't listed.",
		]);
		expect(missingEnv(["AI_MODEL"], "# AI_MODEL=\n", { ...turbo, globalPassThroughEnv: ["AI_*"] }, {})).toEqual([]);
	});

	it("finds every key of the server schema", () => {
		const keys = serverEnvKeys(read(serverEnvFile));
		expect(keys).toEqual(expect.arrayContaining(["DATABASE_URL", "ENCRYPTION_SECRET", "WEB_SEARCH_BUILTIN"]));
		expect(keys.length).toBeGreaterThan(70);
	});

	it("holds for every server variable", () => {
		const keys = serverEnvKeys(read(serverEnvFile));
		const problems = missingEnv(keys, read(".env.example"), JSON.parse(read("turbo.json")) as Turbo);
		expect(problems, problems.join("\n")).toEqual([]);
		const stale = Object.keys(upstreamGaps).filter((key) => !keys.includes(key));
		expect(stale, `Drop ${stale.join(", ")} from upstreamGaps: the variable is gone.`).toEqual([]);
	});
});
