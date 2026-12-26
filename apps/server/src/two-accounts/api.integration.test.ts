import type { Call } from "./run";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { clientOf } from "./fixture";
import { inputSchemas } from "./procedures";
import { idPaths } from "./run";
import { procedures } from "./table";
import { useTwoAccounts } from "./world";

// Loaded first: the app's modules read their settings when they load.
await vi.hoisted(() => import("./environment"));

/** Request metadata that names nothing in an account. */
const NOT_IDS: Record<string, string> = {
	"aiOperationIds[]": "Lineage of AI requests, kept as text and looked up in the caller's own usage only.",
	sessionId: "An editing session's name inside one document.",
};

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("one account can't reach another's data through the API", { timeout: 60_000 }, () => {
	const { check } = useTwoAccounts();
	const callOf =
		(path: string): Call =>
		(input, { account, headers, resHeaders, signal }) => {
			let target: unknown = clientOf(account, resHeaders, headers);
			for (const key of path.split(".")) target = (target as Record<string, unknown>)[key];
			return (target as (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>)(input, { signal });
		};

	it.each(Object.keys(procedures))("procedure %s", async (path) => {
		const entry = procedures[path];
		if (!entry) throw new Error("Not in the table");
		const { problems, covered } = await check(entry, callOf(path));
		const schema = inputSchemas.get(path);
		const ids = schema ? idPaths(z.toJSONSchema(schema as z.ZodType, { io: "input", unrepresentable: "any" })) : [];
		const missed = ids.filter(
			(id) => !covered.has(id) && !(id in entry.notIds) && !((id.split(".").at(-1) ?? id) in NOT_IDS),
		);
		if (missed.length) problems.push(`no input tries these IDs: ${missed.join(", ")}`);
		expect(problems).toEqual([]);
	});
});
