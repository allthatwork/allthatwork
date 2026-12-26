import { isProcedure } from "@orpc/server";
import { restAliases } from "@reactive-resume/api/rest";
import router from "@reactive-resume/api/routers";

const handlerOf = (procedure: unknown) => (procedure as { "~orpc": { handler: unknown } })["~orpc"].handler;
const listed: [path: string, procedure: { "~orpc": { inputSchema?: unknown } }][] = [];
function list(node: object, path: string, known: ReadonlySet<unknown> = new Set()) {
	for (const [key, value] of Object.entries(node)) {
		const at = path ? `${path}.${key}` : key;
		if (!isProcedure(value)) list(value as object, at, known);
		else if (!known.has(handlerOf(value))) listed.push([at, value]);
	}
}
list(router, "");
// The REST API adds a few procedures of its own beside other addresses for the router's.
list(restAliases, "rest", new Set(listed.map(([, procedure]) => handlerOf(procedure))));
/** Every procedure of the API with the schema of its input, read from the router itself. */
export const inputSchemas = new Map(listed.map(([path, procedure]) => [path, procedure["~orpc"].inputSchema]));
