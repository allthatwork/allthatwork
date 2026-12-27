import type { Caller, Ids, Make, Open, OwnedOptions, Settings } from "./entries";
import type { Account, Client } from "./fixture";
import type { snapshot, startAiStandIn } from "./harness";
import type { Pool } from "pg";
import { isDeepStrictEqual } from "node:util";
import { ORPCError } from "@orpc/server";
import { env } from "@reactive-resume/env/server";
import { ALICE, clientOf, idOf } from "./fixture";
import { asText, findAlice, firstDifference, idle, REPLY, steady, withoutSent } from "./harness";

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

/** An answer as a value to compare with the one the table expects, where the endpoint gives it another shape. */
export type Read = (answer: unknown) => unknown;

type Result = {
	code: string;
	detail: string;
	text: string;
	value: unknown;
	/** The tables whose rows changed. */
	changed: string[];
	/** Whether a row or a stored file changed. */
	touched: boolean;
	/** Everything Bob could notice: the answer, his changed rows and files, and what the AI provider got. */
	seen: string;
	problems: string[];
};

const REFUSED = ["NOT_FOUND", "FORBIDDEN"];
const OK = "OK";
/** Anything of Bob's, as `ALICE` is of hers. */
const BOB = /bob|b0b00000/i;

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

/** Turns settings of the server on and gives back what puts them back. */
function apply(settings: Settings) {
	const set = (values: Settings) => {
		for (const [name, value] of Object.entries(values)) {
			(env as Record<string, unknown>)[name] = value;
			if (name !== "VERCEL") continue;
			if (value === undefined) delete process.env[name];
			else process.env[name] = String(value);
		}
	};
	const before = Object.fromEntries(
		Object.keys(settings).map((name) => [name, (env as Record<string, unknown>)[name] as string | number | undefined]),
	);
	set(settings);
	return () => set(before);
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
		settings = {},
		firstOnly,
		alone = false,
	}: {
		headers?: Record<string, string> | undefined;
		sent?: string[];
		/** The IDs among them that a row of Bob's may hold as text. */
		kept?: string[];
		counts?: string[];
		keepsFiles?: string | undefined;
		reads?: ((client: Client) => Promise<unknown>[])[];
		settings?: Settings | undefined;
		firstOnly?: string | undefined;
		/** Alice was taken out before, and comes back after. */
		alone?: boolean;
	} = {},
): Promise<Result> {
	const { alice, pool, saved, ai } = world;
	ai.requests.length = 0;
	const resHeaders = new Headers();
	const stream = new AbortController();
	const reset = apply(settings);
	let code = OK;
	let detail = "";
	let text = "";
	let value: unknown;
	try {
		value = await call(input, { account, headers, resHeaders, signal: stream.signal });
		text = await asText(value, firstOnly ? 1 : undefined);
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
	} finally {
		reset();
	}
	stream.abort();
	text += `\n${await asText(resHeaders)}`;
	await idle(pool);

	const problems: string[] = [];
	for (const [index, answer] of (
		await Promise.allSettled(reads.flatMap((read) => read(clientOf(account))))
	).entries()) {
		const read = await asText(answer.status === "fulfilled" ? answer.value : answer.reason);
		const found = findAlice(read, alice.secrets, sent);
		if (found) problems.push(`the ID led to Alice's data in the next read ${index + 1}: …${found}…`);
		if (answer.status === "rejected") problems.push(`the next read ${index + 1} failed: ${String(answer.reason)}`);
	}
	if (reads.length) await idle(pool);
	const leak = findAlice(text, alice.secrets, sent);
	if (leak) problems.push(`the answer holds Alice's data: …${leak}…`);
	const changes = (await saved.changes()).filter(({ side, row }) => !alone || side === "new" || !ALICE.test(row));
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
	const asked: string[] = [];
	for (const { path, body } of ai.requests) {
		const request = `${path} ${await asText(body)}`;
		asked.push(request);
		const found = findAlice(request, alice.secrets, sent);
		if (found) problems.push(`the AI provider got Alice's data: …${found}…`);
	}
	const changed = [...new Set(changes.map(({ table }) => table))];
	const rows = changes.map(({ table, side, row }) => steady(`${side} in ${table}: ${row}`));
	const seen = [
		`${code} ${steady(text)}`,
		...rows.sort(),
		...files.map((key) => steady(`file ${key}`)).sort(),
		...asked.map((request) => steady(`asked ${request}`)).sort(),
	].join("\n");
	await saved.restore(alone ? [...changed, ...saved.tablesOfAlice] : changed);
	await saved.restoreFiles(files);
	return { code, detail, text, value, changed, touched: changed.length + files.length > 0, seen, problems };
}

/** Puts lists in one order: the database may answer rows of a query that doesn't sort them in any. */
const inOneOrder = (_key: string, value: unknown) =>
	Array.isArray(value)
		? value.toSorted((a, b) => {
				const [first, second] = [JSON.stringify(a), JSON.stringify(b)];
				return first < second ? -1 : first > second ? 1 : 0;
			})
		: value;

/** A value as the table writes it: dates as text, new IDs as `<id>` and the current time as `<now>`. */
const asExpected = (value: unknown): unknown =>
	JSON.parse(steady(JSON.stringify(value) ?? "null").replace(/(?<=[:,[])<now>(?=[,\]}])/g, '"<now>"'), inOneOrder);

/** What is wrong with an answer that has no word of the account in it, such as a count: the table must say it. */
function compareAnswer(name: string, result: Result, sent: string[], expected: [unknown] | null, read: Read) {
	if (result.code !== OK) return [];
	const value = asExpected(read(result.value));
	if (expected)
		return isDeepStrictEqual(value, asExpected(expected[0]))
			? []
			: [`${name} answered ${JSON.stringify(value)} instead of ${JSON.stringify(expected[0])}`];
	if (result.touched || BOB.test(withoutSent(steady(result.text), sent))) return [];
	return [
		`${name} answered nothing of Bob's and changed nothing, so \`expects\` must say the answer: ${JSON.stringify(value)?.slice(0, 1500)}`,
	];
}

/** Everything wrong with an endpoint that takes the IDs of things an account owns, or works on the caller's data. */
export async function checkOwned(
	world: World,
	call: Call,
	inputs: Make[],
	options: OwnedOptions,
	/** Reads the value `expects` is compared with; without it, no answer is. */
	read?: Read,
) {
	const { bob, saved } = world;
	const { settings, firstOnly } = options;
	const caller: Caller = { account: bob, client: clientOf(bob), bob: clientOf(bob) };
	const problems: string[] = [];
	const covered = new Set<string>();
	const used = new Set<string>();
	let differs = false;
	world.ai.state.reply = options.ai ?? REPLY;
	/** Makes one call and, when it goes through, the same one in a database where Alice never was. */
	const both = async (target: number | null, label: string, more: (ids: ReturnType<typeof idsFor>) => object) => {
		const run = async (alone: boolean) => {
			const ids = idsFor(target);
			if (alone) await saved.removeAlice();
			const input = await make(ids.ids, caller);
			const headers = await options.headers?.(ids.ids, caller);
			return {
				ids,
				input,
				headers,
				result: await attempt(world, call, input, bob, { headers, settings, firstOnly, alone, ...more(ids) }),
			};
		};
		const made = await run(false);
		problems.push(...made.result.problems.map((problem) => `${label}: ${problem}`));
		if (made.result.code === OK) {
			const difference = firstDifference(made.result.seen, (await run(true)).result.seen);
			if (difference) differs = true;
			if (difference && !options.differs)
				problems.push(`${label}: Bob sees something else than where Alice never was: ${difference}`);
		}
		return made;
	};
	let make: Make = () => ({});
	for (const [index, current] of inputs.entries()) {
		make = current;
		const name = inputs.length > 1 ? `input ${index + 1}` : "the input";

		// Bob's own IDs first: when that call works, a refusal below is about Alice's ID and nothing else.
		const { ids: mine, input, headers, result: control } = await both(null, `with Bob's own IDs, ${name}`, () => ({}));
		for (const path of pathsOf(input, new Set(mine.given))) covered.add(path);
		const expected = options.control?.[0] ?? OK;
		if (control.code !== expected)
			problems.push(`${name} with Bob's own IDs answered ${control.code} instead of ${expected}: ${control.detail}`);
		const answer: [unknown] | null = options.expects && index in options.expects ? [options.expects[index]] : null;
		if (read) problems.push(...compareAnswer(`${name} with Bob's own IDs`, control, mine.given, answer, read));

		const nobody = await attempt(world, call, input, null, { headers, settings, firstOnly });
		problems.push(...nobody.problems.map((problem) => `without an account, ${name}: ${problem}`));
		const stranger = options.nobody ?? "UNAUTHORIZED";
		if (nobody.code !== stranger)
			problems.push(`${name} without an account answered ${nobody.code} instead of ${stranger}: ${nobody.detail}`);

		for (const name of mine.asked) used.add(name);
		// Each ID alone, so no other one can be the reason of a refusal; then all of them, as they belong together: a
		// version of Alice's with the document it is a version of.
		const targets = [...mine.asked.keys(), ...(mine.asked.length > 1 ? [ALL] : [])];
		for (const target of targets) {
			const pick = <T>(values: T[]) => (target === ALL ? values : values.slice(target, target + 1));
			const names = pick(mine.asked);
			const label =
				target === ALL
					? `${name} with Alice's ${names.join(", ")} together`
					: `${name} with Alice's ${names.join()} (ID ${target + 1} of ${mine.asked.length})`;
			const exceptions = names.map((asked) => options.ignores?.[asked]);
			const { result } = await both(target, label, ({ given }) => ({
				sent: pick(given),
				kept: pick(given).filter((_, at) => typeof exceptions[at] === "object"),
				reads: [
					...new Set(exceptions.flatMap((exception) => (typeof exception === "object" ? (exception.reads ?? []) : []))),
				],
			}));
			const refusals = names.flatMap((asked, at) => {
				if (exceptions[at]) return [];
				const refusal = typeof options.refuses === "string" ? options.refuses : options.refuses?.[asked];
				return refusal ? [refusal] : REFUSED;
			});
			const accepted = refusals.length ? [...new Set(refusals)] : [OK];
			if (!accepted.includes(result.code))
				problems.push(`${label} answered ${result.code} instead of ${accepted.join(" or ")}: ${result.detail}`);
			if (result.code === OK) continue;
			// A refusal counts only when it is about Alice's ID.
			if (result.detail.startsWith("Input validation failed")) problems.push(`${label} was refused for its shape`);
			if (result.code === control.code && !options.unreached)
				problems.push(`${label} is refused with ${result.code} like Bob's own, so no owner check was reached`);
		}
	}
	for (const name of Object.keys({
		...options.ignores,
		...(typeof options.refuses === "object" ? options.refuses : {}),
	}))
		if (!used.has(name)) problems.push(`the table has an exception for ${name}, which no input uses`);
	if (options.differs && !differs) problems.push("the table says Bob's answers may differ, and none does");
	return { problems, covered };
}

/** Everything wrong with an endpoint that answers without an account: Alice's data only where she shared it. */
export async function checkPublic(world: World, call: Call, calls: Open[], read?: Read) {
	const { alice, bob, saved } = world;
	const problems: string[] = [];
	const covered = new Set<string>();
	world.ai.state.reply = REPLY;
	for (const [index, { input: make = () => ({}), ...options }] of calls.entries())
		for (const account of [null, bob]) {
			const { shares, counts = [], keepsFiles, names = [], code, nobody, answers, settings } = options;
			const expected = (account ? code : (nobody ?? code)) ?? OK;
			const name = `call ${index + 1} as ${account ? "Bob" : "nobody"}`;
			// The caller is Alice's: a public address holds her username or her link's secret.
			const mine = idsFor(null);
			const caller = { account: alice, client: clientOf(alice), bob: clientOf(bob) };
			const input = await make(mine.ids, caller);
			for (const path of pathsOf(input, new Set([...mine.given, "alice", alice.feedbackToken]))) covered.add(path);
			const sent = shares
				? []
				: [...names, ...(pathsOf(input, new Set(["alice"])).length ? ["alice", ...stringsOf(input)] : [])];
			const more = { counts, keepsFiles, sent, settings };
			const result = await attempt(world, call, input, account, more);
			const leaked = result.problems.filter((problem) => problem.startsWith("the answer"));
			problems.push(
				...result.problems
					.filter((problem) => !shares || !leaked.includes(problem))
					.map((problem) => `${name}: ${problem}`),
			);
			if (shares && !leaked.length && (account || !nobody))
				problems.push(`${name} should show what Alice shared, and answered ${result.code}: ${result.detail}`);
			if (result.code !== expected)
				problems.push(`${name} answered ${result.code} instead of ${expected}: ${result.detail}`);
			if (answers && (account || !nobody) && !result.text.includes(answers))
				problems.push(`${name} doesn't answer "${answers}" but ${result.code}: ${result.text.slice(0, 300)}`);
			if (read && "expects" in options) problems.push(...compareAnswer(name, result, [], [options.expects], read));
			if (shares || result.code !== OK || result.changed.length) continue;
			// An answer for everyone is the same where Alice never was.
			await saved.removeAlice();
			const other = await attempt(world, call, input, account, { ...more, alone: true });
			const difference = firstDifference(result.seen, other.seen);
			if (difference && !options.differs)
				problems.push(`${name} shows something else than where Alice never was: ${difference}`);
			if (!difference && options.differs) problems.push(`${name} should differ where Alice never was`);
		}
	return { problems, covered };
}

function stringsOf(input: unknown): string[] {
	if (typeof input === "string") return [input];
	if (!input || typeof input !== "object") return [];
	return Object.values(input).flatMap(stringsOf);
}

/** Text that a call may look something up by, such as a tag or a group. */
const LOOKUP =
	/^(?:q|query|search|slug|username|hostname|filename|tags?|group|factGroup|company|companyName|sourceUrl|token)$/;

/**
 * The paths of an input's JSON schema that hold an ID by their name (`id`, `ids`, `resumeId`, `applicationIds[]`), or a
 * text that may find something (`slug`, `tags[]`).
 */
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
		else if (LOOKUP.test(key) && (value as { type?: unknown }).type !== "object")
			found.push(JSON.stringify(value).includes('"items"') ? `${at}[]` : at);
		else found.push(...idPaths(value, at));
	}
	return [...new Set(found)];
}
