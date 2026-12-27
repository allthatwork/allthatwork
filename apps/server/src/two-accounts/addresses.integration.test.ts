import type { Entry } from "./entries";
import type { Web } from "./paths";
import type { Call } from "./run";
import { describe, expect, it, vi } from "vite-plus/test";
import { authRoutes, callMcp, callWeb, middleware, readWeb, registered, routes, toolOf } from "./outside";
import { authPaths, beforeRoutes, paths, resources, tools } from "./paths";
import { inputSchemas } from "./procedures";
import { procedures } from "./table";
import { twoAccounts } from "./world";

// Loaded first: the app's modules read their settings when they load.
await vi.hoisted(() => import("./environment"));

/** Tables no account owns a row in, and why. */
const SHARED_TABLES: Record<string, string> = {
	job_board: "Companies' public job boards, read once for everyone.",
	job_board_posting: "The postings on those boards.",
	jwks: "The server's signing keys.",
	verification: "Codes of sign-ins under way, found by the code.",
	oauth_client_assertion: "One-time IDs of signed client requests.",
	oauth_client_resource: "Which client may ask for which server.",
	oauth_resource: "The servers a client can ask for.",
};

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("one account can't reach another's data through an address", { timeout: 60_000 }, () => {
	const { check, tablesWithoutAlice } = twoAccounts();

	it("lists every procedure, address and tool in the table", () => {
		const compare = (what: string, real: string[], table: object) => {
			const names = Object.keys(table).map((name) => name.replace(/ \(.*\)$/, ""));
			return {
				[`${what} missing from the table`]: real.filter((name) => !names.includes(name)),
				[`${what} in the table that no longer exist`]: names.filter((name) => !real.includes(name)),
			};
		};
		expect(inputSchemas.size).toBeGreaterThan(250);
		const spelled = new Set([...Object.keys(tools), ...Object.keys(procedures).map(toolOf)]);
		expect({
			...compare("procedures", [...inputSchemas.keys()], procedures),
			...compare("addresses", routes, paths),
			...compare("middleware", middleware, beforeRoutes),
			"middleware in all": middleware.length,
			...compare("sign-in addresses", authRoutes, authPaths),
			...compare("resources and prompts", registered.resources, resources),
			"tools missing from the table": registered.tools.filter((name) => !spelled.has(name)),
			"tools in the table that no longer exist": Object.keys(tools).filter((name) => !registered.tools.includes(name)),
		}).toEqual({
			"procedures missing from the table": [],
			"procedures in the table that no longer exist": [],
			"addresses missing from the table": [],
			"addresses in the table that no longer exist": [],
			"middleware missing from the table": [],
			"middleware in the table that no longer exist": [],
			"middleware in all": Object.keys(beforeRoutes).length,
			"sign-in addresses missing from the table": [],
			"sign-in addresses in the table that no longer exist": [],
			"resources and prompts missing from the table": [],
			"resources and prompts in the table that no longer exist": [],
			"tools missing from the table": [],
			"tools in the table that no longer exist": [],
		});
	});

	it("gives Alice a row in every table an account owns", () => {
		const without = tablesWithoutAlice();
		expect(without.filter((table) => !(table in SHARED_TABLES))).toEqual([]);
		expect(Object.keys(SHARED_TABLES).filter((table) => !without.includes(table))).toEqual([]);
	});

	/**
	 * Checks an address by every method in its name, or by the one its note names, which another entry then leaves to it.
	 * `ALL` hands every method to one handler.
	 */
	const checkAddress = async (address: string, entry: Entry) => {
		const tried = new Set(["ALL"]);
		const call: Call = (input, caller) => {
			tried.add((input as Web).method ?? "GET");
			return callWeb(input, caller);
		};
		const { problems } = await check(entry, call, readWeb);
		const noted = /\(by (\w+)\)$/.exec(address)?.[1];
		const methods = noted ? [noted] : address.split(" ", 1).flatMap((names) => names.split(","));
		for (const method of methods)
			if (!tried.has(method) && !(`${address} (by ${method})` in { ...paths, ...authPaths }))
				problems.push(`no input tries ${method}`);
		return problems;
	};

	it.each(Object.entries(paths))("address %s", async (address, entry) => {
		expect(await checkAddress(address, entry)).toEqual([]);
	});

	it.each(Object.entries(authPaths).filter(([, entry]) => typeof entry !== "string"))(
		"sign-in address %s",
		async (address, entry) => {
			expect(await checkAddress(address, entry as Entry)).toEqual([]);
		},
	);

	it.each(Object.entries(resources))("MCP %s", async (_name, entry) => {
		expect((await check(entry, callMcp)).problems).toEqual([]);
	});
});
