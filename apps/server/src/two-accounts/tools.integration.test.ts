import type { Entry } from "./entries";
import { describe, expect, it, vi } from "vite-plus/test";
import { callTool, registered, toolOf } from "./outside";
import { tools } from "./paths";
import { procedures } from "./table";
import { useTwoAccounts } from "./world";

// Loaded first: the app's modules read their settings when they load.
await vi.hoisted(() => import("./environment"));

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("one account can't reach another's data through an MCP tool", { timeout: 60_000 }, () => {
	const { check } = useTwoAccounts();

	it.each(registered.tools)("tool %s", async (name) => {
		const spelled = tools[name] ?? Object.keys(procedures).find((path) => toolOf(path) === name);
		const entry = typeof spelled === "string" ? procedures[spelled] : spelled;
		if (!entry) throw new Error("Not in the table");
		// The MCP server answers nobody without an account, also what the API tells everyone.
		const signedIn: Entry =
			entry.kind === "public"
				? { ...entry, calls: entry.calls.map((call) => ({ ...call, nobody: "UNAUTHORIZED" })) }
				: entry;
		expect((await check(signedIn, callTool(name))).problems).toEqual([]);
	});
});
