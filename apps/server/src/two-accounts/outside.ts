import type { Web } from "./paths";
import type { Call } from "./run";
import type { RouterClient } from "@orpc/server";
import type { MCP_ROUTER } from "@reactive-resume/mcp";
import type { Hono } from "hono";
import { ORPCError } from "@orpc/server";
import { auth } from "@reactive-resume/auth/config";
import { registerParityTools, registerPrompts, registerResources, registerTools } from "@reactive-resume/mcp";
import { createApp } from "../http/app";
import { asText } from "./harness";

const APP = "http://localhost:3000";
const app = createApp({
	serveStatic: false,
	// The web app isn't built for this test; its shell holds nothing of an account.
	readWebFile: (path) =>
		path.endsWith("index.html")
			? Promise.resolve("<html><head></head><body></body></html>")
			: Promise.reject(new Error("Not built")),
}) as unknown as Hono;

/** Every route the server answers outside the router, middleware for all of them left out. */
export const routes = [...new Set(app.routes.map(({ path }) => path))];

/** Every address of the sign-in library that a request can reach. */
export const authRoutes = [
	...new Set(
		Object.values(auth.api).flatMap((endpoint) => {
			const { path, options } = endpoint as { path?: string; options?: { metadata?: { SERVER_ONLY?: boolean } } };
			const { disabledPaths = [] } = auth.options as { disabledPaths?: string[] };
			return !path || options?.metadata?.SERVER_ONLY || disabledPaths.includes(path) ? [] : [path];
		}),
	),
];

/** The names of what the MCP server registers, read by handing it a server that only writes them down. */
export const registered = (() => {
	const names = { tools: [] as string[], resources: [] as string[] };
	const server = {
		registerTool: (name: string) => names.tools.push(name),
		registerPrompt: (name: string) => names.resources.push(name),
		registerResource: (name: string) => names.resources.push(name),
	} as unknown as Parameters<typeof registerTools>[0];
	const none = {} as RouterClient<typeof MCP_ROUTER>;
	registerTools(server, none, new Headers());
	registerParityTools(server, none, new Headers(), {} as Parameters<typeof registerParityTools>[3]);
	registerResources(server, none);
	registerPrompts(server, none);
	return names;
})();

const CODES: Record<number, string> = {
	400: "BAD_REQUEST",
	401: "UNAUTHORIZED",
	403: "FORBIDDEN",
	404: "NOT_FOUND",
	405: "METHOD_NOT_SUPPORTED",
	409: "CONFLICT",
	410: "GONE",
	413: "PAYLOAD_TOO_LARGE",
	422: "UNPROCESSABLE_CONTENT",
	429: "TOO_MANY_REQUESTS",
};

async function send(web: Web, { account, headers, signal }: Parameters<Call>[1]) {
	const { path, method = "GET", body, origin = APP, key = false } = web;
	const sent = new Headers({ origin, ...headers, ...web.headers });
	if (body) sent.set("content-type", "application/json");
	if (account) sent.set(key ? "x-api-key" : "cookie", key ? account.apiKey : account.cookie);
	return await app.request(
		new Request(`${origin}${path}`, { method, headers: sent, signal, ...(body ? { body: JSON.stringify(body) } : {}) }),
	);
}

/** An answer as the harness reads it: an error status is thrown with everything the answer held. */
async function answerOf(response: Response) {
	const text = await asText(new Uint8Array(await response.arrayBuffer()));
	const answer = { headers: response.headers, body: text, read: await asText(text) };
	if (response.status < 400) return answer;
	// A plain "bad request" says too little: the body names the reason.
	const reason = response.status === 400 && /^\{.*"code":"(\w+)"/s.exec(text)?.[1];
	const code = reason || (CODES[response.status] ?? "INTERNAL_SERVER_ERROR");
	throw new ORPCError(code, { message: `${response.status} ${text.slice(0, 300)}`, data: answer });
}

/** Sends one HTTP request. */
export const callWeb: Call = async (input, caller) => answerOf(await send(input as Web, caller));

/** An input as JSON: dates as text, files as the object the tools take. */
async function wire(value: unknown): Promise<unknown> {
	if (value instanceof Date) return value.toISOString();
	if (value instanceof File)
		return {
			name: value.name,
			contentType: value.type || "application/octet-stream",
			dataBase64: Buffer.from(await value.arrayBuffer()).toString("base64"),
		};
	if (Array.isArray(value)) return Promise.all(value.map(wire));
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await wire(item)] as const)),
	);
}

type Rpc = {
	error?: { message: string; data?: { code?: string } };
	result?: { isError?: boolean; content?: { text?: string }[] };
};

/** A tool's error is text for a model. Its hint says which kind of refusal it was. */
const HINTS: [RegExp, string][] = [
	[/Hint: Not found/, "NOT_FOUND"],
	[/Hint: Not allowed/, "FORBIDDEN"],
	[/Hint: Reread the document/, "CONFLICT"],
	[/Hint: Invalid request/, "BAD_REQUEST"],
	[/Hint: Reconnect/, "UNAUTHORIZED"],
	[/Unexpected failure/, "INTERNAL_SERVER_ERROR"],
	[/Invalid (?:input|arguments)|validation/i, "INVALID_INPUT"],
];

/** Sends one request to the MCP server, as an outside agent with an API key does. */
export const callMcp: Call = async (input, caller) => {
	const response = await send(
		{
			path: "/mcp",
			method: "POST",
			key: true,
			body: { jsonrpc: "2.0", id: 1, ...(input as object) },
			headers: { accept: "application/json, text/event-stream" },
		},
		caller,
	);
	const answer = await answerOf(response);
	const { error, result } = JSON.parse(answer.body) as Rpc;
	if (error) throw new ORPCError(error.data?.code ?? "INVALID_INPUT", { message: error.message, data: answer });
	if (result?.isError) {
		const message = result.content?.map(({ text }) => text).join("\n") ?? "";
		const code = HINTS.find(([hint]) => hint.test(message))?.[1] ?? "REFUSED";
		throw new ORPCError(code, { message, data: answer });
	}
	return answer;
};

/** Calls one tool of the MCP server with a procedure's input. */
export const callTool =
	(name: string): Call =>
	async (input, caller) => {
		const args = (await wire(input ?? {})) as Record<string, unknown>;
		const file = args.file as { name: string; data?: string } | undefined;
		if (file?.data) args.file = { name: file.name, contentType: "application/octet-stream", dataBase64: file.data };
		return callMcp({ method: "tools/call", params: { name, arguments: args } }, caller);
	};

/** The name of the tool that runs a procedure. */
export const toolOf = (path: string) =>
	`api_${path
		.replaceAll(".", "_")
		.replace(/([a-z])([A-Z])/g, "$1_$2")
		.toLowerCase()}`;
