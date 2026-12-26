import type { Caller, Ids, Make, Open, OwnedOptions } from "./entries";
import type { Account, Client } from "./fixture";
import type { snapshot, startAiStandIn } from "./harness";
import type { Pool } from "pg";
import { ORPCError } from "@orpc/server";
import { ALICE, clientOf, idOf } from "./fixture";
import { asText, findAlice, idle, REPLY } from "./harness";

export type World = {
	alice: Account;
	bob: Account;
	pool: Pool;
	saved: Awaited<ReturnType<typeof snapshot>>;
	ai: Awaited<ReturnType<typeof startAiStandIn>>;
};

/** Calls one endpoint with an input, as an account or as nobody. */
export type Call = (
	input: unknown,
	caller: {
		account: Account | null;
		headers: Record<string, string>;
		/** Collects the headers of the answer. */
		resHeaders: Headers;
		/** Ends a stream once it was read. */
		signal: AbortSignal;
	},
) => Promise<unknown>;

type Result = { code: string; detail: string; text: string; changed: string[]; problems: string[] };

const REFUSED = ["NOT_FOUND", "FORBIDDEN"];
const OK = "OK";

/** Every ID at once, beside the position of one. */
const ALL = -1;

/** Makes the caller's IDs for an input, giving Alice's for the ID at `target` or for `ALL`, and records what it gave. */
function idsFor(target: number | null) {
	const asked: string[] = [];
	const given: string[] = [];
	const next = (name: string) => {
		const who = target === ALL || asked.length === target ? "alice" : "bob";
		asked.push(name);
		const value = idOf(who, name);
		given.push(value);
		return value;
	};
	const ids: Ids = Object.assign(next, {
		list: (name: string) => {
			const value = next(name);
			const mine = idOf("bob", name);
			return value === mine ? [mine] : [mine, value];
		},
	});
	return { ids, asked, given };
}

/** The paths in an input that hold one of these values, such as `items[].companyId`. */
function pathsOf(input: unknown, values: ReadonlySet<string>, path = ""): string[] {
	if (typeof input === "string") return [...values].some((value) => input.includes(value)) ? [path] : [];
	if (Array.isArray(input)) return input.flatMap((item) => pathsOf(item, values, `${path}[]`));
	if (!input || typeof input !== "object" || input instanceof Blob || input instanceof Date) return [];
	return Object.entries(input).flatMap(([key, item]) => pathsOf(item, values, path ? `${path}.${key}` : key));
}

async function attempt(
	world: World,
	call: Call,
	input: unknown,
	account: Account | null,
	{
		headers = {},
		sent = [],
		kept = [],
		counts = [],
		keepsFiles,
		reads = [],
	}: {
		headers?: Record<string, string> | undefined;
		sent?: string[];
		/** The IDs among them that a row of Bob's may hold as text. */
		kept?: string[];
		counts?: string[];
		keepsFiles?: string | undefined;
		reads?: ((client: Client) => Promise<unknown>[])[];
	} = {},
): Promise<Result> {
	const { alice, pool, saved, ai } = world;
	ai.requests.length = 0;
	const resHeaders = new Headers();
	const stream = new AbortController();
	let code = OK;
	let detail = "";
	let text = "";
	try {
		text = await asText(await call(input, { account, headers, resHeaders, signal: stream.signal }));
	} catch (error) {
		// What the caller gets to see of an error: the server replaces any other error with a plain 500.
		if (error instanceof ORPCError) {
			code = error.code;
			detail = error.message;
			text = `${error.message}\n${await asText(error.data)}`;
		} else {
			code = "INTERNAL_SERVER_ERROR";
			detail = error instanceof Error ? `${error.stack?.slice(0, 900)} ${String(error.cause ?? "")}` : String(error);
		}
	}
	stream.abort();
	text += `\n${await asText(resHeaders)}`;
	await idle(pool);

	const problems: string[] = [];
	for (const [index, answer] of (
		await Promise.allSettled(reads.flatMap((read) => read(clientOf(account))))
	).entries()) {
		const found = findAlice(
			await asText(answer.status === "fulfilled" ? answer.value : answer.reason),
			alice.secrets,
			sent,
		);
		if (found) problems.push(`the ID led to Alice's data in the next read ${index + 1}: …${found}…`);
		if (answer.status === "rejected") problems.push(`the next read ${index + 1} failed: ${String(answer.reason)}`);
	}
	await idle(pool);
	const leak = findAlice(text, alice.secrets, sent);
	if (leak) problems.push(`the answer holds Alice's data: …${leak}…`);
	const changes = await saved.changes();
	for (const { table, side, row } of changes) {
		if (counts.includes(table)) continue;
		const found = side === "gone" ? row.search(ALICE) >= 0 && row : findAlice(row, [], kept);
		if (found)
			problems.push(
				`${side === "gone" ? "Alice's row changed" : "a new row holds Alice's data"} in ${table}: …${found.slice(0, 300)}…`,
			);
	}
	const files = await saved.fileChanges();
	for (const key of files)
		if (ALICE.test(key) && !(keepsFiles && key.startsWith(keepsFiles))) problems.push(`Alice's file changed: ${key}`);
	for (const { path, body } of ai.requests) {
		const found = findAlice(`${path} ${await asText(body)}`, alice.secrets, sent);
		if (found) problems.push(`the AI provider got Alice's data: …${found}…`);
	}
	const changed = [...new Set(changes.map(({ table }) => table))];
	await saved.restore(changed);
	await saved.restoreFiles(files);
	return { code, detail, text, changed, problems };
}

/** Everything wrong with an endpoint that takes the IDs of things an account owns, or works on the caller's data. */
export async function checkOwned(world: World, call: Call, inputs: Make[], options: OwnedOptions) {
	const { bob } = world;
	const caller: Caller = { account: bob, client: clientOf(bob), bob: clientOf(bob) };
	const problems: string[] = [];
	const covered = new Set<string>();
	const used = new Set<string>();
	world.ai.state.reply = options.ai ?? REPLY;
	for (const [index, make] of inputs.entries()) {
		const name = inputs.length > 1 ? `input ${index + 1}` : "the input";
		const mine = idsFor(null);
		const input = await make(mine.ids, caller);
		const headers = await options.headers?.(mine.ids, caller);
		for (const path of pathsOf(input, new Set(mine.given))) covered.add(path);

		// Bob's own IDs first: when that call works, a refusal below is about Alice's ID and nothing else.
		const control = await attempt(world, call, input, bob, { headers });
		problems.push(...control.problems.map((problem) => `with Bob's own IDs, ${name}: ${problem}`));
		const expected = options.control?.[0] ?? OK;
		if (control.code !== expected)
			problems.push(`${name} with Bob's own IDs answered ${control.code} instead of ${expected}: ${control.detail}`);

		const nobody = await attempt(world, call, input, null, { headers });
		problems.push(...nobody.problems.map((problem) => `without an account, ${name}: ${problem}`));
		const stranger = options.nobody ?? "UNAUTHORIZED";
		if (nobody.code !== stranger)
			problems.push(`${name} without an account answered ${nobody.code} instead of ${stranger}: ${nobody.detail}`);

		for (const name of mine.asked) used.add(name);
		// Each ID alone, so no other one can be the reason of a refusal; then all of them, as they belong together: a
		// version of Alice's with the document it is a version of.
		const targets = [...mine.asked.keys(), ...(mine.asked.length > 1 ? [ALL] : [])];
		for (const target of targets) {
			const theirs = idsFor(target);
			const tried = await make(theirs.ids, caller);
			const theirHeaders = await options.headers?.(theirs.ids, caller);
			const names = target === ALL ? theirs.asked : theirs.asked.slice(target, target + 1);
			const sent = target === ALL ? theirs.given : theirs.given.slice(target, target + 1);
			const exceptions = names.map((asked) => options.ignores?.[asked]);
			const long = exceptions.filter((exception) => typeof exception === "object");
			const result = await attempt(world, call, tried, bob, {
				headers: theirHeaders,
				sent,
				kept: sent.filter((_, at) => typeof exceptions[at] === "object"),
				reads: [...new Set(long.flatMap(({ reads }) => reads ?? []))],
			});
			const label =
				target === ALL
					? `${name} with Alice's ${names.join(", ")} together`
					: `${name} with Alice's ${names.join()} (ID ${target + 1} of ${mine.asked.length})`;
			problems.push(...result.problems.map((problem) => `${label}: ${problem}`));
			const refusals = names.flatMap((asked, at) => {
				if (exceptions[at]) return [];
				const refusal = typeof options.refuses === "string" ? options.refuses : options.refuses?.[asked];
				return refusal ? [refusal] : REFUSED;
			});
			const accepted = refusals.length ? [...new Set(refusals)] : [OK];
			if (!accepted.includes(result.code))
				problems.push(`${label} answered ${result.code} instead of ${accepted.join(" or ")}: ${result.detail}`);
		}
	}
	for (const name of Object.keys({
		...options.ignores,
		...(typeof options.refuses === "object" ? options.refuses : {}),
	}))
		if (!used.has(name)) problems.push(`the table has an exception for ${name}, which no input uses`);
	return { problems, covered };
}

/** Everything wrong with an endpoint that answers without an account: Alice's data only where she shared it. */
export async function checkPublic(world: World, call: Call, calls: Open[]) {
	const problems: string[] = [];
	const covered = new Set<string>();
	world.ai.state.reply = REPLY;
	for (const [
		index,
		{ input: make = () => ({}), shares, counts = [], keepsFiles, code, nobody, answers },
	] of calls.entries())
		for (const account of [null, world.bob]) {
			const expected = account ? code : (nobody ?? code);
			const name = `call ${index + 1} as ${account ? "Bob" : "nobody"}`;
			// The caller is Alice's: a public address holds her username or her link's secret.
			const mine = idsFor(null);
			const input = await make(mine.ids, {
				account: world.alice,
				client: clientOf(world.alice),
				bob: clientOf(world.bob),
			});
			for (const path of pathsOf(input, new Set([...mine.given, "alice", world.alice.feedbackToken])))
				covered.add(path);
			const sent = shares ? [] : pathsOf(input, new Set(["alice"])).length ? stringsOf(input) : [];
			const result = await attempt(world, call, input, account, { counts, keepsFiles, sent });
			const leaked = result.problems.filter((problem) => problem.startsWith("the answer"));
			problems.push(
				...result.problems
					.filter((problem) => !shares || !leaked.includes(problem))
					.map((problem) => `${name}: ${problem}`),
			);
			if (shares && !leaked.length && (account || !nobody))
				problems.push(`${name} should show what Alice shared, and answered ${result.code}: ${result.detail}`);
			if (expected && result.code !== expected)
				problems.push(`${name} answered ${result.code} instead of ${expected}: ${result.detail}`);
			if (answers && !result.text.includes(answers))
				problems.push(`${name} doesn't answer "${answers}" but ${result.code}: ${result.text.slice(0, 300)}`);
			if (result.code === "INTERNAL_SERVER_ERROR") problems.push(`${name} failed: ${result.detail}`);
		}
	return { problems, covered };
}

function stringsOf(input: unknown): string[] {
	if (typeof input === "string") return [input];
	if (!input || typeof input !== "object") return [];
	return Object.values(input).flatMap(stringsOf);
}

/** The paths of an input's JSON schema that hold an ID by their name: `id`, `ids`, `resumeId`, `applicationIds[]`. */
export function idPaths(schema: unknown, path = ""): string[] {
	if (!schema || typeof schema !== "object") return [];
	const { properties, items, anyOf, oneOf, allOf } = schema as Record<string, unknown>;
	const found = [anyOf, oneOf, allOf].flatMap((list) =>
		Array.isArray(list) ? list.flatMap((item) => idPaths(item, path)) : [],
	);
	if (items) found.push(...idPaths(items, `${path}[]`));
	for (const [key, value] of Object.entries((properties ?? {}) as Record<string, unknown>)) {
		const at = path ? `${path}.${key}` : key;
		if (/(?:^id|Id)$/.test(key)) found.push(at);
		else if (/(?:^ids|Ids)$/.test(key) && (value as { type?: unknown }).type !== "object") found.push(`${at}[]`);
		else found.push(...idPaths(value, at));
	}
	return [...new Set(found)];
}
