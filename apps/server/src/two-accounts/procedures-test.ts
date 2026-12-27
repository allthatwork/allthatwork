import type { Call } from "./run";
import { expect, it } from "vite-plus/test";
import { z } from "zod";
import { clientOf } from "./fixture";
import { inputSchemas } from "./procedures";
import { idPaths } from "./run";
import { procedures } from "./table";
import { twoAccounts } from "./world";

/** Request metadata that names nothing in an account. */
const NOT_IDS: Record<string, string> = {
	sessionId: "An editing session's name inside one document.",
};

const callOf =
	(path: string): Call =>
	(input, { account, headers, resHeaders, signal }) => {
		let target: unknown = clientOf(account, resHeaders, headers);
		for (const key of path.replace(/ \(.*\)$/, "").split(".")) target = (target as Record<string, unknown>)[key];
		return (target as (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>)(input, { signal });
	};

/**
 * Checks one half of the API's procedures, so each has a test file of its own and the two run beside each other. A name
 * is either before `career.o` in the alphabet or not, so none is left out.
 */
export function testProcedures(half: "first" | "second") {
	const paths = Object.keys(procedures).filter((path) => (path < "career.o" ? "first" : "second") === half);

	const { check } = twoAccounts();

	it.each(paths)("procedure %s", async (path) => {
		const entry = procedures[path];
		if (!entry) throw new Error("Not in the table");
		const { problems, covered } = await check(entry, callOf(path), (answer) => answer);
		const schema = inputSchemas.get(path.replace(/ \(.*\)$/, ""));
		const ids = schema ? idPaths(z.toJSONSchema(schema as z.ZodType, { io: "input", unrepresentable: "any" })) : [];
		const missed = ids.filter(
			(id) => !covered.has(id) && !(id in entry.notIds) && !((id.split(".").at(-1) ?? id) in NOT_IDS),
		);
		if (missed.length) problems.push(`no input tries these IDs: ${missed.join(", ")}`);
		expect(problems).toEqual([]);
	});
}
