import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { PARITY_TOOL_META } from "./parity";
import { TOOL_META } from "./tool-meta";

describe("tool annotations", () => {
	it("keeps reviewer justifications aligned with every registered tool", () => {
		const review = readFileSync(new URL("./fixtures/tool-annotations.md", import.meta.url), "utf8");
		const rows = new Map(
			[
				...review.matchAll(
					/^\| `([^`]+)` +\| (true|false) +\| (true|false) +\| (true|false) +\| (true|false) +\| (.+?) +\|$/gm,
				),
			].map(
				([, name, readOnly, destructive, idempotent, openWorld, reason]) =>
					[
						name,
						{
							annotations: {
								readOnlyHint: readOnly === "true",
								destructiveHint: destructive === "true",
								idempotentHint: idempotent === "true",
								openWorldHint: openWorld === "true",
							},
							reason,
						},
					] as const,
			),
		);
		const tools = { ...TOOL_META, ...PARITY_TOOL_META };
		expect([...rows.keys()].sort()).toEqual(Object.keys(tools).sort());
		for (const [name, tool] of Object.entries(tools)) {
			const row = rows.get(name);
			expect(tool.annotations, name).toMatchObject(row?.annotations ?? {});
			expect(row?.reason?.length, name).toBeGreaterThan(40);
		}
	});

	it("names only tools that exist in a tool's description", () => {
		const tools = { ...TOOL_META, ...PARITY_TOOL_META };
		const named = Object.entries(tools).flatMap(([name, { description }]) =>
			[...description.matchAll(/\bapi_[a-z_]+/g)].map(([other]) => ({ name, other })),
		);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter(({ other }) => !(other in tools))).toEqual([]);
	});
});
